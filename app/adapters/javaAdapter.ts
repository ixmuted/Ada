import fs from 'node:fs';
import type { Bot } from 'mineflayer';
import type { Logger } from 'winston';
import type { AdaConfig } from '../config/schema.js';
import { TypedEventEmitter } from '../core/eventBus.js';
import { EncryptedAuthCache } from '../security/authCacheVault.js';
import { clampSpectatorSpeedMultiplier, emptyControlState, stepSpectatorFlight } from '../world/spectatorPhysics.js';
import type {
  AdapterEvents,
  BotIdentityOverride,
  ControlKey,
  GameMode,
  GroundNavigationOptions,
  Orientation,
  PlatformAdapter,
  PlayerSnapshot,
  Vec3Like,
  WhisperCommand,
} from './types.js';

const TICK_MS = 50;
const SAFE_USERNAME_RE = /^[A-Za-z0-9_.*-]{1,32}$/;

function normalizeGameMode(raw: unknown): GameMode {
  if (raw === 'spectator' || raw === 3) return 'spectator';
  if (raw === 'creative' || raw === 1) return 'creative';
  if (raw === 'adventure' || raw === 2) return 'adventure';
  if (raw === 'survival' || raw === 0) return 'survival';
  return 'unknown';
}

function extractReasonText(reason: unknown): string {
  if (typeof reason === 'string') return reason;
  try {
    return JSON.stringify(reason);
  } catch {
    return String(reason);
  }
}

function sanitizeChatMessage(message: string): string {
  const clean = message.replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').trim();
  // Prevent accidental slash-command execution inside private chat text
  return clean.startsWith('/') ? clean.slice(1).trim() : clean;
}

/**
 * Java Edition adapter backed by Mineflayer 4.39.1 (MC 1.8 – 26.1) + `mineflayer-pathfinder` 2.4.5.
 *
 * Capabilities:
 * - Native SRV DNS resolution via Mineflayer/node-minecraft-protocol.
 * - Uses version-aware `bot.game.gameMode` & `game` events.
 * - Fixes Mineflayer 4.39.1's `denyResourcePack()` double-packet bug on UUID-based 1.20.3+ packs.
 * - Runs a real 20 Hz spectator flight integrator when in Spectator mode (disabling survival gravity
 *   in `prismarine-physics` while preserving Mineflayer's `position`/`look`/`tick_end` packet loop).
 * - Uses real `mineflayer-pathfinder` (no digging, no towering) in non-spectator modes.
 * - Seals Microsoft OAuth tokens at rest via `EncryptedAuthCache` (hybrid RSA-OAEP + AES-256-GCM + SHA-512).
 * - Exposes loaded-world `isBlockSolid()` checks for 3D A* open-air spectator pathfinding.
 * - Sends private messages exclusively via `/msg`, `/tell`, or `/w` (never public chat).
 */
export class JavaAdapter implements PlatformAdapter {
  readonly edition = 'java' as const;
  readonly events = new TypedEventEmitter<AdapterEvents>();
  readonly supportsTickCommand = true;

  private bot: Bot | null = null;
  private pathfinderMod: typeof import('mineflayer-pathfinder') | null = null;
  private authCache: EncryptedAuthCache | null = null;
  private connected = false;
  private controls: Record<ControlKey, boolean> = emptyControlState();
  private spectatorTimer: NodeJS.Timeout | null = null;
  private lastGameMode: GameMode = 'unknown';
  private spectatorSpeedMultiplier = 1.0;

  private readonly label: string;
  private readonly username: string;
  private readonly authMode: 'offline' | 'microsoft';
  private readonly authCacheDir: string;
  private readonly versionSetting: string;

  constructor(
    private readonly config: AdaConfig,
    private readonly logger: Logger,
    identity?: BotIdentityOverride,
  ) {
    this.label = identity?.name ?? config.bot.name;
    this.username = identity?.username ?? config.bot.username;
    this.authMode = identity?.auth ?? config.bot.auth;
    this.authCacheDir = identity?.authCacheDir ?? config.bot.authCacheDir;
    this.versionSetting = identity?.version ?? config.bot.version;
  }

  getUsername(): string {
    return this.bot?.username ?? this.username;
  }

  setSpectatorSpeedMultiplier(multiplier: number): void {
    this.spectatorSpeedMultiplier = clampSpectatorSpeedMultiplier(multiplier);
  }

  getSpectatorSpeedMultiplier(): number {
    return this.spectatorSpeedMultiplier;
  }

