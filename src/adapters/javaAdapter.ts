import fs from 'node:fs';
import type { Bot } from 'mineflayer';
import type { Logger } from 'winston';
import type { AdaConfig } from '../config/schema.js';
import { TypedEventEmitter } from '../core/eventBus.js';
import { emptyControlState, stepSpectatorFlight } from '../world/spectatorPhysics.js';
import type {
  AdapterEvents,
  ControlKey,
  GameMode,
  Orientation,
  PlatformAdapter,
  PlayerSnapshot,
  Vec3Like,
} from './types.js';

const TICK_MS = 50;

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

/**
 * Java Edition adapter backed by Mineflayer 4.39.1 (MC 1.8 – 26.1).
 *
 * Improvements over legacy implementations:
 * - Native SRV DNS resolution via Mineflayer/node-minecraft-protocol (no broken raw TCP probe).
 * - Uses version-aware `bot.game.gameMode` & `game` events (no broken 1.19.3-incompatible raw `player_info` listener).
 * - Works around Mineflayer 4.39.1's `denyResourcePack()` double-packet bug on UUID-based 1.20.3+ packs.
 * - Runs a real 20 Hz spectator flight integrator when in Spectator mode (disabling survival gravity
 *   in `prismarine-physics` while preserving Mineflayer's `position`/`look`/`tick_end` packet loop).
 */
export class JavaAdapter implements PlatformAdapter {
  readonly edition = 'java' as const;
  readonly events = new TypedEventEmitter<AdapterEvents>();
  readonly supportsTickCommand = true;

  private bot: Bot | null = null;
  private connected = false;
  private controls: Record<ControlKey, boolean> = emptyControlState();
  private spectatorTimer: NodeJS.Timeout | null = null;
  private lastGameMode: GameMode = 'unknown';

  constructor(
    private readonly config: AdaConfig,
    private readonly logger: Logger,
  ) {}

  async connect(): Promise<void> {
    await this.cleanup();
    const { bot: botCfg } = this.config;

    if (botCfg.auth === 'microsoft') {
      fs.mkdirSync(botCfg.authCacheDir, { recursive: true });
    }

    const mfMod = await import('mineflayer');
    const mineflayer = (mfMod.default ?? mfMod) as typeof import('mineflayer');

    const version = botCfg.version === 'auto' ? undefined : botCfg.version;
    this.logger.info(
      `[JavaAdapter] Connecting as ${botCfg.username} (${botCfg.auth}, version=${botCfg.version}) -> ${botCfg.host}:${botCfg.port}`,
    );

    const bot = mineflayer.createBot({
      host: botCfg.host,
      port: botCfg.port,
      username: botCfg.username,
      version,
      auth: botCfg.auth,
      profilesFolder: botCfg.auth === 'microsoft' ? botCfg.authCacheDir : undefined,
      viewDistance: botCfg.viewDistance,
      hideErrors: false,
      onMsaCode: (data) => {
        this.logger.info(
          `[Microsoft Auth] Open ${data.verification_uri} and enter code: ${data.user_code}`,
        );
      },
    });

    this.bot = bot;
    this.controls = emptyControlState();

    // Handle resource packs safely (fixes Mineflayer 4.39.1 missing-else bug in denyResourcePack for 1.20.3+ UUID packs)
    const handleResourcePack = (urlOrUuid: string, uuidOrHash?: string) => {
      const policy = botCfg.resourcePackPolicy;
      if (policy === 'accept') {
        try {
          bot.acceptResourcePack();
        } catch (err) {
          this.logger.warn(`[JavaAdapter] Failed to accept resource pack: ${(err as Error).message}`);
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
          this.logger.warn(`[JavaAdapter] Safe resource pack decline failed: ${(err as Error).message}`);
        }
      }
    };
    bot.on('resourcePack', handleResourcePack);

    bot.once('spawn', () => {
      this.connected = true;
      if (bot._client?.socket) {
        bot._client.socket.setKeepAlive(true, 30_000);
      }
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
      if (player.username !== bot.username) {
        this.events.emit('playerJoined', player.username);
      }
    });

    bot.on('playerLeft', (player) => {
      if (player.username !== bot.username) {
        this.events.emit('playerLeft', player.username);
      }
    });

    bot.on('messagestr', (msg) => {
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
      this.events.emit('end', String(reason ?? 'disconnected'));
    });
  }

  private syncGameModeAndPhysics(): void {
    if (!this.bot) return;
    const mode = this.getGameMode();
    if (mode === 'spectator') {
      // Disable prismarine-physics gravity simulation while keeping Mineflayer's
      // 20 Hz packet sender + 1.21.2+ tick_end active.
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

  async disconnect(reason = 'Ada disconnecting gracefully'): Promise<void> {
    this.clearControlStates();
    await this.cleanup(reason);
  }

  private async cleanup(reason?: string): Promise<void> {
    this.stopSpectatorLoop();
    this.connected = false;
    const bot = this.bot;
    this.bot = null;
    this.lastGameMode = 'unknown';
    if (!bot) return;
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
    return this.bot?.version ?? this.config.bot.version;
  }

  getFlyingSpeed(): number {
    const abilities = (this.bot as unknown as { abilities?: { flyingSpeed?: number } } | null)?.abilities;
    return typeof abilities?.flyingSpeed === 'number' && abilities.flyingSpeed > 0
      ? abilities.flyingSpeed
      : 0.05;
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
      const distance =
        pPos && selfPos
          ? Math.hypot(pPos.x - selfPos.x, pPos.y - selfPos.y, pPos.z - selfPos.z)
          : null;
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

  async sendCommand(command: string): Promise<void> {
    if (!this.bot || !this.connected) return;
    const normalized = command.startsWith('/') ? command : `/${command}`;
    this.bot.chat(normalized);
  }
}
