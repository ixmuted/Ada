import { createSeededRng } from '../choreography/math.js';
import type { SessionDurationBand, SisterAvailabilitySnapshot } from './types.js';

const MS_PER_MIN = 60_000;
const MS_PER_DAY = 86_400_000;

export interface MultiDayAbsenceConfig {
  multiDayAbsenceEnabled: boolean;
  absenceChance: number;
  absenceMinDays: number;
  absenceMaxDays: number;
  absenceMaxSimultaneous: number;
}

export interface SessionDurationConfig {
  sceneMinMinutes: number;
  sceneMaxMinutes: number;
  adaStayMinMinutes: number;
  adaStayMaxMinutes: number;
  adaBreakMinMinutes: number;
  adaBreakMaxMinutes: number;
  longSessionMinMinutes: number;
  longSessionMaxMinutes: number;
}

export interface AvailabilityRosterEntry {
  name: string;
  joinWeight: number;
}

/**
 * Deterministically evaluate which sisters are on a seeded multi-day break ("away for a few days")
 * at timestamp `now`.
 *
 * Anchored to the UTC start of the current year with `(seed ^ year)` so results remain
 * consistent across process restarts for the same seed, while varying across seeds and windows.
 * Always keeps at least 2 sisters available when the roster has >= 2 members so Ada has coverage
 * for rotations and non-moderation disconnects.
 */
export function evaluateMultiDayAvailability(
  seed: number,
  roster: readonly AvailabilityRosterEntry[],
  cfg: MultiDayAbsenceConfig,
  now = Date.now(),
): SisterAvailabilitySnapshot[] {
  if (!cfg.multiDayAbsenceEnabled || roster.length === 0 || cfg.absenceMaxSimultaneous <= 0) {
    return roster.map((m) => ({
      name: m.name,
      available: true,
      awayUntil: null,
      reason: cfg.multiDayAbsenceEnabled ? 'available' : 'disabled',
    }));
  }

  const maxAway = Math.min(cfg.absenceMaxSimultaneous, Math.max(0, roster.length - 2));
  if (maxAway <= 0) {
    return roster.map((m) => ({
      name: m.name,
      available: true,
      awayUntil: null,
      reason: 'available',
    }));
  }

  const year = new Date(now).getUTCFullYear();
  const yearStart = Date.UTC(year, 0, 1);
  const subSeed = (seed ^ Math.imul(year, 0x9e3779b1) ^ 0x51a7c3d9) >>> 0;
  const rng = createSeededRng(subSeed);

  const minDays = Math.max(0.1, cfg.absenceMinDays);
  const maxDays = Math.max(minDays, cfg.absenceMaxDays);

  let cursor = yearStart;
  let prevAway = new Set<string>();
  let currentAway = new Set<string>();
  let currentWindowEnd = yearStart + Math.round(minDays * MS_PER_DAY);

  // Guard against unexpected clocks before yearStart or runaway tiny windows
  const maxIterations = 2000;
  for (let i = 0; i < maxIterations; i++) {
    const spanDays = minDays + rng() * (maxDays - minDays);
    const windowMs = Math.max(60 * MS_PER_MIN, Math.round(spanDays * MS_PER_DAY));
    const windowEnd = cursor + windowMs;

    const chosen = new Set<string>();
    if (rng() < cfg.absenceChance) {
      const candidates = [...roster];
      const count = 1 + (maxAway > 1 && rng() < 0.35 ? 1 : 0);
      const target = Math.min(count, maxAway, candidates.length);
      for (let k = 0; k < target && candidates.length > 0; k++) {
        // Inverse joinWeight bias (lower-weight sisters take breaks slightly more often)
        // plus cooldown penalty so the same sister rarely gets back-to-back multi-day breaks.
        const weights = candidates.map((m) => {
          const base = 1 / Math.max(0.1, m.joinWeight);
          return prevAway.has(m.name) ? base * 0.25 : base;
        });
        const total = weights.reduce((a, b) => a + b, 0);
        let roll = rng() * total;
        let pickIdx = 0;
        for (let j = 0; j < candidates.length; j++) {
          roll -= weights[j];
          if (roll <= 0) {
            pickIdx = j;
            break;
          }
        }
        chosen.add(candidates.splice(pickIdx, 1)[0].name);
      }
    }

    if (now < windowEnd || i === maxIterations - 1) {
      currentAway = chosen;
      currentWindowEnd = windowEnd;
      break;
    }

    prevAway = chosen;
    cursor = windowEnd;
  }

  const awayUntilIso = new Date(currentWindowEnd).toISOString();
  return roster.map((m) => {
    const isAway = currentAway.has(m.name);
    return {
      name: m.name,
      available: !isAway,
      awayUntil: isAway ? awayUntilIso : null,
      reason: isAway ? 'multi_day_break' : 'available',
    };
  });
}

