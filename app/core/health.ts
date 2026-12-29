import type { GameMode, Vec3Like } from '../adapters/types.js';
import type { LifecycleState } from './lifecycle.js';

export type ErrorSeverity = 'warn' | 'error' | 'critical';

export type ErrorComponent =
  | 'adapter'
  | 'physics'
  | 'pathfinder'
  | 'tick'
  | 'choreography'
  | 'chat'
  | 'lifecycle'
  | 'config'
  | 'security'
  | 'shutdown';

export interface StructuredErrorRecord {
  timestamp: string;
  component: ErrorComponent;
  severity: ErrorSeverity;
  code: string;
  message: string;
  retryable: boolean;
  count: number;
}

export type HealthStatus =
  | 'healthy'
  | 'degraded'
  | 'unhealthy'
  | 'offline'
  | 'connecting'
  | 'blocked_by_moderation';

export interface HealthIssue {
  code: string;
  severity: ErrorSeverity;
  component: ErrorComponent;
  detail: string;
}

export interface HealthReport {
  status: HealthStatus;
  /** Strictly true ONLY when every live health check passes — zero false positives. */
  isActuallyWorking: boolean;
  issues: HealthIssue[];
  metrics: {
    uptimeMs: number;
    physicsTickCount: number;
    physicsTickAgeMs: number | null;
    serverActivityAgeMs: number | null;
    positionAgeMs: number | null;
    recentErrorCount: number;
    consecutiveActionErrors: number;
    whisperFailures: number;
    openCircuits: string[];
  };
  recentErrors: StructuredErrorRecord[];
}

export type CircuitState = 'closed' | 'open' | 'half_open';

/**
 * Lightweight per-operation circuit breaker preventing repeated failing actions
 * (e.g. broken whisper commands, denied `/tick`, failing navigation) from spamming
 * or silently pretending to succeed.
 */
export class OperationCircuitBreaker {
  private failures = 0;
  private openedAt: number | null = null;
  private state: CircuitState = 'closed';

  constructor(
    readonly name: string,
    private readonly failureThreshold = 3,
    private readonly cooldownMs = 60_000,
  ) {}

  getState(now = Date.now()): CircuitState {
    if (this.state === 'open' && this.openedAt !== null && now - this.openedAt >= this.cooldownMs) {
      this.state = 'half_open';
    }
    return this.state;
  }

  allowRequest(now = Date.now()): boolean {
    const st = this.getState(now);
    return st === 'closed' || st === 'half_open';
  }

  recordSuccess(): void {
    this.failures = 0;
    this.openedAt = null;
    this.state = 'closed';
  }

  recordFailure(now = Date.now()): CircuitState {
    this.failures += 1;
    if (this.failures >= this.failureThreshold || this.state === 'half_open') {
      this.state = 'open';
      this.openedAt = now;
    }
    return this.state;
  }

  getFailureCount(): number {
    return this.failures;
  }

  reset(): void {
    this.failures = 0;
    this.openedAt = null;
    this.state = 'closed';
  }
}

export interface HealthMonitorThresholds {
  /** Time after spawn before missing physics ticks become unhealthy. */
  spawnGraceMs?: number;
  /** Max allowed silence from the 20 Hz physics/flight loop before marking unhealthy. */
  physicsStaleMs?: number;
  /** Max allowed silence from server packets before flagging possible half-open socket. */
  serverSilentDegradedMs?: number;
  /** Max allowed silence from server packets before flagging unhealthy. */
  serverSilentUnhealthyMs?: number;
  /** Consecutive non-finite positions before unhealthy. */
  errorWindowMs?: number;
}

/**
 * Evidence-backed runtime health monitor designed to avoid false positives.
 *
 * Unlike naive `isConnected() === true` checks, this monitor refuses to report
 * `healthy` / `isActuallyWorking: true` if:
 * - Coordinates are missing or non-finite (`NaN` / `Infinity`).
 * - The 20 Hz physics/flight loop stopped ticking past the grace period.
 * - The server hasn't delivered any activity packet inside the silence window.
 * - Recent critical/repeated errors occurred in the sliding window.
 * - Any operation circuit breaker (`tick`, `whisper`, `navigation`) tripped open.
 * - `gameMode` is `unknown` while `spectatorOnly` is required.
 */
