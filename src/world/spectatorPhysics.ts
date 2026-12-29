import type { ControlKey, Orientation, Vec3Like } from '../adapters/types.js';

export interface SpectatorPhysicsInput {
  position: Vec3Like;
  velocity: Vec3Like;
  orientation: Orientation;
  controls: Record<ControlKey, boolean>;
  flyingSpeed?: number;
}

export interface SpectatorPhysicsStepResult {
  position: Vec3Like;
  velocity: Vec3Like;
  delta: Vec3Like;
}

const DEFAULT_FLYING_SPEED = 0.05; // Vanilla Minecraft abilities.flyingSpeed
const HORIZONTAL_DRAG = 0.91; // Vanilla LivingEntity air drag
const VERTICAL_DRAG = 0.6; // Vanilla creative/spectator flying vertical damping
const INPUT_SCALE = 0.98; // Vanilla MovementInput scaling
const VERTICAL_MULTIPLIER = 3.0; // Vanilla Player.travel() vertical impulse multiplier
const MAX_DELTA_PER_TICK = 1.15; // Defensive speed clamp well within vanilla spectator sprint speed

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
  const baseFlyingSpeed =
    typeof input.flyingSpeed === 'number' && Number.isFinite(input.flyingSpeed) && input.flyingSpeed > 0
      ? Math.min(input.flyingSpeed, 0.25)
      : DEFAULT_FLYING_SPEED;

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

  // Defensive per-tick velocity clamp (prevents any unexpected runaway velocity)
  const speed = Math.hypot(vx, vy, vz);
  if (speed > MAX_DELTA_PER_TICK) {
    const factor = MAX_DELTA_PER_TICK / speed;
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
