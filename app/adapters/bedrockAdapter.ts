import fs from 'node:fs';
import type { Client } from 'bedrock-protocol';
import type { Logger } from 'winston';
import type { AdaConfig, BedrockAuthPlatform } from '../config/schema.js';
import { TypedEventEmitter } from '../core/eventBus.js';
import { EncryptedAuthCache } from '../security/authCacheVault.js';
import { clampSpectatorSpeedMultiplier, emptyControlState, stepSpectatorFlight } from '../world/spectatorPhysics.js';
import type {
  AdapterEvents,
  BotIdentityOverride,
  ControlKey,
  GameMode,
  Orientation,
  PlatformAdapter,
  PlayerSnapshot,
  Vec3Like,
  WhisperCommand,
} from './types.js';

const TICK_MS = 50;
const RAD_TO_DEG = 180 / Math.PI;
const DEG_TO_RAD = Math.PI / 180;

// Verified directly against node_modules/prismarine-auth/src/common/Titles.js
// and node_modules/bedrock-protocol/src/client/auth.js deviceOSByAuthTitle.
export const BEDROCK_AUTH_PLATFORM_MAP: Record<
  BedrockAuthPlatform,
  { authTitle: string; deviceType: string; deviceOS: number }
> = {
  android: { authTitle: '0000000048183522', deviceType: 'Android', deviceOS: 1 },
  ios: { authTitle: '000000004c17c01a', deviceType: 'iOS', deviceOS: 2 },
  playstation: { authTitle: '000000004827c78e', deviceType: 'PlayStation', deviceOS: 11 },
  nintendo: { authTitle: '00000000441cc96b', deviceType: 'Nintendo', deviceOS: 12 },
};

interface BedrockTrackedPlayer {
  username: string;
  uuid: string | null;
  runtimeId: string | null;
  position: Vec3Like | null;
  gamemode: GameMode;
}

function normalizeBedrockGameMode(raw: unknown): GameMode {
  if (
    raw === 'spectator' ||
    raw === 'survival_spectator' ||
    raw === 'creative_spectator' ||
    raw === 6 ||
    raw === 4 ||
    raw === 3
  ) {
    return 'spectator';
  }
  if (raw === 'creative' || raw === 1) return 'creative';
  if (raw === 'adventure' || raw === 2) return 'adventure';
  if (raw === 'survival' || raw === 0 || raw === 5) return 'survival';
  return 'unknown';
}

function toBedrockYawDeg(mineflayerYawRad: number): number {
  // Mineflayer yaw=0 faces -Z; Bedrock yaw=0 faces +Z, increasing clockwise.
  let deg = 180 - mineflayerYawRad * RAD_TO_DEG;
  deg = ((((deg + 180) % 360) + 360) % 360) - 180;
  return deg;
}

function toBedrockPitchDeg(mineflayerPitchRad: number): number {
  // Mineflayer +pitch looks up; Bedrock -pitch looks up.
  return Math.max(-89.9, Math.min(89.9, -mineflayerPitchRad * RAD_TO_DEG));
}

function sanitizeChatMessage(message: string): string {
  const clean = message.replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').trim();
  return clean.startsWith('/') ? clean.slice(1).trim() : clean;
}

