import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AdapterEvents,
  ControlKey,
  GameMode,
  Orientation,
  PlatformAdapter,
  PlayerSnapshot,
  Vec3Like,
  WhisperCommand,
} from '../app/adapters/types.js';
import { BEDROCK_AUTH_PLATFORM_MAP } from '../app/adapters/bedrockAdapter.js';
import { createSeededRng } from '../app/choreography/math.js';
import { installShutdownHandlers } from '../app/cli.js';
import { getDefaultConfig, loadConfig } from '../app/config/loader.js';
import { classifyDisconnectReason, isModerationDisconnect } from '../app/core/errors.js';
import { TypedEventEmitter } from '../app/core/eventBus.js';
import { BotHealthMonitor, OperationCircuitBreaker } from '../app/core/health.js';
import { createLogger } from '../app/core/logger.js';
import {
  applyChatStyle,
  buildAdaProfile,
  buildSisterProfile,
  FormationCoordinator,
  generateRandomWordPhrase,
  getPhraseStats,
  MessagePicker,
  PERSONAL_PHRASES,
  PLAYER_PHRASES,
  PrivateChatCoordinator,
  SistersOrchestrator,
  type SisterProfile,
} from '../app/sisters/index.js';
import { findSpectatorPath3D } from '../app/world/pathfinder.js';
import {
  clampSpectatorSpeedMultiplier,
  emptyControlState,
  getSpectatorCapabilities,
  stepSpectatorFlight,
} from '../app/world/spectatorPhysics.js';
import { TickController } from '../app/world/tickController.js';

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ada-sisters-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

class MockSisterAdapter implements PlatformAdapter {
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
  speedMultiplier = 1.0;
  commands: string[] = [];
  whispers: Array<{ target: string; message: string; command: WhisperCommand }> = [];
  eventOrder: string[] = [];

  constructor(
    readonly username: string,
    supportsTickCommand = true,
  ) {
    this.supportsTickCommand = supportsTickCommand;
  }