  async connect(): Promise<void> {
    await this.cleanup();
    const { bot: botCfg, security: secCfg } = this.config;

    let profilesFolder: string | undefined;
    if (this.authMode === 'microsoft') {
      if (secCfg.encryptAuthCache) {
        this.authCache = new EncryptedAuthCache({
          baseDir: this.authCacheDir,
          botLabel: this.label,
          edition: 'java',
          vaultPassphrase: process.env.ADA_VAULT_KEY,
          rsaPublicKeyPath: secCfg.rsaPublicKeyPath,
          rsaPrivateKeyPath: secCfg.rsaPrivateKeyPath,
          preferTmpfs: secCfg.preferTmpfsAuthCache,
          onWarn: (msg) => this.logger.warn(msg),
        });
        profilesFolder = this.authCache.open();
        this.logger.info(
          `[JavaAdapter:${this.label}] Auth cache mode=${this.authCache.getMode()} (sealed=${this.authCache.isEncrypted()})`,
        );
      } else {
        fs.mkdirSync(this.authCacheDir, { recursive: true, mode: 0o700 });
        try {
          fs.chmodSync(this.authCacheDir, 0o700);
        } catch {
          // Ignore on filesystems that do not support POSIX mode bits
        }
        profilesFolder = this.authCacheDir;
      }
    }

    const mfMod = await import('mineflayer');
    const mineflayer = (mfMod.default ?? mfMod) as typeof import('mineflayer');

    const version = this.versionSetting === 'auto' ? undefined : this.versionSetting;
    this.logger.info(
      `[JavaAdapter:${this.label}] Connecting as ${this.username} (${this.authMode}, version=${this.versionSetting}) -> ${botCfg.host}:${botCfg.port}`,
    );

    const bot = mineflayer.createBot({
      host: botCfg.host,
      port: botCfg.port,
      username: this.username,
      version,
      auth: this.authMode,
      profilesFolder,
      viewDistance: botCfg.viewDistance,
      hideErrors: false,
      onMsaCode: (data) => {
        this.logger.info(
          `[Microsoft Auth:${this.label}] Open ${data.verification_uri} and enter code: ${data.user_code}`,
        );
      },
    });

    // Load mineflayer-pathfinder for real ground navigation in non-spectator game modes
    try {
      const rawPf = await import('mineflayer-pathfinder');
      const pf = ((rawPf as unknown as { default?: typeof import('mineflayer-pathfinder') }).default ??
        rawPf) as typeof import('mineflayer-pathfinder');
      if (typeof pf.pathfinder === 'function') {
        bot.loadPlugin(pf.pathfinder);
        this.pathfinderMod = pf;
      }
    } catch (err) {
      this.logger.warn(`[JavaAdapter:${this.label}] Failed to load mineflayer-pathfinder: ${(err as Error).message}`);
      this.pathfinderMod = null;
    }

    this.bot = bot;
    this.controls = emptyControlState();

    // Handle resource packs safely (fixes Mineflayer 4.39.1 missing-else bug in denyResourcePack for 1.20.3+ UUID packs)
    const handleResourcePack = (urlOrUuid: string, uuidOrHash?: string) => {
      const policy = botCfg.resourcePackPolicy;
      if (policy === 'accept') {
        try {
          bot.acceptResourcePack();
        } catch (err) {
          this.logger.warn(`[JavaAdapter:${this.label}] Failed to accept resource pack: ${(err as Error).message}`);
        }
        return;
      }
      if (policy === 'decline') {
        try {
          const usesUuid = bot.supportFeature?.('resourcePackUsesUUID') ?? false;
          const usesHash = bot.supportFeature?.('resourcePackUsesHash') ?? false;
          const client = bot._client as unknown as {
            write: (name: string, params: Record<string, unknown>) => void;
          };
          if (usesUuid) {
            const uuid = uuidOrHash && urlOrUuid.startsWith('http') ? uuidOrHash : urlOrUuid;
            client.write('resource_pack_receive', { uuid, result: 1 });
          } else if (usesHash) {
            client.write('resource_pack_receive', { hash: uuidOrHash ?? '', result: 1 });
          } else {
            client.write('resource_pack_receive', { result: 1 });
          }
        } catch (err) {
          this.logger.warn(`[JavaAdapter:${this.label}] Safe resource pack decline failed: ${(err as Error).message}`);
        }
      }
    };
    bot.on('resourcePack', handleResourcePack);

    bot.once('spawn', () => {
      this.connected = true;
      try {
        this.authCache?.seal();
      } catch (err) {
        this.logger.warn(`[JavaAdapter:${this.label}] Failed to seal auth cache on spawn: ${(err as Error).message}`);
      }
      if (bot._client?.socket) {
        bot._client.socket.setKeepAlive(true, 30_000);
      }
      this.configurePathfinderMovements();
      this.syncGameModeAndPhysics();
      this.startSpectatorLoop();
      this.events.emit('spawn');
    });

    bot.on('game', () => {
      this.syncGameModeAndPhysics();
    });

    bot.on('abilities', () => {
      this.syncGameModeAndPhysics();
    });

    bot.on('playerJoined', (player) => {
      this.events.emit('serverActivity');
      if (player.username !== bot.username) {
        this.events.emit('playerJoined', player.username);
      }
    });

    bot.on('playerLeft', (player) => {
      this.events.emit('serverActivity');
      if (player.username !== bot.username) {
        this.events.emit('playerLeft', player.username);
      }
    });

    bot.on('time', () => {
      this.events.emit('serverActivity');
    });

    bot.on('physicsTick', () => {
      if (this.connected && this.getGameMode() !== 'spectator') {
        this.events.emit('physicsTick');
      }
    });

    bot.on('whisper', (from, message) => {
      this.events.emit('serverActivity');
      if (from !== bot.username) {
        this.events.emit('whisper', from, String(message));
      }
    });

    bot.on('messagestr', (msg) => {
      this.events.emit('serverActivity');
      this.events.emit('systemMessage', msg);
    });

    bot.on('error', (err) => {
      this.connected = false;
      this.events.emit('error', err instanceof Error ? err : new Error(String(err)));
    });

    bot.on('kicked', (reason) => {
      this.connected = false;
      this.events.emit('kicked', extractReasonText(reason));
    });

    bot.on('end', (reason) => {
      this.connected = false;
      this.stopSpectatorLoop();
      this.stopNavigation();
      this.events.emit('end', String(reason ?? 'disconnected'));
    });
  }