export class BotHealthMonitor {
  private readonly errors: StructuredErrorRecord[] = [];
  private readonly maxErrors = 50;
  private readonly circuits = new Map<string, OperationCircuitBreaker>();

  private readonly spawnGraceMs: number;
  private readonly physicsStaleMs: number;
  private readonly serverSilentDegradedMs: number;
  private readonly serverSilentUnhealthyMs: number;
  private readonly errorWindowMs: number;

  private onlineSinceMs: number | null = null;
  private lastPhysicsTickMs: number | null = null;
  private lastServerActivityMs: number | null = null;
  private lastPositionChangeMs: number | null = null;
  private lastPosition: Vec3Like | null = null;
  private physicsTickCount = 0;
  private consecutiveActionErrors = 0;
  private whisperFailures = 0;

  constructor(thresholds: HealthMonitorThresholds = {}) {
    this.spawnGraceMs = thresholds.spawnGraceMs ?? 5_000;
    this.physicsStaleMs = thresholds.physicsStaleMs ?? 3_000;
    this.serverSilentDegradedMs = thresholds.serverSilentDegradedMs ?? 45_000;
    this.serverSilentUnhealthyMs = thresholds.serverSilentUnhealthyMs ?? 120_000;
    this.errorWindowMs = thresholds.errorWindowMs ?? 60_000;

    this.circuits.set('whisper', new OperationCircuitBreaker('whisper', 3, 60_000));
    this.circuits.set('tick', new OperationCircuitBreaker('tick', 2, 120_000));
    this.circuits.set('navigation', new OperationCircuitBreaker('navigation', 4, 45_000));
  }

  getCircuit(name: string): OperationCircuitBreaker {
    let cb = this.circuits.get(name);
    if (!cb) {
      cb = new OperationCircuitBreaker(name, 3, 60_000);
      this.circuits.set(name, cb);
    }
    return cb;
  }

  recordSpawn(pos: Vec3Like | null, now = Date.now()): void {
    this.onlineSinceMs = now;
    this.lastServerActivityMs = now;
    this.lastPhysicsTickMs = now;
    this.physicsTickCount = 0;
    this.consecutiveActionErrors = 0;
    this.lastPosition = pos && Number.isFinite(pos.x) ? { ...pos } : null;
    this.lastPositionChangeMs = this.lastPosition ? now : null;
  }

  recordDisconnect(): void {
    this.onlineSinceMs = null;
    this.lastPhysicsTickMs = null;
    this.lastServerActivityMs = null;
    this.lastPositionChangeMs = null;
    this.lastPosition = null;
  }

