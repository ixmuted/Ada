import type { ControlKey, GameMode, Orientation, PlatformEdition, Vec3Like } from '../adapters/types.js';

export interface SpectatorPhysicsInput {
  position: Vec3Like;
  velocity: Vec3Like;
  orientation: Orientation;
  controls: Record<ControlKey, boolean>;
  flyingSpeed?: number;
  /** Local scroll-wheel style speed multiplier (clamped [0.25, 2.0]). Vanilla Java spectator adjusts speed client-side. */
  speedMultiplier?: number;
}

export interface SpectatorPhysicsStepResult {
  position: Vec3Like;
  velocity: Vec3Like;
  delta: Vec3Like;
}

export interface ModeMovementCapabilities {
  edition: PlatformEdition;
  gameMode: GameMode;
  canFly: boolean;
  canNoClip: boolean;
  supportsZeroGravity: boolean;
  supportsScrollSpeed: boolean;
  supportsGroundPathfinder: boolean;
  supportsSurfaceActions: boolean;
  supportsTickCommand: boolean;
  supportsEntitySpectatePacket: boolean;
  privateMessageCommands: readonly string[];
  notes: string;
}

const DEFAULT_FLYING_SPEED = 0.05; // Vanilla Minecraft abilities.flyingSpeed
const HORIZONTAL_DRAG = 0.91; // Vanilla LivingEntity air drag
const VERTICAL_DRAG = 0.6; // Vanilla creative/spectator flying vertical damping
const INPUT_SCALE = 0.98; // Vanilla MovementInput scaling
const VERTICAL_MULTIPLIER = 3.0; // Vanilla Player.travel() vertical impulse multiplier
const BASE_MAX_DELTA_PER_TICK = 1.15; // Safe clamp well below vanilla spectator max (2.178 b/tick walk, 4.355 b/tick sprint)
const ABSOLUTE_MAX_DELTA_PER_TICK = 1.85;

/**
 * Clamp spectator scroll-wheel speed multiplier safely inside `[0.25, 2.0]`.
 */
export function clampSpectatorSpeedMultiplier(multiplier = 1.0): number {
  if (typeof multiplier !== 'number' || !Number.isFinite(multiplier)) return 1.0;
  return Math.max(0.25, Math.min(2.0, multiplier));
}

/**
 * Describe real Minecraft movement, camera, and command capabilities supported by
 * the connected edition and game mode (verified against minecraft-data 1.21.11 / bedrock_1.21.93).
 *
 * Note on Java's serverbound `spectate` packet: although Java 1.21.11 defines `packet_spectate`,
 * it instructs the server to teleport the player directly to the target entity UUID, so Ada
 * intentionally keeps it disabled and tracks entities smoothly through camera + flight physics instead.
 */
export function getSpectatorCapabilities(
  edition: PlatformEdition,
  gameMode: GameMode,
): ModeMovementCapabilities {
  const isSpectator = gameMode === 'spectator';
  const isCreative = gameMode === 'creative';
  const isJava = edition === 'java';
  return {
    edition,
    gameMode,
    canFly: isSpectator || isCreative,
    canNoClip: isSpectator,
    supportsZeroGravity: isSpectator,
    supportsScrollSpeed: isSpectator && isJava,
    supportsGroundPathfinder: !isSpectator && isJava,
    supportsSurfaceActions: !isSpectator,
    supportsTickCommand: isJava,
    supportsEntitySpectatePacket: isSpectator && isJava,
    privateMessageCommands: ['msg', 'tell', 'w'],
    notes: isSpectator
      ? isJava
        ? 'Java Spectator: zero-gravity flight, noclip through blocks, client-side scroll speed, smooth camera tracking.'
        : 'Bedrock Spectator: flight & noclip via player_auth_input; no /tick command or entity spectate packet.'
      : isCreative
        ? 'Creative mode: surface movement supported; flight obeys solid block collisions (no noclip).'
        : 'Surface mode (survival/adventure): gravity & collisions active; uses real ground pathfinding when available.',
  };
}

