import { classifyDisconnectReason, type DisconnectCategory } from './errors.js';

export type LifecycleState =
  | 'idle'
  | 'connecting'
  | 'online'
  | 'reconnecting'
  | 'paused'
  | 'stopping'
  | 'stopped';

export interface LifecyclePolicy {
  autoReconnect: boolean;
  reconnectBaseMs: number;
  reconnectMinMs: number;
  reconnectMaxMs: number;
  reconnectJitterRatio: number;
  stableResetMs: number;
  maxConsecutiveFailures: number;
}

export interface ReconnectDecision {
  shouldReconnect: boolean;
  delayMs: number;
  category: DisconnectCategory;
  reason: string;
}

/**
 * Epoch-gated lifecycle state machine that eliminates duplicate reconnect timers,
 * race conditions between `error`/`end`/`kicked`, and premature failure-counter resets.
 */
export class LifecycleStateMachine {
  private state: LifecycleState = 'idle';
  private epoch = 0;
  private consecutiveFailures = 0;
  private connectedAt: number | null = null;
  private lastDisconnectAt: number | null = null;
  private lastReason: string | null = null;
  private reconnectScheduledForEpoch: number | null = null;

  constructor(private readonly policy: LifecyclePolicy) {}

  getState(): LifecycleState {
    return this.state;
  }

  getEpoch(): number {
    return this.epoch;
  }

  getConsecutiveFailures(): number {
    return this.consecutiveFailures;
  }

  getConnectedAt(): number | null {
    return this.connectedAt;
  }

  getLastDisconnectAt(): number | null {
    return this.lastDisconnectAt;
  }

  getLastReason(): string | null {
    return this.lastReason;
  }

  /** Advance epoch and transition into `connecting`, invalidating any stale async loops. */
  beginConnect(): number {
    this.epoch += 1;
    this.state = 'connecting';
    this.reconnectScheduledForEpoch = null;
    return this.epoch;
  }

  markOnline(now = Date.now()): void {
    this.state = 'online';
    this.connectedAt = now;
    this.lastReason = null;
  }

  markStable(): void {
    this.consecutiveFailures = 0;
  }

  markPaused(reason = 'scheduled_pause'): void {
    this.epoch += 1;
    this.state = 'paused';
    this.connectedAt = null;
    this.lastDisconnectAt = Date.now();
    this.lastReason = reason;
    this.reconnectScheduledForEpoch = null;
  }

  markStopping(): void {
    this.epoch += 1;
    this.state = 'stopping';
    this.connectedAt = null;
    this.reconnectScheduledForEpoch = null;
  }

  markStopped(): void {
    this.state = 'stopped';
    this.connectedAt = null;
    this.lastDisconnectAt = Date.now();
  }

  isEpochActive(capturedEpoch: number): boolean {
    return this.epoch === capturedEpoch && this.state === 'online';
  }

  /**
   * Compute an idempotent reconnect decision for a disconnect/error/kick event.
   * Only the first event for a given connection epoch increments failures and schedules reconnect.
   */
  handleDisconnect(reason: string, random = Math.random): ReconnectDecision {
    const category = classifyDisconnectReason(reason);
    if (this.state === 'stopping' || this.state === 'stopped' || this.state === 'paused') {
      return { shouldReconnect: false, delayMs: 0, category, reason: this.state };
    }

    if (this.reconnectScheduledForEpoch === this.epoch) {
      return { shouldReconnect: false, delayMs: 0, category, reason: 'already_scheduled' };
    }

    this.reconnectScheduledForEpoch = this.epoch;
    this.connectedAt = null;
    this.lastDisconnectAt = Date.now();
    this.lastReason = reason;
    this.consecutiveFailures += 1;

    if (!this.policy.autoReconnect) {
      this.state = 'stopped';
      return { shouldReconnect: false, delayMs: 0, category, reason: 'auto_reconnect_disabled' };
    }

    if (
      category === 'banned' ||
      category === 'whitelist' ||
      category === 'moderation' ||
      category === 'version_mismatch' ||
      category === 'auth_failed'
    ) {
      this.state = 'stopped';
      return { shouldReconnect: false, delayMs: 0, category, reason: `terminal_${category}` };
    }

    if (
      this.policy.maxConsecutiveFailures > 0 &&
      this.consecutiveFailures > this.policy.maxConsecutiveFailures
    ) {
      this.state = 'stopped';
      return { shouldReconnect: false, delayMs: 0, category, reason: 'max_failures_reached' };
    }

    const delayMs = this.computeBackoffDelay(category, random);
    this.state = 'reconnecting';
    return { shouldReconnect: true, delayMs, category, reason };
  }

  computeBackoffDelay(category: DisconnectCategory, random = Math.random): number {
    const exponent = Math.min(this.consecutiveFailures, 6);
    const exp = this.policy.reconnectBaseMs * Math.pow(2, exponent - 1);
    const categoryFloor =
      category === 'duplicate_login'
        ? 60_000
        : category === 'idle_timeout'
          ? 90_000
          : this.policy.reconnectMinMs;
    const bounded = Math.max(categoryFloor, Math.min(exp, this.policy.reconnectMaxMs));
    const jitterFactor = 1 + (random() * 2 - 1) * this.policy.reconnectJitterRatio;
    return Math.max(this.policy.reconnectMinMs, Math.round(bounded * jitterFactor));
  }
}