function pairKey(a: string, b: string): string {
  return [a.toLowerCase(), b.toLowerCase()].sort().join('|');
}

/**
 * Generate seeded co-play affinity multipliers in `[0.45, 1.55]` between pairs of sisters
 * so some combinations hang out more often and others rarely overlap.
 */
export function buildSeededPairAffinities(seed: number, names: readonly string[]): Map<string, number> {
  const rng = createSeededRng((seed ^ 0x2c1b3c6d) >>> 0);
  const map = new Map<string, number>();
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      const affinity = 0.45 + rng() * 1.1;
      map.set(pairKey(names[i], names[j]), Number(affinity.toFixed(3)));
    }
  }
  return map;
}

export function getPairAffinity(affinities: Map<string, number>, a: string, b: string): number {
  return affinities.get(pairKey(a, b)) ?? 1.0;
}

function sampleRangeMinutes(minMin: number, maxMin: number, rng: () => number): number {
  const lo = Math.max(0.05, minMin);
  const hi = Math.max(lo, maxMin);
  return lo + rng() * (hi - lo);
}

/**
 * Pick a human-like mixed-scale session duration spanning quick drop-ins (minutes),
 * normal sessions (~45–95m), and long hangouts (2–3 hours), scaled by the active
 * sisters' `stayDurationMultiplier`.
 */
export function pickSceneDuration(
  scene: string,
  cfg: SessionDurationConfig,
  avgStayMultiplier: number,
  rng: () => number,
): { durationMs: number; band: SessionDurationBand } {
  const stayScale = Math.max(0.7, Math.min(1.4, avgStayMultiplier));
  const roll = rng();

  const longMin = Math.max(cfg.sceneMinMinutes, cfg.longSessionMinMinutes);
  const longMax = Math.max(longMin, cfg.longSessionMaxMinutes);

  if (scene === 'ada_only') {
    if (roll < 0.14) {
      const mins = sampleRangeMinutes(cfg.sceneMinMinutes, cfg.sceneMaxMinutes, rng);
      return { durationMs: Math.round(mins * MS_PER_MIN), band: 'quick' };
    }
    if (roll < 0.57) {
      const medMax = Math.max(cfg.adaStayMinMinutes, Math.min(cfg.adaStayMaxMinutes, longMin));
      const mins = sampleRangeMinutes(cfg.adaStayMinMinutes, medMax, rng);
      return { durationMs: Math.round(mins * MS_PER_MIN), band: 'medium' };
    }
    const mins = sampleRangeMinutes(longMin, longMax, rng);
    return { durationMs: Math.round(mins * MS_PER_MIN), band: 'long' };
  }

  if (scene.startsWith('ada_plus_')) {
    if (roll < 0.16) {
      const mins = sampleRangeMinutes(cfg.sceneMinMinutes, cfg.sceneMaxMinutes, rng) * stayScale;
      return { durationMs: Math.round(mins * MS_PER_MIN), band: 'quick' };
    }
    if (roll < 0.56) {
      const medMin = Math.min(cfg.sceneMaxMinutes, longMin);
      const medMax = Math.max(medMin, Math.min(95, longMin));
      const mins = sampleRangeMinutes(medMin, medMax, rng) * stayScale;
      return { durationMs: Math.round(mins * MS_PER_MIN), band: 'medium' };
    }
    const mins = sampleRangeMinutes(longMin, longMax, rng) * stayScale;
    return { durationMs: Math.round(mins * MS_PER_MIN), band: 'long' };
  }

  // Ada-break scenes (`one_sister`, `two_sisters`): usually shorter, occasionally 1–2h
  if (roll < 0.32) {
    const mins = sampleRangeMinutes(cfg.adaBreakMinMinutes, cfg.adaBreakMaxMinutes, rng) * stayScale;
    return { durationMs: Math.round(mins * MS_PER_MIN), band: 'quick' };
  }
  if (roll < 0.75) {
    const medMin = cfg.adaBreakMaxMinutes;
    const medMax = Math.max(medMin, Math.min(50, longMax));
    const mins = sampleRangeMinutes(medMin, medMax, rng) * stayScale;
    return { durationMs: Math.round(mins * MS_PER_MIN), band: 'medium' };
  }
  const coverMin = Math.min(50, longMax);
  const coverMax = Math.max(coverMin, Math.min(120, longMax));
  const mins = sampleRangeMinutes(coverMin, coverMax, rng) * stayScale;
  return { durationMs: Math.round(mins * MS_PER_MIN), band: 'long' };
}
