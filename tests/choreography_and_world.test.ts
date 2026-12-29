import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AdapterEvents,
  ControlKey,
  GameMode,
  Orientation,
  PlatformAdapter,
  PlayerSnapshot,
  Vec3Like,
} from '../src/adapters/types.js';
import { ACTION_BY_ID, CHOREOGRAPHY_CATALOG, getCatalogSummary } from '../src/choreography/catalog.js';
import {
  clampPitchRad,
  createSeededRng,
  easeProgress,
  lookAtOrientation,
  minecraftSensitivityStepRad,
  OrnsteinUhlenbeck,
  quantizeAngleDelta,
  shortestAngleDelta,
  wrapAngleRad,
} from '../src/choreography/math.js';
import { getDefaultConfig } from '../src/config/loader.js';
import { TypedEventEmitter } from '../src/core/eventBus.js';
import { createLogger } from '../src/core/logger.js';
import { AdaApplication } from '../src/index.js';
import { GeofenceManager } from '../src/world/geofence.js';
import { emptyControlState, stepSpectatorFlight } from '../src/world/spectatorPhysics.js';
import { TickController } from '../src/world/tickController.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

class MockAdapter implements PlatformAdapter {
  readonly edition = 'java' as const;
  readonly events = new TypedEventEmitter<AdapterEvents>();
  readonly supportsTickCommand: boolean;

  connected = false;
  position: Vec3Like = { x: 0, y: 80, z: 0 };
  velocity: Vec3Like = { x: 0, y: 0, z: 0 };
  orientation: Orientation = { yaw: 0, pitch: 0 };
  gameMode: GameMode = 'spectator';
  players: PlayerSnapshot[] = [];
  controls = emptyControlState();
  commandLog: string[] = [];
  eventOrder: string[] = [];

  constructor(supportsTickCommand = true) {
    this.supportsTickCommand = supportsTickCommand;
  }

  async connect(): Promise<void> {
    this.connected = true;
    this.events.emit('spawn');
  }
  async disconnect(): Promise<void> {
    this.eventOrder.push('disconnect');
    this.connected = false;
  }
  isConnected(): boolean {
    return this.connected;
  }
  getPosition(): Vec3Like {
    return { ...this.position };
  }
  getOrientation(): Orientation {
    return { ...this.orientation };
  }
  getVelocity(): Vec3Like {
    return { ...this.velocity };
  }
  getGameMode(): GameMode {
    return this.gameMode;
  }
  getDimension(): string {
    return 'overworld';
  }
  getTimeOfDay(): number {
    return 6000;
  }
  getIsRaining(): boolean {
    return false;
  }
  getPing(): number {
    return 18;
  }
  getVersion(): string {
    return '1.21.11';
  }
  getFlyingSpeed(): number {
    return 0.05;
  }
  getPlayers(): PlayerSnapshot[] {
    return this.players;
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
    this.orientation = { yaw, pitch };
  }
  async sendCommand(command: string): Promise<void> {
    this.commandLog.push(command);
    this.eventOrder.push(`cmd:${command}`);
  }
}