  private configurePathfinderMovements(): void {
    const bot = this.bot;
    const pf = this.pathfinderMod;
    if (!bot?.pathfinder || !pf) return;
    try {
      const m = new pf.Movements(bot);
      // Companion bots must NEVER grief or alter the server world
      m.canDig = false;
      m.allow1by1towers = false;
      m.allowParkour = this.config.world.pathfinding.groundAllowParkour;
      m.canOpenDoors = this.config.world.pathfinding.groundCanOpenDoors;
      m.scafoldingBlocks = [];
      m.allowFreeMotion = false;
      bot.pathfinder.setMovements(m);
    } catch (err) {
      this.logger.debug(`[JavaAdapter:${this.label}] Movements setup skipped: ${(err as Error).message}`);
    }
  }

  private syncGameModeAndPhysics(): void {
    if (!this.bot) return;
    const mode = this.getGameMode();
    if (mode === 'spectator') {
      // Disable ground pathfinder and prismarine-physics gravity simulation while keeping
      // Mineflayer's 20 Hz packet sender + 1.21.2+ tick_end active.
      this.stopNavigation();
      this.bot.physicsEnabled = false;
      if (this.bot.entity) {
        this.bot.entity.onGround = false;
      }
    } else {
      this.bot.physicsEnabled = true;
    }

    if (mode !== this.lastGameMode) {
      this.lastGameMode = mode;
      this.events.emit('gameModeChanged', mode);
    }
  }

