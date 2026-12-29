import type { TypedEventEmitter } from '../core/eventBus.js';

export type ControlKey = 'forward' | 'back' | 'left' | 'right' | 'jump' | 'sneak' | 'sprint';
export type GameMode = 'survival' | 'creative' | 'adventure' | 'spectator' | 'unknown';
export type PlatformEdition = 'java' | 'bedrock';

export interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

export interface Orientation {
  /** Yaw in radians (Mineflayer convention: 0 faces -Z / north, +left / -right). */
  yaw: number;
  /** Pitch in radians (+up, -down, clamped inside [-π/2, π/2]). */
  pitch: number;
}

export interface PlayerSnapshot {
  username: string;
  uuid: string | null;
  position: Vec3Like | null;
  distance: number | null;
  gamemode: GameMode;
}

export type WhisperCommand = 'msg' | 'tell' | 'w';

export interface BotIdentityOverride {
  name: string;
  username: string;
  edition?: PlatformEdition;
  auth?: 'offline' | 'microsoft';
  authCacheDir?: string;
  bedrockAuthPlatform?: 'nintendo' | 'android' | 'ios' | 'playstation';
  version?: string;
}

export interface GroundNavigationOptions {
  range?: number;
  timeoutMs?: number;
  allowParkour?: boolean;
  canOpenDoors?: boolean;
}

export interface AdapterEvents extends Record<string, (...args: never[]) => void> {
  spawn: () => void;
  error: (error: Error) => void;
  end: (reason: string) => void;
  kicked: (reason: string) => void;
  playerJoined: (username: string) => void;
  playerLeft: (username: string) => void;
  gameModeChanged: (mode: GameMode) => void;
  systemMessage: (message: string) => void;
  whisper: (from: string, message: string) => void;
  serverActivity: () => void;
  physicsTick: () => void;
}

/**
 * Unified interface across Java (`mineflayer`) and Bedrock (`bedrock-protocol`).
 *
 * Movement Invariant:
 * Adapters MUST NEVER issue `/tp` commands or jump entity position directly to arbitrary
 * coordinates. All movement flows exclusively through control states, real pathfinding
 * (`mineflayer-pathfinder` on ground / 3D A* in air), and velocity-clamped 20 Hz physics integration.
 */
export interface PlatformAdapter {
  readonly edition: PlatformEdition;
  readonly events: TypedEventEmitter<AdapterEvents>;
  readonly supportsTickCommand: boolean;

  connect(): Promise<void>;
  disconnect(reason?: string): Promise<void>;
  isConnected(): boolean;

  getUsername?(): string;
  getPosition(): Vec3Like | null;
  getOrientation(): Orientation | null;
  getVelocity(): Vec3Like | null;
  getGameMode(): GameMode;
  getDimension(): string;
  getTimeOfDay(): number | null;
  getIsRaining(): boolean;
  getPing(): number | null;
  getVersion(): string;
  getFlyingSpeed(): number;
  getPlayers(): PlayerSnapshot[];

  setControlState(control: ControlKey, active: boolean): void;
  getControlState(control: ControlKey): boolean;
  clearControlStates(): void;

  /** Adjust local spectator flight speed multiplier (clamped [0.25, 2.0]). */
  setSpectatorSpeedMultiplier?(multiplier: number): void;
  getSpectatorSpeedMultiplier?(): number;

  /** Smoothly update target look direction (radians). Never forces instant teleport snaps. */
  setLook(yaw: number, pitch: number): Promise<void>;

  /** Query loaded world geometry so 3D air pathfinding avoids solid blocks when known. */
  isBlockSolid?(pos: Vec3Like): boolean;

  /** Navigate via real ground pathfinding (`mineflayer-pathfinder`) when in non-spectator mode. */
  navigateGround?(target: Vec3Like, options?: GroundNavigationOptions): Promise<boolean>;
  stopNavigation?(): void;

  /** Surface-only visual actions; safe no-ops in spectator mode. */
  swingArm?(): void;
  cycleHotbar?(slot: number): void;

  /** Send a private message ONLY (never public chat) via `/msg`, `/tell`, or `/w`. */
  whisper?(targetUsername: string, message: string, command?: WhisperCommand): Promise<boolean>;

  /** Dispatch a server command (e.g. `/tick freeze`, `/tick unfreeze`, `/gamemode spectator`). */
  sendCommand(command: string): Promise<void>;
}
