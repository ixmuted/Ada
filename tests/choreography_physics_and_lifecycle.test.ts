import { describe, expect, it } from 'vitest';
import { CHOREOGRAPHY_CATALOG, getCatalogSummary } from '../app/choreography/catalog.js';
import {
  clampPitchRad,
  createSeededRng,
  easeProgress,
  OrnsteinUhlenbeck,
  quantizeAngleDelta,
  shortestAngleDelta,
  wrapAngleRad,
} from '../app/choreography/math.js';
import { LifecycleStateMachine } from '../app/core/lifecycle.js';
import { SessionScheduler } from '../app/core/scheduler.js';
import { GeofenceManager } from '../app/world/geofence.js';
import {
  clampSpectatorSpeedMultiplier,
  emptyControlState,
  getSpectatorCapabilities,
  stepSpectatorFlight,
} from '../app/world/spectatorPhysics.js';

describe('Choreography catalog & math primitives', () => {
  it('validates all 124 unique actions across 12 categories with exact spectator/surface counts', () => {
    const summary = getCatalogSummary();
    expect(summary.total).toBe(124);
    expect(summary.spectatorReady).toBe(118);
    expect(Object.keys(summary.byCategory)).toHaveLength(12);
    const ids = new Set(CHOREOGRAPHY_CATALOG.map((a) => a.id));
    expect(ids.size).toBe(CHOREOGRAPHY_CATALOG.length);
    for (const action of CHOREOGRAPHY_CATALOG) {
      expect(action.label.length).toBeGreaterThan(2);
      expect(action.description.length).toBeGreaterThan(5);
      expect(['spectator', 'surface', 'any']).toContain(action.mode);
    }
  });

  it('satisfies quintic minimum-jerk bounds, GCD look quantization, angle wrap, OU sway & deterministic PRNG', () => {
    expect(easeProgress(0, 'quintic')).toBe(0);
    expect(easeProgress(0.5, 'quintic')).toBeCloseTo(0.5, 5);
    expect(easeProgress(1, 'quintic')).toBe(1);
    expect(easeProgress(-2, 'quintic')).toBe(0);
    expect(easeProgress(3, 'quintic')).toBe(1);

    expect(clampPitchRad(10, -80, 80)).toBeLessThanOrEqual((80 * Math.PI) / 180 + 1e-9);
    expect(clampPitchRad(-10, -80, 80)).toBeGreaterThanOrEqual((-80 * Math.PI) / 180 - 1e-9);
    expect(wrapAngleRad(Math.PI * 3)).toBeCloseTo(Math.PI, 6);
    expect(Math.abs(shortestAngleDelta(0.1, Math.PI * 2 - 0.1))).toBeCloseTo(0.2, 6);
    expect(Number.isFinite(quantizeAngleDelta(0.37, 0.5))).toBe(true);

    const a = createSeededRng(424242);
    const b = createSeededRng(424242);
    for (let i = 0; i < 20; i++) {
      expect(a()).toBe(b());
    }

    const ou = new OrnsteinUhlenbeck(0.25, 0.004, 0.04);
    for (let i = 0; i < 30; i++) {
      expect(Math.abs(ou.step(0.05, a))).toBeLessThanOrEqual(0.04);
    }
    ou.reset();
  });
});

describe('LifecycleStateMachine epoch gating, terminal kicks & backoff', () => {
  it('deduplicates error+end in the same epoch, enforces category floors, stops on max failures/bans, and resets after stable', () => {
    const sm = new LifecycleStateMachine({
      autoReconnect: true,
      reconnectBaseMs: 1000,
      reconnectMinMs: 500,
      reconnectMaxMs: 10_000,
      reconnectJitterRatio: 0,
      stableResetMs: 5000,
      maxConsecutiveFailures: 3,
    });

    sm.beginConnect();
    sm.markOnline();
    const first = sm.handleDisconnect('ECONNRESET', () => 0.5);
    const dup = sm.handleDisconnect('Server closed', () => 0.5);
    expect(first.shouldReconnect).toBe(true);
    expect(first.delayMs).toBe(1000);
    expect(dup.shouldReconnect).toBe(false);
    expect(dup.reason).toBe('already_scheduled');

    // Second epoch backs off exponentially
    sm.beginConnect();
    const second = sm.handleDisconnect('ETIMEDOUT', () => 0.5);
    expect(second.shouldReconnect).toBe(true);
    expect(second.delayMs).toBe(2000);

    // Idle timeout enforces 90s category floor
    sm.beginConnect();
    const idle = sm.handleDisconnect('Kicked for inactivity', () => 0.5);
    expect(idle.delayMs).toBe(90_000);

    // Exceeding maxConsecutiveFailures stops auto-rejoin
    sm.beginConnect();
    const maxHit = sm.handleDisconnect('ECONNRESET', () => 0.5);
    expect(maxHit.shouldReconnect).toBe(false);
    expect(maxHit.reason).toBe('max_failures_reached');

    // markStable resets failure counter
    sm.beginConnect();
    sm.markOnline();
    sm.markStable();
    expect(sm.getConsecutiveFailures()).toBe(0);

    // Terminal ban stops immediately
    const ban = sm.handleDisconnect('You are permanently banned', () => 0.5);
    expect(ban.shouldReconnect).toBe(false);
    expect(ban.reason).toBe('terminal_banned');
  });
});

