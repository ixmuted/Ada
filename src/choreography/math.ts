import crypto from 'node:crypto';
import type { Orientation, Vec3Like } from '../adapters/types.js';

const DEG_TO_RAD = Math.PI / 180;
const TWO_PI = Math.PI * 2;

export type EasingName = 'linear' | 'sine' | 'cubic' | 'quintic' | 'overshoot';

/**
 * Deterministic Mulberry32 PRNG for reproducible tests and simulations.
 */
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Cryptographically strong uniform PRNG in `[0, 1)`.
 */
export function cryptoRandom(): number {
  return crypto.randomBytes(4).readUInt32BE(0) / 4294967296;
}

/**
 * Box-Muller Gaussian sample clamped to `[mean - 2.5*std, mean + 2.5*std]`.
 */
export function gaussianSample(mean: number, stdDev: number, rng: () => number): number {
  const u1 = Math.max(1e-7, rng());
  const u2 = rng();
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(TWO_PI * u2);
  const clamped = Math.max(-2.5, Math.min(2.5, z));
  return mean + clamped * stdDev;
}

/**
 * Human-paced delay using Gaussian-weighted variance plus rare natural pause tail.
 */
export function sampleNaturalDelay(minMs: number, maxMs: number, rng: () => number): number {
  const mean = (minMs + maxMs) / 2;
  const std = Math.max(1, (maxMs - minMs) / 4.2);
  let delay = gaussianSample(mean, std, rng);
  if (rng() < 0.08) {
    delay += (maxMs - minMs) * (0.2 + rng() * 0.45);
  }
  return Math.max(minMs, Math.round(delay));
}

/**
 * Normalize angle into `(-π, π]` so yaw never grows unbounded and avoids float32 precision loss.
 */
export function wrapAngleRad(angle: number): number {
  let out = angle % TWO_PI;
  if (out > Math.PI) out -= TWO_PI;
  if (out <= -Math.PI) out += TWO_PI;
  return out;
}

/**
 * Shortest signed angular difference from `from` to `to` in `(-π, π]`.
 */
export function shortestAngleDelta(from: number, to: number): number {
  return wrapAngleRad(to - from);
}

/**
 * Clamp pitch safely within configured bounds (radians).
 */
export function clampPitchRad(pitch: number, minDeg = -80, maxDeg = 80): number {
  return Math.max(minDeg * DEG_TO_RAD, Math.min(maxDeg * DEG_TO_RAD, pitch));
}

/**
 * Compute exact Minecraft vanilla mouse sensitivity GCD step in radians.
 * Formula: `f = sensitivity * 0.6 + 0.2; stepDeg = f^3 * 8 * 0.15`.
 */
export function minecraftSensitivityStepRad(sensitivity = 0.5): number {
  const clamped = Math.max(0.05, Math.min(1.0, sensitivity));
  const f = clamped * 0.6 + 0.2;
  const stepDeg = f * f * f * 8.0 * 0.15;
  return stepDeg * DEG_TO_RAD;
}

/**
 * Quantize an angular delta to integer increments of the Minecraft sensitivity GCD.
 */
export function quantizeAngleDelta(deltaRad: number, sensitivity = 0.5): number {
  const step = minecraftSensitivityStepRad(sensitivity);
  return Math.round(deltaRad / step) * step;
}

/**
 * Compute look orientation (radians) from `origin` toward `target` using Mineflayer/Java yaw convention:
 * `yaw = atan2(-dx, -dz)`, `pitch = atan2(dy, sqrt(dx² + dz²))`.
 */
export function lookAtOrientation(origin: Vec3Like, target: Vec3Like): Orientation {
  const dx = target.x - origin.x;
  const dy = target.y - origin.y;
  const dz = target.z - origin.z;
  const horiz = Math.hypot(dx, dz);
  const yaw = wrapAngleRad(Math.atan2(-dx, -dz));
  const pitch = horiz < 1e-6 ? (dy >= 0 ? Math.PI / 2 - 0.02 : -Math.PI / 2 + 0.02) : Math.atan2(dy, horiz);
  return { yaw, pitch };
}

/**
 * Smooth easing curves for camera kinematics. `quintic` matches minimum-jerk human motion.
 */
export function easeProgress(t: number, mode: EasingName = 'quintic'): number {
  const x = Math.max(0, Math.min(1, t));
  switch (mode) {
    case 'linear':
      return x;
    case 'sine':
      return 0.5 - 0.5 * Math.cos(Math.PI * x);
    case 'cubic':
      return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
    case 'quintic':
      // Flash & Hogan (1985) minimum-jerk trajectory: 10t³ - 15t⁴ + 6t⁵
      return x * x * x * (10 + x * (-15 + 6 * x));
    case 'overshoot': {
      // Gentle easeOutBack settle (~4% overshoot)
      const c1 = 1.1;
      const c3 = c1 + 1;
      return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
    }
  }
}

/**
 * Ornstein-Uhlenbeck mean-reverting process for organic subtle camera breathing/sway.
 */
export class OrnsteinUhlenbeck {
  private value = 0;

  constructor(
    private readonly theta = 0.25,
    private readonly sigma = 0.004,
    private readonly maxAbs = 0.04,
  ) {}

  step(dtSeconds: number, rng: () => number): number {
    const noise = gaussianSample(0, 1, rng);
    this.value += -this.theta * this.value * dtSeconds + this.sigma * Math.sqrt(Math.max(0.001, dtSeconds)) * noise;
    this.value = Math.max(-this.maxAbs, Math.min(this.maxAbs, this.value));
    return this.value;
  }

  reset(): void {
    this.value = 0;
  }
}