  getUsername(): string {
    return this.username;
  }
  async connect(): Promise<void> {
    this.connected = true;
    this.eventOrder.push('connect');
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
    return 15;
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
  setSpectatorSpeedMultiplier(mult: number): void {
    this.speedMultiplier = clampSpectatorSpeedMultiplier(mult);
  }
  getSpectatorSpeedMultiplier(): number {
    return this.speedMultiplier;
  }
  async setLook(yaw: number, pitch: number): Promise<void> {
    this.orientation = { yaw, pitch };
  }
  async whisper(target: string, message: string, command: WhisperCommand = 'msg'): Promise<boolean> {
    if (!this.connected) return false;
    this.whispers.push({ target, message, command });
    this.eventOrder.push(`pm:${target}`);
    return true;
  }
  async sendCommand(command: string): Promise<void> {
    this.commands.push(command);
    this.eventOrder.push(`cmd:${command}`);
  }
}

describe('Zero-teleport invariant across app/ pathfinder & Sisters modules', () => {
  it('contains zero /tp commands, position.set(), or teleport mode mutations', () => {
    const files = [
      'app/world/pathfinder.ts',
      'app/sisters/types.ts',
      'app/sisters/profiles.ts',
      'app/sisters/phrases/common.ts',
      'app/sisters/phrases/ada.ts',
      'app/sisters/phrases/eve.ts',
      'app/sisters/phrases/natasha.ts',
      'app/sisters/phrases/clara.ts',
      'app/sisters/phrases/alga.ts',
      'app/sisters/phrases/randomGenerator.ts',
      'app/sisters/phrases/index.ts',
      'app/sisters/formation.ts',
      'app/sisters/privateChat.ts',
      'app/sisters/botInstance.ts',
      'app/sisters/orchestrator.ts',
      'app/core/health.ts',
    ];
    for (const rel of files) {
      const text = fs.readFileSync(path.resolve(rel), 'utf8');
      expect(text).not.toMatch(/\/tp\s/);
      expect(text).not.toMatch(/position\.set\(/);
      expect(text).not.toMatch(/mode:\s*['"]teleport['"]/);
    }
  });
});

describe('Modular config/ YAML loading', () => {
  it('loads split config/*.yaml files cleanly via config/config.yaml includes manifest', () => {
    const cfg = loadConfig({ configPath: path.resolve('config/config.yaml'), resolveVaultSecrets: false });
    expect(cfg.bot.name).toBe('Ada');
    expect(cfg.sisters.enabled).toBe(true);
    expect(cfg.sisters.roster.map((r) => r.name)).toEqual(['Eve', 'Natasha', 'Clara', 'Alga']);
    expect(cfg.sisters.emptyGapMinMs).toBe(4000);
    expect(cfg.sisters.emptyGapMaxMs).toBe(5000);
    expect(cfg.sisters.privateChat.randomWordChance).toBeGreaterThan(0);
    expect(cfg.world.tickFreeze.forceUnfreezeBeforeDisconnect).toBe(true);
  });

  it('rejects path-escaping include references', () => {
    const dir = makeTmpDir();
    const manifest = path.join(dir, 'config.yaml');
    fs.writeFileSync(manifest, 'includes:\n  - "../outside.yaml"\n', 'utf8');
    expect(() => loadConfig({ configPath: manifest, resolveVaultSecrets: false })).toThrow(/escapes/);
  });
});

describe('Zero-false-positive BotHealthMonitor & CircuitBreaker', () => {
  it('refuses to report healthy when physics loop stalls, coordinates are NaN, server goes silent, or circuits open', () => {
    const mon = new BotHealthMonitor({
      spawnGraceMs: 1000,
      physicsStaleMs: 2000,
      serverSilentDegradedMs: 5000,
      serverSilentUnhealthyMs: 15000,
    });
    const t0 = 1_000_000;
    mon.recordSpawn({ x: 0, y: 80, z: 0 }, t0);
    mon.recordPhysicsTick({ x: 0.2, y: 80, z: 0 }, t0 + 1500);
    mon.recordServerActivity(t0 + 1500);

    const good = mon.evaluate({
      connected: true,
      lifecycleState: 'online',
      gameMode: 'spectator',
      position: { x: 0.2, y: 80, z: 0 },
      spectatorOnly: true,
      now: t0 + 2000,
    });
    expect(good.status).toBe('healthy');
    expect(good.isActuallyWorking).toBe(true);

    // Stale physics tick -> NEVER false positive!
    const stalePhysics = mon.evaluate({
      connected: true,
      lifecycleState: 'online',
      gameMode: 'spectator',
      position: { x: 0.2, y: 80, z: 0 },
      spectatorOnly: true,
      now: t0 + 6000,
    });
    expect(stalePhysics.status).toBe('unhealthy');
    expect(stalePhysics.isActuallyWorking).toBe(false);
    expect(stalePhysics.issues.some((i) => i.code === 'PHYSICS_LOOP_STALE')).toBe(true);

    // NaN position -> unhealthy
    const nanPos = mon.evaluate({
      connected: true,
      lifecycleState: 'online',
      gameMode: 'spectator',
      position: { x: Number.NaN, y: 80, z: 0 },
      spectatorOnly: true,
      now: t0 + 2000,
    });
    expect(nanPos.isActuallyWorking).toBe(false);
    expect(nanPos.issues.some((i) => i.code === 'INVALID_POSITION')).toBe(true);

    // Half-open silent server -> unhealthy
    mon.recordPhysicsTick({ x: 0.5, y: 80, z: 0 }, t0 + 20_000);
    const silent = mon.evaluate({
      connected: true,
      lifecycleState: 'online',
      gameMode: 'spectator',
      position: { x: 0.5, y: 80, z: 0 },
      spectatorOnly: true,
      now: t0 + 20_000,
    });
    expect(silent.isActuallyWorking).toBe(false);
    expect(silent.issues.some((i) => i.code === 'SERVER_SILENT_TIMEOUT')).toBe(true);

    // Open whisper circuit breaker -> degraded (not healthy)
    mon.recordServerActivity(t0 + 20_000);
    mon.recordWhisperResult(false, 'perm denied', t0 + 20_000);
    mon.recordWhisperResult(false, 'perm denied', t0 + 20_000);
    mon.recordWhisperResult(false, 'perm denied', t0 + 20_000);
    const openCb = mon.evaluate({
      connected: true,
      lifecycleState: 'online',
      gameMode: 'spectator',
      position: { x: 0.5, y: 80, z: 0 },
      spectatorOnly: true,
      now: t0 + 20_000,
    });
    expect(openCb.isActuallyWorking).toBe(false);
    expect(openCb.metrics.openCircuits).toContain('whisper');
  });

  it('transitions circuit breaker closed -> open -> half_open -> closed cleanly', () => {
    const cb = new OperationCircuitBreaker('test', 2, 1000);
    expect(cb.getState(0)).toBe('closed');
    cb.recordFailure(0);
    expect(cb.getState(0)).toBe('closed');
    cb.recordFailure(100);
    expect(cb.getState(100)).toBe('open');
    expect(cb.allowRequest(500)).toBe(false);
    expect(cb.getState(1200)).toBe('half_open');
    expect(cb.allowRequest(1200)).toBe(true);
    cb.recordSuccess();
    expect(cb.getState(1200)).toBe('closed');
  });
});

describe('3D Voxel A* pathfinder & Spectator capabilities', () => {
  it('routes around a solid wall in open air instead of phasing straight through', () => {
    const isWall = (p: Vec3Like) => {
      const x = Math.floor(p.x);
      const y = Math.floor(p.y);
      const z = Math.floor(p.z);
      return x === 5 && y >= 76 && y <= 84 && z >= -4 && z <= 4;
    };

    const result = findSpectatorPath3D(
      { x: 0.5, y: 80.5, z: 0.5 },
      { x: 10.5, y: 80.5, z: 0.5 },
      isWall,
      { preferOpenAir: true, solidPenalty: 25, allowPhaseFallback: true, maxExpansions: 2500 },
    );

    expect(result.status).toBe('ok');
    expect(result.usedPhaseThrough).toBe(false);
    expect(result.waypoints.length).toBeGreaterThanOrEqual(2);
    for (const wp of result.waypoints) {
      expect(isWall(wp)).toBe(false);
    }
  });

  it('returns noPath in creative mode (allowPhaseFallback=false) when completely enclosed', () => {
    const enclosed = (p: Vec3Like) => {
      const x = Math.floor(p.x);
      const y = Math.floor(p.y);
      const z = Math.floor(p.z);
      return Math.abs(x) === 2 || Math.abs(y - 80) === 2 || Math.abs(z) === 2;
    };
    const res = findSpectatorPath3D(
      { x: 0.5, y: 80.5, z: 0.5 },
      { x: 8.5, y: 80.5, z: 0.5 },
      enclosed,
      { preferOpenAir: true, allowPhaseFallback: false, maxExpansions: 600 },
    );
    expect(res.status).toBe('noPath');
  });

  it('applies spectator scroll-speed multiplier and reports accurate edition/mode capabilities', () => {
    const slow = stepSpectatorFlight({
      position: { x: 0, y: 80, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      orientation: { yaw: 0, pitch: 0 },
      controls: { ...emptyControlState(), forward: true },
      speedMultiplier: 0.5,
    });
    const fast = stepSpectatorFlight({
      position: { x: 0, y: 80, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      orientation: { yaw: 0, pitch: 0 },
      controls: { ...emptyControlState(), forward: true },
      speedMultiplier: 1.5,
    });
    expect(Math.abs(fast.position.z)).toBeGreaterThan(Math.abs(slow.position.z) * 2.5);

    const javaSpec = getSpectatorCapabilities('java', 'spectator');
    expect(javaSpec.canFly).toBe(true);
    expect(javaSpec.canNoClip).toBe(true);
    expect(javaSpec.supportsGroundPathfinder).toBe(false);
    expect(javaSpec.supportsTickCommand).toBe(true);

    const javaSurv = getSpectatorCapabilities('java', 'survival');
    expect(javaSurv.canFly).toBe(false);
    expect(javaSurv.supportsGroundPathfinder).toBe(true);

    const bedrockSpec = getSpectatorCapabilities('bedrock', 'spectator');
    expect(bedrockSpec.supportsTickCommand).toBe(false);
    expect(bedrockSpec.supportsEntitySpectatePacket).toBe(false);

    expect(BEDROCK_AUTH_PLATFORM_MAP.android.deviceOS).toBe(1);
    expect(BEDROCK_AUTH_PLATFORM_MAP.ios.deviceOS).toBe(2);
    expect(BEDROCK_AUTH_PLATFORM_MAP.nintendo.deviceOS).toBe(12);
    expect(BEDROCK_AUTH_PLATFORM_MAP.playstation.deviceOS).toBe(11);
  });
});

describe('240+ common phrases, 5x80 personal sister phrases, random-words generator & distinct weights', () => {
  it('provides >= 240 common phrases and exactly 80 unique phrases each for Ada, Eve, Natasha, Clara, and Alga', () => {
    const stats = getPhraseStats();
    expect(stats.common).toBeGreaterThanOrEqual(240);
    expect(stats.perBot.ada).toBe(80);
    expect(stats.perBot.eve).toBe(80);
    expect(stats.perBot.natasha).toBe(80);
    expect(stats.perBot.clara).toBe(80);
    expect(stats.perBot.alga).toBe(80);
    expect(stats.total).toBeGreaterThanOrEqual(640);

    // Every single phrase within each personal bank is unique
    for (const [owner, bank] of Object.entries(PERSONAL_PHRASES)) {
      const unique = new Set(bank.map((p) => p.text.toLowerCase()));
      expect(unique.size, `duplicate in ${owner}`).toBe(bank.length);
    }
    const allUnique = new Set(PLAYER_PHRASES.map((p) => p.text.toLowerCase()));
    expect(allUnique.size).toBe(PLAYER_PHRASES.length);
  });

  it('generates real unscripted random words and gives each bot distinct custom weights', () => {
    const rng = createSeededRng(1337);
    const wordSamples = Array.from({ length: 10 }, () => generateRandomWordPhrase(rng));
    for (const s of wordSamples) {
      expect(s.trim().length).toBeGreaterThanOrEqual(3);
    }

    const picker = new MessagePicker(10);
    const rw = picker.pick(['casual'], rng, { botName: 'Alga', randomWordChance: 1.0 });
    expect(rw.source).toBe('random_words');

    const cfg = getDefaultConfig();
    const ada = buildAdaProfile(cfg);
    const eve = buildSisterProfile(cfg.sisters.roster[0], cfg);
    const natasha = buildSisterProfile(cfg.sisters.roster[1], cfg);
    const clara = buildSisterProfile(cfg.sisters.roster[2], cfg);
    const alga = buildSisterProfile(cfg.sisters.roster[3], cfg);

    // Verify genuinely distinct profiles (speeds, tempos, weights, formation biases)
    const speeds = new Set([ada, eve, natasha, clara, alga].map((p) => p.preferredSpeedMultiplier));
    expect(speeds.size).toBe(5);
    const scales = new Set([ada, eve, natasha, clara, alga].map((p) => p.intervalScale));
    expect(scales.size).toBe(5);
    expect(clara.categoryWeights.social).toBeGreaterThan(natasha.categoryWeights.social ?? 0);
    expect(alga.categoryWeights.calm).toBeGreaterThan(eve.categoryWeights.calm ?? 0);
    expect(natasha.formationBias.apart).toBeGreaterThan(clara.formationBias.apart);

    const styled = applyChatStyle(
      'Hey there!',
      {
        lowercaseChance: 1,
        dropPunctuationChance: 1,
        typoChance: 0,
        typingSpeedFactor: 1,
        shortPingBias: 1,
        personalPhraseBias: 0.5,
        randomWordChanceMultiplier: 1,
        favoriteCategories: ['casual'],
        replyTendency: 1,
      },
      rng,
    );
    expect(styled).toBe('hey there');
  });
});

describe('Moderation disconnect detection & force pre-disconnect /tick unfreeze', () => {
  it('distinguishes moderation disconnects from network/idle disconnects', () => {
    expect(isModerationDisconnect(classifyDisconnectReason('You are permanently banned'))).toBe(true);
    expect(isModerationDisconnect(classifyDisconnectReason('You are not whitelisted'))).toBe(true);
    expect(isModerationDisconnect(classifyDisconnectReason('Kicked by an operator'))).toBe(true);
    expect(isModerationDisconnect(classifyDisconnectReason('Removed by moderator: spam'))).toBe(true);
    expect(isModerationDisconnect(classifyDisconnectReason('Invalid session'))).toBe(true);

    expect(classifyDisconnectReason('Kicked for inactivity')).toBe('idle_timeout');
    expect(isModerationDisconnect(classifyDisconnectReason('Kicked for inactivity'))).toBe(false);
    expect(isModerationDisconnect(classifyDisconnectReason('ECONNRESET'))).toBe(false);
    expect(isModerationDisconnect(classifyDisconnectReason('Server closed'))).toBe(false);
  });

  it('force-sends /tick unfreeze before disconnect even if local frozen flag was false, and ignores bot peers', async () => {
    const adapter = new MockSisterAdapter('AdaSpectator', true);
    const logger = createLogger({ level: 'error', prettyConsole: false });
    await adapter.connect();

    const tc = new TickController(
      adapter,
      {
        enabled: true,
        freezeWhenAlone: true,
        unfreezeOnJoin: true,
        unfreezeBeforeDisconnect: true,
        forceUnfreezeBeforeDisconnect: true,
        unfreezeFlushMs: 100,
        freezeDelayMs: 500,
        permissionCheck: true,
        queryIntervalMs: 0,
      },
      logger,
    );
    tc.setIgnoredUsernames(['EveSpectator', 'NatashaSpectator']);
    adapter.players = [
      { username: 'EveSpectator', uuid: 'u1', position: null, distance: null, gamemode: 'spectator' },
    ];
    expect(await tc.freezeNow()).toBe(true);
    tc.reset();
    expect(tc.isFrozen()).toBe(false);

    const sent = await tc.prepareForDisconnect({ force: true, reason: 'SIGTERM' });
    await adapter.disconnect('SIGTERM');
    expect(sent).toBe(true);
    expect(adapter.eventOrder.slice(-2)).toEqual(['cmd:/tick unfreeze', 'disconnect']);
  });
});

describe('SistersOrchestrator invariants, replacement, formation & private chat', () => {
  it('enforces Eve/Natasha/Clara/Alga roster, max 2 active sisters, non-mod replacement, empty gap unfreeze, and suppresses mod replacement', async () => {
    const dir = makeTmpDir();
    const cfg = getDefaultConfig();
    cfg.security.auditLogPath = path.join(dir, 'audit.jsonl');
    cfg.logging.file = path.join(dir, 'sisters.log');
    cfg.choreography.enabled = false;
    cfg.world.tickFreeze.unfreezeFlushMs = 100;
    cfg.sisters.enabled = true;
    cfg.sisters.seed = 20261229;
    cfg.sisters.maxActiveSisters = 2;
    cfg.sisters.adaReplacementDelayMs = 500;
    cfg.sisters.emptyGapMinMs = 1000;
    cfg.sisters.emptyGapMaxMs = 1000;
    cfg.sisters.emptyGapEnabled = false;
    cfg.sisters.privateChat.enabled = false;

    const adapters = new Map<string, MockSisterAdapter>();
    const logger = createLogger({ level: 'error', prettyConsole: false });
    const orch = new SistersOrchestrator({
      config: cfg,
      logger,
      adapterFactory: (profile: SisterProfile) => {
        const mock = new MockSisterAdapter(profile.identity.username, true);
        adapters.set(profile.name, mock);
        return mock;
      },
    });

    await orch.start();
    expect(orch.getStatus().adaOnline).toBe(true);
    expect(orch.getStatus().activeSisterCount).toBe(0);
    expect(orch.getStatus().overallHealth).toBe('healthy');
    expect([...adapters.keys()].sort()).toEqual(['Ada', 'Alga', 'Clara', 'Eve', 'Natasha']);

    await orch.applyScene('ada_plus_two');
    expect(orch.getStatus().adaOnline).toBe(true);
    expect(orch.getStatus().activeSisterCount).toBe(2);

    await orch.applyScene('two_sisters');
    expect(orch.getStatus().adaOnline).toBe(false);
    expect(orch.getStatus().activeSisterCount).toBe(2);

    await orch.applyScene('ada_only');
    expect(orch.getStatus().adaOnline).toBe(true);
    expect(orch.getStatus().activeSisterCount).toBe(0);

    // Non-moderation unexpected Ada disconnect -> sister joins as replacement
    adapters.get('Ada')!.connected = false;
    adapters.get('Ada')!.events.emit('end', 'ECONNRESET');
    await new Promise((r) => setTimeout(r, 650));
    expect(orch.getStatus().nonModerationReplacements).toBe(1);
    expect(orch.getStatus().activeSisterCount).toBe(1);

    // Explicit moderation kick -> NO replacement joins
    await orch.applyScene('ada_only');
    expect(orch.getStatus().activeSisterCount).toBe(0);
    adapters.get('Ada')!.connected = false;
    adapters.get('Ada')!.events.emit('kicked', 'Kicked by an operator');
    await new Promise((r) => setTimeout(r, 650));
    expect(orch.getStatus().nonModerationReplacements).toBe(1);
    expect(orch.getStatus().activeSisterCount).toBe(0);

    // Graceful stop unfreezes BEFORE disconnecting
    await orch.applyScene('one_sister');
    const activeSister = [...adapters.values()].find((a) => a.connected)!;
    await orch.stop('SIGTERM');
    expect(activeSister.eventOrder.slice(-2)).toEqual(['cmd:/tick unfreeze', 'disconnect']);
    expect(orch.getStatus().activeBotCount).toBe(0);
  });

  it('executes brief all-bots-leave gap with /tick unfreeze before leaving and rejoins afterward', async () => {
    const dir = makeTmpDir();
    const cfg = getDefaultConfig();
    cfg.security.auditLogPath = path.join(dir, 'gap-audit.jsonl');
    cfg.logging.file = path.join(dir, 'gap.log');
    cfg.choreography.enabled = false;
    cfg.world.tickFreeze.unfreezeFlushMs = 100;
    cfg.sisters.enabled = true;
    cfg.sisters.seed = 99;
    cfg.sisters.emptyGapEnabled = false;
    cfg.sisters.emptyGapMinMs = 1000;
    cfg.sisters.emptyGapMaxMs = 1000;
    cfg.sisters.privateChat.enabled = false;

    const adapters = new Map<string, MockSisterAdapter>();
    const logger = createLogger({ level: 'error', prettyConsole: false });
    const orch = new SistersOrchestrator({
      config: cfg,
      logger,
      adapterFactory: (profile) => {
        const m = new MockSisterAdapter(profile.identity.username, true);
        adapters.set(profile.name, m);
        return m;
      },
    });

    await orch.start();
    const adaMock = adapters.get('Ada')!;
    const gapPromise = orch.runEmptyGap();
    await new Promise((r) => setTimeout(r, 250));
    expect(orch.getStatus().inEmptyGap).toBe(true);
    expect(orch.getStatus().activeBotCount).toBe(0);
    expect(adaMock.eventOrder.slice(-2)).toEqual(['cmd:/tick unfreeze', 'disconnect']);

    await gapPromise;
    expect(orch.getStatus().emptyGapsCompleted).toBe(1);
    expect(orch.getStatus().activeBotCount).toBeGreaterThanOrEqual(1);
    await orch.stop('done');
  });

  it('coordinates together/apart/rendezvous formations and sends private messages ONLY', async () => {
    const logger = createLogger({ level: 'error', prettyConsole: false });
    const rng = createSeededRng(7);
    const fc = new FormationCoordinator(
      {
        intervalMinMs: 60_000,
        intervalMaxMs: 120_000,
        rendezvousRadius: 8,
        spreadMinDistance: 24,
        geofenceRadiusXZ: 48,
      },
      rng,
      logger,
    );

    fc.rotateMode(['Ada', 'Eve'], { x: 0, y: 80, z: 0 }, 'rendezvous');
    expect(
      fc.getDirective(
        'Eve',
        2,
        [
          { name: 'Ada', position: { x: 0, y: 80, z: 0 } },
          { name: 'Eve', position: { x: 30, y: 80, z: 30 } },
        ],
        { x: 0, y: 80, z: 0 },
      )?.mode,
    ).toBe('rendezvous');

    fc.rotateMode(['Ada', 'Eve'], { x: 0, y: 80, z: 0 }, 'apart');
    expect(
      fc.getDirective(
        'Eve',
        2,
        [
          { name: 'Ada', position: { x: 0, y: 80, z: 0 } },
          { name: 'Eve', position: { x: 2, y: 80, z: 2 } },
        ],
        { x: 0, y: 80, z: 0 },
      )?.mode,
    ).toBe('apart');

    const cfg = getDefaultConfig();
    const sent: Array<{ from: string; to: string; msg: string; cmd: WhisperCommand }> = [];
    const pc = new PrivateChatCoordinator(
      {
        enabled: true,
        command: 'msg',
        minIntervalMs: 60_000,
        maxIntervalMs: 120_000,
        replyChance: 0,
        secondReplyChance: 0,
        includeAda: true,
        randomWordChance: 0,
        typingMsPerChar: 0,
        minReplyDelayMs: 200,
        maxReplyDelayMs: 500,
      },
      rng,
      logger,
    );
    const adaProfile = buildAdaProfile(cfg);
    const claraProfile = buildSisterProfile(cfg.sisters.roster[2], cfg);
    pc.register({
      profile: adaProfile,
      isOnline: () => true,
      getUsername: () => adaProfile.identity.username,
      whisper: async (to, msg, cmd) => {
        sent.push({ from: 'Ada', to, msg, cmd });
        return true;
      },
    });
    pc.register({
      profile: claraProfile,
      isOnline: () => true,
      getUsername: () => claraProfile.identity.username,
      whisper: async (to, msg, cmd) => {
        sent.push({ from: 'Clara', to, msg, cmd });
        return true;
      },
    });
    expect(await pc.triggerConversation(['meetup'])).toBe(true);
    expect(sent.length).toBe(1);
    expect(sent[0].cmd).toBe('msg');
  });

  it('rejects duplicate usernames in sisters config and installs clean SIGTERM listener', () => {
    const dir = makeTmpDir();
    const cfgPath = path.join(dir, 'dup.yaml');
    fs.writeFileSync(
      cfgPath,
      `
bot:
  username: "AdaSpectator"
sisters:
  enabled: true
  roster:
    - name: "Eve"
      username: "AdaSpectator"
`,
      'utf8',
    );
    expect(() => loadConfig({ configPath: cfgPath, resolveVaultSecrets: false })).toThrow(/Duplicate/);

    const logger = createLogger({ level: 'error', prettyConsole: false });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const stopSpy = vi.fn().mockResolvedValue(undefined);
    const detach = installShutdownHandlers(stopSpy, logger, 5000);
    process.emit('SIGTERM', 'SIGTERM');
    return new Promise<void>((resolve) => {
      setTimeout(() => {
        expect(stopSpy).toHaveBeenCalledWith('SIGTERM');
        detach();
        exitSpy.mockRestore();
        resolve();
      }, 150);
    });
  });
});