function formatBedrockTarget(username: string): string | null {
  const clean = username.replace(/["\\\r\n\u0000-\u001f\u007f]+/g, '').trim();
  if (!clean || clean.length > 32) return null;
  return clean.includes(' ') ? `"${clean}"` : clean;
}

/**
 * Bedrock Edition adapter backed by `bedrock-protocol` 3.62.0.
 *
 * Uses pure-JS `jsp-raknet` by default (zero native C++/Rust build requirement),
 * supports official Xbox/MSA device-code auth for Android, iOS, PlayStation, and
 * Nintendo Switch title IDs, seals OAuth token caches at rest via `EncryptedAuthCache`,
 * drives movement through tick-paced `player_auth_input` (never teleport mode),
 * and sends private messages via `/msg`, `/tell`, or `/w`.
 */
export class BedrockAdapter implements PlatformAdapter {
  readonly edition = 'bedrock' as const;
  readonly events = new TypedEventEmitter<AdapterEvents>();
  readonly supportsTickCommand = false; // Java-only `/tick freeze`

  private client: Client | null = null;
  private authCache: EncryptedAuthCache | null = null;
  private connected = false;
  private position: Vec3Like | null = null;
  private velocity: Vec3Like = { x: 0, y: 0, z: 0 };
  private orientation: Orientation = { yaw: 0, pitch: 0 };
  private runtimeId: number | bigint = 0;
  private gameMode: GameMode = 'spectator';
  private dimension = 'overworld';
  private timeOfDay: number | null = null;
  private raining = false;
  private tick = 0n;
  private controls: Record<ControlKey, boolean> = emptyControlState();
  private players = new Map<string, BedrockTrackedPlayer>();
  private movementTimer: NodeJS.Timeout | null = null;
  private spectatorSpeedMultiplier = 1.0;
  private resolvedUsername: string;

  private readonly label: string;
  private readonly username: string;
  private readonly authMode: 'offline' | 'microsoft';
  private readonly authCacheDir: string;
  private readonly authPlatform: BedrockAuthPlatform;
  private readonly versionSetting: string;

  constructor(
    private readonly config: AdaConfig,
    private readonly logger: Logger,
    identity?: BotIdentityOverride,
  ) {
    this.label = identity?.name ?? config.bot.name;
    this.username = identity?.username ?? config.bot.username;
    this.resolvedUsername = this.username;
    this.authMode = identity?.auth ?? config.bot.auth;
    this.authCacheDir = identity?.authCacheDir ?? config.bot.authCacheDir;
    this.authPlatform = identity?.bedrockAuthPlatform ?? config.bot.bedrockAuthPlatform;
    this.versionSetting = identity?.version ?? config.bot.version;
  }

  getUsername(): string {
    return this.resolvedUsername;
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

    let profilesFolder: string | false = false;
    if (this.authMode === 'microsoft') {
      if (secCfg.encryptAuthCache) {
        this.authCache = new EncryptedAuthCache({
          baseDir: this.authCacheDir,
          botLabel: this.label,
          edition: 'bedrock',
          vaultPassphrase: process.env.ADA_VAULT_KEY,
          rsaPublicKeyPath: secCfg.rsaPublicKeyPath,
          rsaPrivateKeyPath: secCfg.rsaPrivateKeyPath,
          preferTmpfs: secCfg.preferTmpfsAuthCache,
          onWarn: (msg) => this.logger.warn(msg),
        });
        profilesFolder = this.authCache.open();
        this.logger.info(
          `[BedrockAdapter:${this.label}] Auth cache mode=${this.authCache.getMode()} (sealed=${this.authCache.isEncrypted()})`,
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

    let bedrockModule: typeof import('bedrock-protocol');
    try {
      const mod = await import('bedrock-protocol');
      bedrockModule = (mod.default ?? mod) as typeof import('bedrock-protocol');
    } catch (err) {
      throw new Error(
        `Failed to load bedrock-protocol (${(err as Error).message}). ` +
          'Keep raknetBackend set to "jsp-raknet" for pure-JS transport without native addons.',
      );
    }

    const version =
      this.versionSetting === 'auto'
        ? undefined
        : (this.versionSetting as Parameters<typeof bedrockModule.createClient>[0]['version']);

    const platformAuth = BEDROCK_AUTH_PLATFORM_MAP[this.authPlatform];

    this.logger.info(
      `[BedrockAdapter:${this.label}] Connecting as ${this.username} (${this.authMode}, platform=${this.authPlatform}, transport=${botCfg.raknetBackend}) -> ${botCfg.host}:${botCfg.port}`,
    );

    const clientOptions: Record<string, unknown> = {
      host: botCfg.host,
      port: botCfg.port,
      username: this.username,
      offline: this.authMode === 'offline',
      version,
      raknetBackend: botCfg.raknetBackend,
      profilesFolder,
      viewDistance: typeof botCfg.viewDistance === 'number' ? botCfg.viewDistance : 8,
      conLog: null,
      onMsaCode: (data: { verification_uri: string; user_code: string }) => {
        this.logger.info(
          `[Xbox/MSA Auth:${this.label}] Open ${data.verification_uri} and enter code: ${data.user_code}`,
        );
      },
    };

    if (this.authMode === 'microsoft') {
      clientOptions.authTitle = platformAuth.authTitle;
      clientOptions.deviceType = platformAuth.deviceType;
      clientOptions.deviceOS = platformAuth.deviceOS;
      clientOptions.flow = 'live';
    }

    const client = bedrockModule.createClient(
      clientOptions as unknown as Parameters<typeof bedrockModule.createClient>[0],
    );

    this.client = client;
    this.controls = emptyControlState();
    this.players.clear();
    this.tick = 0n;

    client.on('session', (profile: { name?: string }) => {
      if (typeof profile?.name === 'string' && profile.name.trim()) {
        this.resolvedUsername = profile.name.trim();
      }
    });

    client.on('start_game', (packet: Record<string, unknown>) => {
      const pos = packet.player_position as Vec3Like | undefined;
      if (pos && Number.isFinite(pos.x)) {
        this.position = { x: pos.x, y: pos.y, z: pos.z };
      }
      const rot = packet.rotation as { x?: number; z?: number } | undefined;
      if (rot && typeof rot.z === 'number') {
        this.orientation = {
          yaw: (180 - rot.z) * DEG_TO_RAD,
          pitch: -(rot.x ?? 0) * DEG_TO_RAD,
        };
      }
      if (packet.runtime_entity_id !== undefined) {
        this.runtimeId = packet.runtime_entity_id as number | bigint;
      }
      const mode = normalizeBedrockGameMode(packet.player_gamemode ?? packet.world_gamemode);
      if (mode !== 'unknown') {
        this.gameMode = mode;
      }
      if (typeof packet.dimension === 'number') {
        this.dimension = packet.dimension === 1 ? 'the_nether' : packet.dimension === 2 ? 'the_end' : 'overworld';
      }
    });

    client.on('spawn', () => {
      this.connected = true;
      try {
        this.authCache?.seal();
      } catch (err) {
        this.logger.warn(
          `[BedrockAdapter:${this.label}] Failed to seal auth cache on spawn: ${(err as Error).message}`,
        );
      }
      this.startMovementLoop();
      this.events.emit('spawn');
      this.events.emit('gameModeChanged', this.gameMode);
    });

    client.on('set_player_game_type', (packet: Record<string, unknown>) => {
      const mode = normalizeBedrockGameMode(packet.gamemode);
      if (mode !== 'unknown' && mode !== this.gameMode) {
        this.gameMode = mode;
        this.events.emit('gameModeChanged', mode);
      }
    });

    client.on('set_time', (packet: Record<string, unknown>) => {
      this.events.emit('serverActivity');
      if (typeof packet.time === 'number') {
        this.timeOfDay = packet.time;
      }
    });

    client.on('level_event', (packet: Record<string, unknown>) => {
      this.events.emit('serverActivity');
      if (packet.event === 'start_rain') this.raining = true;
      if (packet.event === 'stop_rain') this.raining = false;
    });

    client.on('correct_player_move_prediction', (packet: Record<string, unknown>) => {
      this.events.emit('serverActivity');
      const pos = packet.position as Vec3Like | undefined;
      const delta = packet.delta as Vec3Like | undefined;
      if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y) && Number.isFinite(pos.z)) {
        // Honor BDS server-authoritative movement correction cleanly
        this.position = { x: pos.x, y: pos.y, z: pos.z };
        this.velocity =
          delta && Number.isFinite(delta.x) && Number.isFinite(delta.y) && Number.isFinite(delta.z)
            ? { x: delta.x, y: delta.y, z: delta.z }
            : { x: 0, y: 0, z: 0 };
      }
    });

    client.on('player_list', (packet: Record<string, unknown>) => {
      this.events.emit('serverActivity');
      const records = packet.records as { type?: string; records?: Array<Record<string, unknown>> } | undefined;
      if (!records || !Array.isArray(records.records)) return;
      for (const entry of records.records) {
        const uuid = typeof entry.uuid === 'string' ? entry.uuid : null;
        if (!uuid) continue;
        if (records.type === 'remove') {
          const existing = this.players.get(uuid);
          this.players.delete(uuid);
          if (existing && existing.username !== this.resolvedUsername) {
            this.events.emit('playerLeft', existing.username);
          }
        } else {
          const username = typeof entry.username === 'string' ? entry.username : uuid;
          if (username === this.resolvedUsername) continue;
          const isNew = !this.players.has(uuid);
          this.players.set(uuid, {
            username,
            uuid,
            runtimeId: entry.entity_unique_id !== undefined ? String(entry.entity_unique_id) : null,
            position: this.players.get(uuid)?.position ?? null,
            gamemode: this.players.get(uuid)?.gamemode ?? 'unknown',
          });
          if (isNew) this.events.emit('playerJoined', username);
        }
      }
    });

    client.on('move_player', (packet: Record<string, unknown>) => {
      this.events.emit('serverActivity');
      const pos = packet.position as Vec3Like | undefined;
      const rid = packet.runtime_id !== undefined ? String(packet.runtime_id) : null;
      if (!pos || !rid) return;
      if (rid === String(this.runtimeId)) {
        // Server correction applied cleanly
        this.position = { x: pos.x, y: pos.y, z: pos.z };
        this.velocity = { x: 0, y: 0, z: 0 };
        return;
      }
      for (const p of this.players.values()) {
        if (p.runtimeId === rid) {
          p.position = { x: pos.x, y: pos.y, z: pos.z };
        }
      }
    });

    client.on('text', (packet: Record<string, unknown>) => {
      this.events.emit('serverActivity');
      const msg = typeof packet.message === 'string' ? packet.message : '';
      const from = typeof packet.source_name === 'string' ? packet.source_name : '';
      if ((packet.type === 'whisper' || packet.type === 'json_whisper') && msg && from !== this.resolvedUsername) {
        this.events.emit('whisper', from || 'unknown', msg);
      } else if (msg) {
        this.events.emit('systemMessage', msg);
      }
    });

    client.on('kick', (packet: Record<string, unknown>) => {
      this.connected = false;
      this.stopMovementLoop();
      const msg = typeof packet.message === 'string' ? packet.message : JSON.stringify(packet);
      this.events.emit('kicked', msg);
    });

    client.on('error', (err: unknown) => {
      this.connected = false;
      this.events.emit('error', err instanceof Error ? err : new Error(String(err)));
    });

    client.on('close', () => {
      this.connected = false;
      this.stopMovementLoop();
      this.events.emit('end', 'bedrock_closed');
    });
  }

  private startMovementLoop(): void {
    this.stopMovementLoop();
    this.movementTimer = setInterval(() => {
      if (!this.connected || !this.client || !this.position) return;

      const step = stepSpectatorFlight({
        position: this.position,
        velocity: this.velocity,
        orientation: this.orientation,
        controls: this.controls,
        flyingSpeed: 0.05,
        speedMultiplier: this.spectatorSpeedMultiplier,
      });

      this.position = step.position;
      this.velocity = step.velocity;
      this.tick += 1n;

      const moveX = (this.controls.right ? 1 : 0) - (this.controls.left ? 1 : 0);
      const moveZ = (this.controls.forward ? 1 : 0) - (this.controls.back ? 1 : 0);
      const yawDeg = toBedrockYawDeg(this.orientation.yaw);
      const pitchDeg = toBedrockPitchDeg(this.orientation.pitch);

      try {
        // Modern Bedrock server-authoritative input packet (never sets teleport mode)
        this.client.queue('player_auth_input', {
          pitch: pitchDeg,
          yaw: yawDeg,
          position: this.position,
          move_vector: { x: moveX, z: moveZ },
          head_yaw: yawDeg,
          input_data: {
            ascend: this.controls.jump,
            descend: this.controls.sneak,
            up: this.controls.forward,
            down: this.controls.back,
            left: this.controls.left,
            right: this.controls.right,
            jumping: this.controls.jump,
            sneaking: this.controls.sneak,
            sprinting: this.controls.sprint,
            persist_sneak: false,
            north_jump: false,
            jump_down: this.controls.jump,
            sprint_down: this.controls.sprint,
            change_height: false,
            want_up: this.controls.jump,
            want_down: this.controls.sneak,
            stop_flying: false,
            start_flying: false,
          },
          input_mode: 'mouse',
          play_mode: 'normal',
          interaction_model: 'crosshair',
          interact_rotation: { x: pitchDeg, z: yawDeg },
          tick: this.tick,
          delta: step.delta,
          analogue_move_vector: { x: moveX, z: moveZ },
          camera_orientation: {
            x: -Math.sin(this.orientation.yaw) * Math.cos(this.orientation.pitch),
            y: Math.sin(this.orientation.pitch),
            z: -Math.cos(this.orientation.yaw) * Math.cos(this.orientation.pitch),
          },
          raw_move_vector: { x: moveX, z: moveZ },
        });
      } catch (err) {
        this.logger.debug(`[BedrockAdapter:${this.label}] player_auth_input send skipped: ${(err as Error).message}`);
      }

      this.events.emit('physicsTick');
    }, TICK_MS);
    this.movementTimer.unref?.();
  }

  private stopMovementLoop(): void {
    if (this.movementTimer) {
      clearInterval(this.movementTimer);
      this.movementTimer = null;
    }
  }

  async disconnect(reason = `${this.label} disconnecting gracefully`): Promise<void> {
    this.clearControlStates();
    await this.cleanup(reason);
  }

  private async cleanup(reason?: string): Promise<void> {
    this.stopMovementLoop();
    this.connected = false;
    const client = this.client;
    this.client = null;
    if (client) {
      try {
        client.disconnect();
      } catch {
        try {
          client.close();
        } catch {
          // Already closed
        }
      }
    }
    const cache = this.authCache;
    this.authCache = null;
    if (cache) {
      try {
        cache.close();
      } catch (err) {
        this.logger.warn(`[BedrockAdapter:${this.label}] Failed to seal/wipe auth cache: ${(err as Error).message}`);
      }
    }
  }

  isConnected(): boolean {
    return this.connected && this.client !== null && this.position !== null;
  }

  getPosition(): Vec3Like | null {
    return this.position ? { ...this.position } : null;
  }

  getOrientation(): Orientation | null {
    return { ...this.orientation };
  }

  getVelocity(): Vec3Like | null {
    return { ...this.velocity };
  }

  getGameMode(): GameMode {
    return this.gameMode;
  }

  getDimension(): string {
    return this.dimension;
  }

  getTimeOfDay(): number | null {
    return this.timeOfDay;
  }

  getIsRaining(): boolean {
    return this.raining;
  }

  getPing(): number | null {
    return null;
  }

  getVersion(): string {
    const clientVer = (this.client as unknown as { options?: { version?: string } } | null)?.options?.version;
    return clientVer ?? this.versionSetting;
  }

  getFlyingSpeed(): number {
    return 0.05;
  }

  getPlayers(): PlayerSnapshot[] {
    const out: PlayerSnapshot[] = [];
    for (const p of this.players.values()) {
      const distance =
        p.position && this.position
          ? Math.hypot(p.position.x - this.position.x, p.position.y - this.position.y, p.position.z - this.position.z)
          : null;
      out.push({
        username: p.username,
        uuid: p.uuid,
        position: p.position ? { ...p.position } : null,
        distance,
        gamemode: p.gamemode,
      });
    }
    return out;
  }

  setControlState(control: ControlKey, active: boolean): void {
    this.controls[control] = active;
  }

  getControlState(control: ControlKey): boolean {
    return this.controls[control];
  }

  clearControlStates(): void {
    this.controls = emptyControlState();
  }

  async setLook(yaw: number, pitch: number): Promise<void> {
    if (!Number.isFinite(yaw) || !Number.isFinite(pitch)) return;
    this.orientation = {
      yaw,
      pitch: Math.max(-Math.PI / 2 + 0.01, Math.min(Math.PI / 2 - 0.01, pitch)),
    };
  }

  async whisper(targetUsername: string, message: string, command: WhisperCommand = 'msg'): Promise<boolean> {
    if (!this.client || !this.connected) return false;
    const formattedTarget = formatBedrockTarget(targetUsername);
    if (!formattedTarget) return false;
    if (targetUsername.trim().toLowerCase() === this.resolvedUsername.toLowerCase()) return false;
    const clean = sanitizeChatMessage(message);
    if (!clean) return false;
    await this.sendCommand(`/${command} ${formattedTarget} ${clean.slice(0, 220)}`);
    return true;
  }

  async sendCommand(command: string): Promise<void> {
    if (!this.client || !this.connected) return;
    const cmd = command.startsWith('/') ? command : `/${command}`;
    this.client.queue('command_request', {
      command: cmd,
      origin: {
        type: 'player',
        uuid: '00000000-0000-0000-0000-000000000000',
        request_id: String(Date.now()),
      },
      internal: false,
      version: 52,
    });
  }
}