  recordPhysicsTick(pos: Vec3Like | null, now = Date.now()): void {
    this.lastPhysicsTickMs = now;
    this.physicsTickCount += 1;
    if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) {
      this.recordError('physics', 'NON_FINITE_POSITION', 'Entity position became NaN/Infinity', 'critical', false, now);
      return;
    }
    if (
      !this.lastPosition ||
      Math.hypot(pos.x - this.lastPosition.x, pos.y - this.lastPosition.y, pos.z - this.lastPosition.z) > 0.01
    ) {
      this.lastPosition = { ...pos };
      this.lastPositionChangeMs = now;
    }
  }

  recordServerActivity(now = Date.now()): void {
    this.lastServerActivityMs = now;
  }

  recordActionSuccess(): void {
    this.consecutiveActionErrors = 0;
    this.getCircuit('navigation').recordSuccess();
  }

  recordActionFailure(error: unknown, now = Date.now()): void {
    this.consecutiveActionErrors += 1;
    const msg = error instanceof Error ? error.message : String(error);
    this.recordError('choreography', 'ACTION_FAILED', msg, 'error', true, now);
    if (this.consecutiveActionErrors >= 3) {
      this.getCircuit('navigation').recordFailure(now);
    }
  }

  recordWhisperResult(ok: boolean, detail?: string, now = Date.now()): void {
    if (ok) {
      this.getCircuit('whisper').recordSuccess();
    } else {
      this.whisperFailures += 1;
      this.getCircuit('whisper').recordFailure(now);
      this.recordError('chat', 'WHISPER_FAILED', detail ?? 'Private message send failed', 'warn', true, now);
    }
  }

  recordTickResult(ok: boolean, detail?: string, now = Date.now()): void {
    if (ok) {
      this.getCircuit('tick').recordSuccess();
    } else {
      this.getCircuit('tick').recordFailure(now);
      this.recordError('tick', 'TICK_COMMAND_FAILED', detail ?? '/tick command failed', 'warn', false, now);
    }
  }

  recordError(
    component: ErrorComponent,
    code: string,
    message: string,
    severity: ErrorSeverity = 'error',
    retryable = true,
    now = Date.now(),
  ): StructuredErrorRecord {
    const cleanMsg = message.replace(/[\r\n]+/g, ' ').slice(0, 300);
    const tail = this.errors[this.errors.length - 1];
    if (tail && tail.component === component && tail.code === code && tail.message === cleanMsg) {
      tail.count += 1;
      tail.timestamp = new Date(now).toISOString();
      return tail;
    }
    const rec: StructuredErrorRecord = {
      timestamp: new Date(now).toISOString(),
      component,
      severity,
      code,
      message: cleanMsg,
      retryable,
      count: 1,
    };
    this.errors.push(rec);
    if (this.errors.length > this.maxErrors) {
      this.errors.shift();
    }
    return rec;
  }

  evaluate(input: {
    connected: boolean;
    lifecycleState: LifecycleState;
    gameMode: GameMode;
    position: Vec3Like | null;
    blockedByModeration?: boolean;
    tickPermissionDenied?: boolean;
    spectatorOnly?: boolean;
    now?: number;
  }): HealthReport {
    const now = input.now ?? Date.now();
    const issues: HealthIssue[] = [];
    const openCircuits: string[] = [];

    for (const [name, cb] of this.circuits) {
      if (cb.getState(now) === 'open') {
        openCircuits.push(name);
      }
    }

    const recentErrors = this.errors.filter(
      (e) => now - Date.parse(e.timestamp) <= this.errorWindowMs,
    );
    const recentErrorCount = recentErrors.reduce((sum, e) => sum + e.count, 0);

    const uptimeMs = this.onlineSinceMs !== null ? Math.max(0, now - this.onlineSinceMs) : 0;
    const physicsTickAgeMs = this.lastPhysicsTickMs !== null ? Math.max(0, now - this.lastPhysicsTickMs) : null;
    const serverActivityAgeMs =
      this.lastServerActivityMs !== null ? Math.max(0, now - this.lastServerActivityMs) : null;
    const positionAgeMs =
      this.lastPositionChangeMs !== null ? Math.max(0, now - this.lastPositionChangeMs) : null;

    const baseMetrics = {
      uptimeMs,
      physicsTickCount: this.physicsTickCount,
      physicsTickAgeMs,
      serverActivityAgeMs,
      positionAgeMs,
      recentErrorCount,
      consecutiveActionErrors: this.consecutiveActionErrors,
      whisperFailures: this.whisperFailures,
      openCircuits,
    };

    if (input.blockedByModeration) {
      issues.push({
        code: 'BLOCKED_BY_MODERATION',
        severity: 'critical',
        component: 'lifecycle',
        detail: 'Bot was disconnected by moderation/access enforcement and will not rejoin.',
      });
      return {
        status: 'blocked_by_moderation',
        isActuallyWorking: false,
        issues,
        metrics: baseMetrics,
        recentErrors: recentErrors.slice(-10),
      };
    }

    if (input.lifecycleState === 'connecting' || input.lifecycleState === 'reconnecting') {
      issues.push({
        code: 'NOT_ONLINE_YET',
        severity: 'warn',
        component: 'lifecycle',
        detail: `Lifecycle state is ${input.lifecycleState}.`,
      });
      return {
        status: 'connecting',
        isActuallyWorking: false,
        issues,
        metrics: baseMetrics,
        recentErrors: recentErrors.slice(-10),
      };
    }

    if (!input.connected || input.lifecycleState !== 'online') {
      issues.push({
        code: 'DISCONNECTED',
        severity: 'error',
        component: 'adapter',
        detail: `Bot is not connected (state=${input.lifecycleState}).`,
      });
      return {
        status: 'offline',
        isActuallyWorking: false,
        issues,
        metrics: baseMetrics,
        recentErrors: recentErrors.slice(-10),
      };
    }

    // Online checks — never assume connected === healthy
    if (
      !input.position ||
      !Number.isFinite(input.position.x) ||
      !Number.isFinite(input.position.y) ||
      !Number.isFinite(input.position.z)
    ) {
      issues.push({
        code: 'INVALID_POSITION',
        severity: 'critical',
        component: 'physics',
        detail: 'Bot reports online, but entity position is null or non-finite.',
      });
    }

    if (input.spectatorOnly && input.gameMode !== 'spectator') {
      issues.push({
        code: input.gameMode === 'unknown' ? 'UNKNOWN_GAMEMODE' : 'GAMEMODE_MISMATCH',
        severity: input.gameMode === 'unknown' ? 'warn' : 'error',
        component: 'adapter',
        detail: `spectatorOnly=true, but active gameMode is "${input.gameMode}".`,
      });
    }

    if (uptimeMs > this.spawnGraceMs) {
      if (this.physicsTickCount === 0 || (physicsTickAgeMs !== null && physicsTickAgeMs > this.physicsStaleMs)) {
        issues.push({
          code: 'PHYSICS_LOOP_STALE',
          severity: 'critical',
          component: 'physics',
          detail:
            this.physicsTickCount === 0
              ? 'Zero physics ticks recorded since spawn.'
              : `No physics tick for ${Math.round((physicsTickAgeMs ?? 0) / 1000)}s.`,
        });
      }
    }

    if (serverActivityAgeMs !== null && serverActivityAgeMs > this.serverSilentUnhealthyMs) {
      issues.push({
        code: 'SERVER_SILENT_TIMEOUT',
        severity: 'critical',
        component: 'adapter',
        detail: `No server packets/activity observed for ${Math.round(serverActivityAgeMs / 1000)}s (possible half-open socket).`,
      });
    } else if (serverActivityAgeMs !== null && serverActivityAgeMs > this.serverSilentDegradedMs) {
      issues.push({
        code: 'SERVER_ACTIVITY_STALE',
        severity: 'warn',
        component: 'adapter',
        detail: `No server activity observed for ${Math.round(serverActivityAgeMs / 1000)}s.`,
      });
    }

    if (input.tickPermissionDenied) {
      issues.push({
        code: 'TICK_PERMISSION_DENIED',
        severity: 'warn',
        component: 'tick',
        detail: 'Server denied /tick command (needs OP level 3).',
      });
    }

    if (this.consecutiveActionErrors >= 3) {
      issues.push({
        code: 'REPEATED_ACTION_FAILURES',
        severity: 'error',
        component: 'choreography',
        detail: `${this.consecutiveActionErrors} consecutive choreography/navigation failures.`,
      });
    }

    if (openCircuits.length > 0) {
      issues.push({
        code: 'CIRCUIT_OPEN',
        severity: 'error',
        component: 'lifecycle',
        detail: `Circuit breaker(s) open: ${openCircuits.join(', ')}.`,
      });
    }

    const recentCritical = recentErrors.some((e) => e.severity === 'critical');
    if (recentCritical) {
      issues.push({
        code: 'RECENT_CRITICAL_ERROR',
        severity: 'critical',
        component: 'adapter',
        detail: 'A critical error occurred within the last 60 seconds.',
      });
    } else if (recentErrorCount >= 5) {
      issues.push({
        code: 'HIGH_ERROR_RATE',
        severity: 'error',
        component: 'adapter',
        detail: `${recentErrorCount} errors recorded within the last 60 seconds.`,
      });
    }

    let status: HealthStatus = 'healthy';
    if (issues.some((i) => i.severity === 'critical' || i.severity === 'error')) {
      status = issues.some((i) => i.severity === 'critical') ? 'unhealthy' : 'degraded';
    } else if (issues.length > 0) {
      status = 'degraded';
    }

    return {
      status,
      isActuallyWorking: status === 'healthy',
      issues,
      metrics: baseMetrics,
      recentErrors: recentErrors.slice(-10),
    };
  }
}