  private startSpectatorLoop(): void {
    this.stopSpectatorLoop();
    this.spectatorTimer = setInterval(() => {
      const bot = this.bot;
      if (!this.connected || !bot || !bot.entity) return;
      if (this.getGameMode() !== 'spectator') return;
      if (bot._client?.state !== 'play') return;

      const pos = bot.entity.position;
      const vel = bot.entity.velocity;
      if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) return;

      const next = stepSpectatorFlight({
        position: { x: pos.x, y: pos.y, z: pos.z },
        velocity: { x: vel.x, y: vel.y, z: vel.z },
        orientation: { yaw: bot.entity.yaw, pitch: bot.entity.pitch },
        controls: this.controls,
        flyingSpeed: this.getFlyingSpeed(),
        speedMultiplier: this.spectatorSpeedMultiplier,
      });

      // Integrate velocity smoothly on the bot's own local entity (no /tp, no jumps)
      pos.x = next.position.x;
      pos.y = next.position.y;
      pos.z = next.position.z;
      vel.x = next.velocity.x;
      vel.y = next.velocity.y;
      vel.z = next.velocity.z;
      bot.entity.onGround = false;
      this.events.emit('physicsTick');
    }, TICK_MS);
    this.spectatorTimer.unref?.();
  }

  private stopSpectatorLoop(): void {
    if (this.spectatorTimer) {
      clearInterval(this.spectatorTimer);
      this.spectatorTimer = null;
    }
  }

  isBlockSolid(pos: Vec3Like): boolean {
    const bot = this.bot;
    if (!bot || !this.connected) return false;
    try {
      const blockAtFn = bot.blockAt as unknown as ((p: unknown) => { boundingBox?: string } | null) | undefined;
      if (!blockAtFn) return false;
      // Mineflayer expects a Vec3-like object with floored coordinates
      const floored = {
        x: Math.floor(pos.x),
        y: Math.floor(pos.y),
        z: Math.floor(pos.z),
        floored() {
          return this;
        },
        clone() {
          return this;
        },
      };
      const block = blockAtFn.call(bot, floored);
      return block?.boundingBox === 'block';
    } catch {
      return false;
    }
  }

  async navigateGround(target: Vec3Like, options: GroundNavigationOptions = {}): Promise<boolean> {
    const bot = this.bot;
    const pf = this.pathfinderMod;
    if (!bot?.pathfinder || !pf || !this.connected) return false;
    // Never invoke ground pathfinder while in spectator mode
    if (this.getGameMode() === 'spectator') return false;

    const range = Math.max(0.5, options.range ?? this.config.world.pathfinding.arrivalRadius);
    const timeoutMs = Math.max(1000, options.timeoutMs ?? 8000);
    const goal = new pf.goals.GoalNear(target.x, target.y, target.z, range);

    if (options.allowParkour !== undefined || options.canOpenDoors !== undefined) {
      try {
        const m = new pf.Movements(bot);
        m.canDig = false;
        m.allow1by1towers = false;
        m.scafoldingBlocks = [];
        m.allowParkour = options.allowParkour ?? this.config.world.pathfinding.groundAllowParkour;
        m.canOpenDoors = options.canOpenDoors ?? this.config.world.pathfinding.groundCanOpenDoors;
        bot.pathfinder.setMovements(m);
      } catch {
        // Keep existing movements
      }
    }

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.stopNavigation();
        resolve(ok);
      };

      const timer = setTimeout(() => done(false), timeoutMs);
      timer.unref?.();

      bot
        .pathfinder!.goto(goal)
        .then(() => done(true))
        .catch(() => done(false));
    });
  }

  stopNavigation(): void {
    try {
      this.bot?.pathfinder?.stop();
      this.bot?.pathfinder?.setGoal(null);
    } catch {
      // Safe during teardown
    }
  }

  async disconnect(reason = `${this.label} disconnecting gracefully`): Promise<void> {
    this.stopNavigation();
    this.clearControlStates();
    await this.cleanup(reason);
  }

  private async cleanup(reason?: string): Promise<void> {
    this.stopSpectatorLoop();
    this.stopNavigation();
    this.connected = false;
    const bot = this.bot;
    this.bot = null;
    this.lastGameMode = 'unknown';
    if (bot) {
      try {
        bot.removeAllListeners();
        bot.quit(reason);
      } catch {
        try {
          bot._client?.end(reason ?? 'cleanup');
        } catch {
          // Socket may already be closed
        }
      }
    }
    const cache = this.authCache;
    this.authCache = null;
    if (cache) {
      try {
        cache.close();
      } catch (err) {
        this.logger.warn(`[JavaAdapter:${this.label}] Failed to seal/wipe auth cache: ${(err as Error).message}`);
      }
    }
  }

  isConnected(): boolean {
    return this.connected && this.bot !== null && this.bot.entity !== undefined;
  }

  getPosition(): Vec3Like | null {
    const pos = this.bot?.entity?.position;
    if (!pos || !Number.isFinite(pos.x)) return null;
    return { x: pos.x, y: pos.y, z: pos.z };
  }

  getOrientation(): Orientation | null {
    const ent = this.bot?.entity;
    if (!ent || !Number.isFinite(ent.yaw) || !Number.isFinite(ent.pitch)) return null;
    return { yaw: ent.yaw, pitch: ent.pitch };
  }

  getVelocity(): Vec3Like | null {
    const vel = this.bot?.entity?.velocity;
    if (!vel || !Number.isFinite(vel.x)) return null;
    return { x: vel.x, y: vel.y, z: vel.z };
  }

  getGameMode(): GameMode {
    if (!this.bot) return 'unknown';
    const fromGame = normalizeGameMode(this.bot.game?.gameMode);
    if (fromGame !== 'unknown') return fromGame;
    const selfPlayer = this.bot.players?.[this.bot.username];
    return normalizeGameMode(selfPlayer?.gamemode);
  }

  getDimension(): string {
    return this.bot?.game?.dimension ?? 'unknown';
  }

  getTimeOfDay(): number | null {
    return typeof this.bot?.time?.timeOfDay === 'number' ? this.bot.time.timeOfDay : null;
  }

  getIsRaining(): boolean {
    return Boolean(this.bot?.isRaining);
  }

  getPing(): number | null {
    const ping = this.bot?.player?.ping;
    return typeof ping === 'number' && Number.isFinite(ping) ? ping : null;
  }

  getVersion(): string {
    return this.bot?.version ?? this.versionSetting;
  }

  getFlyingSpeed(): number {
    const abilities = (this.bot as unknown as { abilities?: { flyingSpeed?: number } } | null)?.abilities;
    return typeof abilities?.flyingSpeed === 'number' && abilities.flyingSpeed > 0 ? abilities.flyingSpeed : 0.05;
  }

  getPlayers(): PlayerSnapshot[] {
    if (!this.bot || !this.bot.players) return [];
    const selfName = this.bot.username;
    const selfPos = this.getPosition();
    const out: PlayerSnapshot[] = [];

    for (const player of Object.values(this.bot.players)) {
      if (!player || player.username === selfName) continue;
      const pPos = player.entity?.position
        ? { x: player.entity.position.x, y: player.entity.position.y, z: player.entity.position.z }
        : null;
      const distance = pPos && selfPos ? Math.hypot(pPos.x - selfPos.x, pPos.y - selfPos.y, pPos.z - selfPos.z) : null;
      out.push({
        username: player.username,
        uuid: player.uuid ?? null,
        position: pPos,
        distance,
        gamemode: normalizeGameMode(player.gamemode),
      });
    }
    return out;
  }

  setControlState(control: ControlKey, active: boolean): void {
    this.controls[control] = active;
    if (!this.bot) return;
    if (this.getGameMode() !== 'spectator') {
      try {
        this.bot.setControlState(control, active);
      } catch {
        // Ignore if bot is tearing down
      }
    }
  }

  getControlState(control: ControlKey): boolean {
    return this.controls[control];
  }

  clearControlStates(): void {
    this.controls = emptyControlState();
    if (!this.bot) return;
    try {
      this.bot.clearControlStates();
    } catch {
      // Ignore during teardown
    }
  }

  async setLook(yaw: number, pitch: number): Promise<void> {
    if (!this.bot?.entity || !Number.isFinite(yaw) || !Number.isFinite(pitch)) return;
    const clampedPitch = Math.max(-Math.PI / 2 + 0.01, Math.min(Math.PI / 2 - 0.01, pitch));
    // Always pass force = false so Mineflayer's physics tick loop smoothly transmits
    // angle changes within vanilla angular velocity limits instead of snapping packets.
    await this.bot.look(yaw, clampedPitch, false).catch(() => {
      // Ignore aborted look task when a new smooth step arrives
    });
  }

  swingArm(): void {
    if (!this.bot || this.getGameMode() === 'spectator') return;
    try {
      this.bot.swingArm('right');
    } catch {
      // Safe no-op
    }
  }

  cycleHotbar(slot: number): void {
    if (!this.bot || this.getGameMode() === 'spectator') return;
    const clamped = Math.max(0, Math.min(8, Math.floor(slot)));
    try {
      this.bot.setQuickBarSlot(clamped);
    } catch {
      // Safe no-op
    }
  }

  async whisper(targetUsername: string, message: string, command: WhisperCommand = 'msg'): Promise<boolean> {
    if (!this.bot || !this.connected) return false;
    const target = targetUsername.trim();
    if (!SAFE_USERNAME_RE.test(target)) return false;
    if (target.toLowerCase() === this.getUsername().toLowerCase()) return false;
    const clean = sanitizeChatMessage(message);
    if (!clean) return false;
    const bounded = clean.slice(0, 220);
    // Uses private whisper command ONLY — never emits public server chat
    this.bot.chat(`/${command} ${target} ${bounded}`);
    return true;
  }

  async sendCommand(command: string): Promise<void> {
    if (!this.bot || !this.connected) return;
    const normalized = command.startsWith('/') ? command : `/${command}`;
    this.bot.chat(normalized);
  }
}