describe('SessionScheduler UTC windows & rest breaks', () => {
  it('handles normal and midnight-wrapping UTC windows and periodic rest breaks', () => {
    const dayWindow = new SessionScheduler({
      enabled: true,
      activeStartUtc: '08:00',
      activeEndUtc: '20:00',
      sessionMaxMinutes: 60,
      restBreakMinutes: 10,
    });
    expect(dayWindow.shouldBeOnline(new Date('2026-12-29T12:00:00Z')).allowed).toBe(true);
    expect(dayWindow.shouldBeOnline(new Date('2026-12-29T03:00:00Z')).allowed).toBe(false);

    const nightWindow = new SessionScheduler({
      enabled: true,
      activeStartUtc: '22:00',
      activeEndUtc: '06:00',
      sessionMaxMinutes: 60,
      restBreakMinutes: 10,
    });
    expect(nightWindow.shouldBeOnline(new Date('2026-12-29T23:30:00Z')).allowed).toBe(true);
    expect(nightWindow.shouldBeOnline(new Date('2026-12-29T04:00:00Z')).allowed).toBe(true);
    expect(nightWindow.shouldBeOnline(new Date('2026-12-29T14:00:00Z')).allowed).toBe(false);

    const t0 = Date.UTC(2026, 11, 29, 12, 0, 0);
    expect(dayWindow.shouldTakeRestBreak(t0, t0 + 30 * 60_000).takeBreak).toBe(false);
    expect(dayWindow.shouldTakeRestBreak(t0, t0 + 65 * 60_000).takeBreak).toBe(true);
  });
});

describe('GeofenceManager & SpectatorPhysics edge cases', () => {
  it('evaluates 3D geofence bounds, tracks waypoints, and enforces flight clamp limits', () => {
    const gf = new GeofenceManager(
      { enabled: true, radiusXZ: 32, minY: -10, maxY: 20, anchor: { x: 0, y: 80, z: 0 } },
      [
        { name: 'plaza', x: 10, y: 82, z: -5 },
        { name: 'tower', x: 25, y: 90, z: 20 },
      ],
    );
    expect(gf.evaluate({ x: 5, y: 80, z: 5 })?.needsSteerBack).toBe(false);
    expect(gf.evaluate({ x: 100, y: 80, z: 0 })?.outsideXZ).toBe(true);
    expect(gf.evaluate({ x: 0, y: 120, z: 0 })?.aboveMaxY).toBe(true);
    expect(gf.evaluate({ x: 0, y: 50, z: 0 })?.belowMinY).toBe(true);
    expect(gf.getNextWaypoint()?.name).toBe('plaza');
    expect(gf.getNextWaypoint()?.name).toBe('tower');
    expect(gf.getNearestWaypoint({ x: 9, y: 82, z: -4 })?.name).toBe('plaza');

    expect(clampSpectatorSpeedMultiplier(100)).toBe(2.0);
    expect(clampSpectatorSpeedMultiplier(0.01)).toBe(0.25);

    const ascended = stepSpectatorFlight({
      position: { x: 0, y: 80, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      orientation: { yaw: 0, pitch: 0 },
      controls: { ...emptyControlState(), jump: true },
      speedMultiplier: 1.0,
    });
    expect(ascended.position.y).toBeGreaterThan(80);
    expect(ascended.position.x).toBeCloseTo(0, 6);

    const capMatrix = [
      getSpectatorCapabilities('java', 'spectator'),
      getSpectatorCapabilities('java', 'creative'),
      getSpectatorCapabilities('bedrock', 'survival'),
      getSpectatorCapabilities('bedrock', 'adventure'),
    ];
    expect(capMatrix[0].canNoClip).toBe(true);
    expect(capMatrix[1].canFly).toBe(true);
    expect(capMatrix[1].canNoClip).toBe(false);
    expect(capMatrix[2].canFly).toBe(false);
    expect(capMatrix[3].supportsTickCommand).toBe(false);
  });
});