/**
 * Pure vanilla Minecraft 20 Hz Spectator/Creative flight integrator.
 *
 * Ground-truth rationale:
 * `prismarine-physics` (used internally by Mineflayer 4.39.1) does NOT simulate
 * `abilities.flying` — leaving it enabled applies survival gravity even in Spectator mode.
 *
 * This integrator advances position purely from active control states (`forward`, `back`,
 * `left`, `right`, `jump`, `sneak`, `sprint`) using the exact yaw basis from `prismarine-physics`:
 *   look = (-sin(yaw) * cos(pitch), sin(pitch), -cos(yaw) * cos(pitch))
 *   dx_acc =  strafe * cos(yaw) - forward * sin(yaw)
 *   dz_acc = -forward * cos(yaw) - strafe * sin(yaw)
 * where `strafe = (right - left) * 0.98` and `forward = (forward - back) * 0.98`.
 *
 * Zero teleports, zero gravity drift, zero NaN propagation.
 */
export function stepSpectatorFlight(input: SpectatorPhysicsInput): SpectatorPhysicsStepResult {
  const { position, velocity, orientation, controls } = input;
  const speedMultiplier = clampSpectatorSpeedMultiplier(input.speedMultiplier ?? 1.0);
  const rawFlyingSpeed =
    typeof input.flyingSpeed === 'number' && Number.isFinite(input.flyingSpeed) && input.flyingSpeed > 0
      ? Math.min(input.flyingSpeed, 0.25)
      : DEFAULT_FLYING_SPEED;
  const baseFlyingSpeed = rawFlyingSpeed * speedMultiplier;

  const yaw = Number.isFinite(orientation.yaw) ? orientation.yaw : 0;
  let vx = Number.isFinite(velocity.x) ? velocity.x : 0;
  let vy = Number.isFinite(velocity.y) ? velocity.y : 0;
  let vz = Number.isFinite(velocity.z) ? velocity.z : 0;

  // Vertical acceleration (no gravity in spectator flight)
  const verticalInput = (controls.jump ? 1 : 0) - (controls.sneak ? 1 : 0);
  if (verticalInput !== 0) {
    vy += verticalInput * baseFlyingSpeed * VERTICAL_MULTIPLIER * (controls.sprint ? 1.5 : 1.0);
  }

  // Horizontal input vector matching vanilla / prismarine-physics basis
  let strafe = ((controls.right ? 1 : 0) - (controls.left ? 1 : 0)) * INPUT_SCALE;
  let forward = ((controls.forward ? 1 : 0) - (controls.back ? 1 : 0)) * INPUT_SCALE;

  const inputMag = Math.hypot(strafe, forward);
  if (inputMag >= 0.01) {
    const accel = baseFlyingSpeed * (controls.sprint ? 2.0 : 1.0);
    const scale = accel / Math.max(inputMag, 1.0);
    strafe *= scale;
    forward *= scale;

    const sinYaw = Math.sin(yaw);
    const cosYaw = Math.cos(yaw);
    vx += strafe * cosYaw - forward * sinYaw;
    vz += -forward * cosYaw - strafe * sinYaw;
  }

  // Defensive per-tick velocity clamp (prevents runaway velocity while honoring scroll-speed range)
  const maxDelta = Math.min(
    ABSOLUTE_MAX_DELTA_PER_TICK,
    BASE_MAX_DELTA_PER_TICK * Math.max(1, speedMultiplier),
  );
  const speed = Math.hypot(vx, vy, vz);
  if (speed > maxDelta) {
    const factor = maxDelta / speed;
    vx *= factor;
    vy *= factor;
    vz *= factor;
  }

  const nextPos: Vec3Like = {
    x: position.x + vx,
    y: position.y + vy,
    z: position.z + vz,
  };

  const delta: Vec3Like = { x: vx, y: vy, z: vz };

  // Apply vanilla flying damping for the next tick
  vx *= HORIZONTAL_DRAG;
  vz *= HORIZONTAL_DRAG;
  vy *= VERTICAL_DRAG;

  // Snap microscopic residual float noise cleanly to 0
  if (Math.abs(vx) < 1e-4) vx = 0;
  if (Math.abs(vy) < 1e-4) vy = 0;
  if (Math.abs(vz) < 1e-4) vz = 0;

  return {
    position: nextPos,
    velocity: { x: vx, y: vy, z: vz },
    delta,
  };
}

/**
 * Create a clean all-false control state record.
 */
export function emptyControlState(): Record<ControlKey, boolean> {
  return {
    forward: false,
    back: false,
    left: false,
    right: false,
    jump: false,
    sneak: false,
    sprint: false,
  };
}
