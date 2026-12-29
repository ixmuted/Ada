export interface ScheduleConfig {
  enabled: boolean;
  activeStartUtc: string; // HH:MM
  activeEndUtc: string;   // HH:MM
  sessionMaxMinutes: number;
  restBreakMinutes: number;
}

function parseMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map((n) => Number.parseInt(n, 10));
  if (Number.isNaN(h) || Number.isNaN(m) || h < 0 || h > 23 || m < 0 || m > 59) {
    throw new Error(`Invalid HH:MM time string: ${hhmm}`);
  }
  return h * 60 + m;
}

/**
 * Check whether a given UTC Date falls inside `[activeStartUtc, activeEndUtc)`.
 * Properly handles overnight windows (e.g. `22:00` to `06:00`).
 */
export function isWithinActiveWindow(config: ScheduleConfig, now = new Date()): boolean {
  if (!config.enabled) return true;
  const current = now.getUTCHours() * 60 + now.getUTCMinutes();
  const start = parseMinutes(config.activeStartUtc);
  const end = parseMinutes(config.activeEndUtc);
  if (start === end) return true;
  if (start < end) {
    return current >= start && current < end;
  }
  // Overnight wrap-around window
  return current >= start || current < end;
}

/**
 * Computes milliseconds until the next active window opens (0 if already active).
 */
export function msUntilActiveWindow(config: ScheduleConfig, now = new Date()): number {
  if (!config.enabled || isWithinActiveWindow(config, now)) return 0;
  const start = parseMinutes(config.activeStartUtc);
  const currentMsInDay =
    ((now.getUTCHours() * 60 + now.getUTCMinutes()) * 60 + now.getUTCSeconds()) * 1000 +
    now.getUTCMilliseconds();
  const startMsInDay = start * 60 * 1000;
  let diff = startMsInDay - currentMsInDay;
  if (diff <= 0) diff += 24 * 60 * 60 * 1000;
  return diff;
}

/**
 * Evaluates whether an online session should take a scheduled rest break or sign out.
 */
export class SessionScheduler {
  constructor(private readonly config: ScheduleConfig) {}

  shouldBeOnline(now = new Date()): { allowed: boolean; reason: string; retryInMs: number } {
    if (!this.config.enabled) {
      return { allowed: true, reason: 'schedule_disabled', retryInMs: 0 };
    }
    if (!isWithinActiveWindow(this.config, now)) {
      return {
        allowed: false,
        reason: `outside_active_window_${this.config.activeStartUtc}_${this.config.activeEndUtc}_utc`,
        retryInMs: Math.max(30_000, msUntilActiveWindow(this.config, now)),
      };
    }
    return { allowed: true, reason: 'inside_active_window', retryInMs: 0 };
  }

  shouldTakeRestBreak(connectedAtMs: number | null, nowMs = Date.now()): { takeBreak: boolean; breakMs: number } {
    if (!this.config.enabled || this.config.sessionMaxMinutes <= 0 || connectedAtMs === null) {
      return { takeBreak: false, breakMs: 0 };
    }
    const elapsedMs = nowMs - connectedAtMs;
    if (elapsedMs >= this.config.sessionMaxMinutes * 60_000) {
      return { takeBreak: true, breakMs: this.config.restBreakMinutes * 60_000 };
    }
    return { takeBreak: false, breakMs: 0 };
  }
}