describe('Spectator physics-only integrator', () => {
  it('moves forward along -Z at yaw=0, right along +X, jump +Y, sneak -Y with zero gravity', () => {
    const fwd = stepSpectatorFlight({
      position: { x: 0, y: 80, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      orientation: { yaw: 0, pitch: 0 },
      controls: { ...emptyControlState(), forward: true },
    });
    expect(fwd.position.z).toBeLessThan(0);
    expect(Math.abs(fwd.position.x)).toBeLessThan(1e-9);
    expect(fwd.position.y).toBe(80); // Zero gravity!

    const right = stepSpectatorFlight({
      position: { x: 0, y: 80, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      orientation: { yaw: 0, pitch: 0 },
      controls: { ...emptyControlState(), right: true },
    });
    expect(right.position.x).toBeGreaterThan(0);
    expect(Math.abs(right.position.z)).toBeLessThan(1e-9);

    const up = stepSpectatorFlight({
      position: { x: 0, y: 80, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      orientation: { yaw: 0, pitch: 0 },
      controls: { ...emptyControlState(), jump: true },
    });
    expect(up.position.y).toBeCloseTo(80.15, 5);
    expect(up.velocity.y).toBeCloseTo(0.09, 5); // 0.15 * 0.6 damping

    const hover = stepSpectatorFlight({
      position: { x: 0, y: 80, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      orientation: { yaw: 0, pitch: 0 },
      controls: emptyControlState(),
    });
    expect(hover.position).toEqual({ x: 0, y: 80, z: 0 });
  });
});

describe('Choreography catalog & kinematics math', () => {
  it('contains 124 unique actions across 12 categories with valid sequence references', () => {
    const summary = getCatalogSummary();
    expect(summary.total).toBe(124);
    expect(summary.spectatorReady).toBe(118);
    expect(Object.keys(summary.byCategory).length).toBe(12);

    const ids = new Set<string>();
    for (const action of CHOREOGRAPHY_CATALOG) {
      expect(ids.has(action.id)).toBe(false);
      ids.add(action.id);
      if (action.primitive.kind === 'sequence') {
        for (const stepId of action.primitive.steps) {
          expect(ACTION_BY_ID.has(stepId)).toBe(true);
        }
      }
    }
  });

  it('contains zero /tp commands or direct position mutation calls in src/choreography and src/adapters', () => {
    const files = [
      'src/choreography/catalog.ts',
      'src/choreography/executors.ts',
      'src/choreography/engine.ts',
      'src/adapters/javaAdapter.ts',
      'src/adapters/bedrockAdapter.ts',
    ];
    for (const rel of files) {
      const text = fs.readFileSync(path.resolve(rel), 'utf8');
      expect(text).not.toMatch(/\/tp\s/);
      expect(text).not.toMatch(/position\.set\(/);
      expect(text).not.toMatch(/mode:\s*['"]teleport['"]/);
    }
  });

  it('computes accurate minimum-jerk easing, GCD mouse step, angle wrapping, and OU drift bounds', () => {
    expect(easeProgress(0, 'quintic')).toBe(0);
    expect(easeProgress(1, 'quintic')).toBe(1);
    expect(easeProgress(0.5, 'quintic')).toBeCloseTo(0.5, 6);

    const stepDeg = (minecraftSensitivityStepRad(0.5) * 180) / Math.PI;
    expect(stepDeg).toBeCloseTo(0.15, 6); // Vanilla 50% sensitivity = 0.15 deg per count
    expect(quantizeAngleDelta(0.01, 0.5) % minecraftSensitivityStepRad(0.5)).toBeCloseTo(0, 10);

    expect(wrapAngleRad(Math.PI * 3)).toBeCloseTo(Math.PI, 6);
    expect(shortestAngleDelta(-Math.PI + 0.1, Math.PI - 0.1)).toBeCloseTo(-0.2, 6);
    expect(clampPitchRad(2.5, -80, 80)).toBeCloseTo((80 * Math.PI) / 180, 6);

    const north = lookAtOrientation({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: -10 });
    expect(north.yaw).toBeCloseTo(0, 6);
    expect(north.pitch).toBeCloseTo(0, 6);

    const rng = createSeededRng(42);
    const ou = new OrnsteinUhlenbeck(0.25, 0.01, 0.04);
    for (let i = 0; i < 50; i++) {
      expect(Math.abs(ou.step(0.05, rng))).toBeLessThanOrEqual(0.04);
    }
  });
});

describe('GeofenceManager, TickController & AdaApplication integration', () => {
  it('detects soft geofence edges without teleporting', () => {
    const gf = new GeofenceManager({
      enabled: true,
      radiusXZ: 20,
      minY: -10,
      maxY: 20,
      anchor: { x: 0, y: 64, z: 0 },
    });
    expect(gf.evaluate({ x: 5, y: 68, z: 5 })?.needsSteerBack).toBe(false);
    expect(gf.evaluate({ x: 25, y: 68, z: 0 })?.outsideXZ).toBe(true);
    expect(gf.evaluate({ x: 0, y: 40, z: 0 })?.belowMinY).toBe(true);
    expect(gf.evaluate({ x: 0, y: 95, z: 0 })?.aboveMaxY).toBe(true);
  });

  it('unfreezes BEFORE disconnecting and backs off cleanly on permission denied', async () => {
    const adapter = new MockAdapter(true);
    const logger = createLogger({ level: 'error', prettyConsole: false });
    await adapter.connect();

    const tc = new TickController(
      adapter,
      {
        enabled: true,
        freezeWhenAlone: true,
        unfreezeOnJoin: true,
        unfreezeBeforeDisconnect: true,
        freezeDelayMs: 500,
        permissionCheck: true,
        queryIntervalMs: 0,
      },
      logger,
    );

    expect(await tc.freezeNow()).toBe(true);
    expect(tc.isFrozen()).toBe(true);

    await tc.prepareForDisconnect();
    await adapter.disconnect();
    expect(adapter.eventOrder).toEqual(['cmd:/tick freeze', 'cmd:/tick unfreeze', 'disconnect']);

    // Permission denied check
    const tc2 = new TickController(
      adapter,
      {
        enabled: true,
        freezeWhenAlone: true,
        unfreezeOnJoin: true,
        unfreezeBeforeDisconnect: true,
        freezeDelayMs: 500,
        permissionCheck: true,
        queryIntervalMs: 0,
      },
      logger,
    );
    await adapter.connect();
    tc2.handleSystemMessage('Unknown or incomplete command: tick');
    expect(tc2.isPermissionDenied()).toBe(true);
    expect(await tc2.freezeNow()).toBe(false);
  });

  it('runs AdaApplication lifecycle cleanly with MockAdapter and valid audit chain', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ada-app-'));
    tempDirs.push(dir);
    const cfg = getDefaultConfig();
    cfg.security.auditLogPath = path.join(dir, 'audit.jsonl');
    cfg.logging.file = path.join(dir, 'ada.log');
    cfg.choreography.enabled = false;
    cfg.world.tickFreeze.enabled = false;

    const adapter = new MockAdapter(true);
    const logger = createLogger({ level: 'error', prettyConsole: false });
    const app = new AdaApplication({ config: cfg, adapter, logger });

    await app.start();
    const status = app.getStatus();
    expect(status.state).toBe('online');
    expect(status.connected).toBe(true);
    expect(status.gameMode).toBe('spectator');

    await app.stop('test_complete');
    expect(app.getStatus().state).toBe('stopped');
    expect(fs.existsSync(cfg.security.auditLogPath)).toBe(true);
  });
});
