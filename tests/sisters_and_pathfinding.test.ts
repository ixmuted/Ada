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
import { installShutdownHandlers, loadDotEnvIfPresent } from '../app/cli.js';
import { getDefaultConfig, loadConfig, redactConfig } from '../app/config/loader.js';
import { classifyDisconnectReason, isModerationDisconnect } from '../app/core/errors.js';
import { TypedEventEmitter } from '../app/core/eventBus.js';
import { BotHealthMonitor, OperationCircuitBreaker } from '../app/core/health.js';
import { createLogger, redactSecrets } from '../app/core/logger.js';
import { encryptAesGcm } from '../app/security/aes.js';
import { SecretVault } from '../app/security/vault.js';
import {
  applyChatStyle,
  buildAdaProfile,
  buildSeededPairAffinities,
  buildSisterProfile,
  classifyMessageIntent,
  evaluateMultiDayAvailability,
  FormationCoordinator,
  generateRandomWordPhrase,
  getPairAffinity,
  getPhraseStats,
  MessagePicker,
  PERSONAL_PHRASES,
  pickReplyCategories,
  pickSceneDuration,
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
      'app/sisters/availability.ts',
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

  it('auto-rejoins Ada with backoff and recovers unexpectedly dropped sisters', async () => {
    const dir = makeTmpDir();
    const cfg = getDefaultConfig();
    cfg.security.auditLogPath = path.join(dir, 'rejoin-audit.jsonl');
    cfg.logging.file = path.join(dir, 'rejoin.log');
    cfg.choreography.enabled = false;
    cfg.world.tickFreeze.unfreezeFlushMs = 50;
    cfg.lifecycle.autoReconnect = true;
    cfg.lifecycle.reconnectMinMs = 80;
    cfg.lifecycle.reconnectBaseMs = 100;
    cfg.lifecycle.reconnectMaxMs = 400;
    cfg.lifecycle.reconnectJitterRatio = 0;
    cfg.lifecycle.maxConsecutiveFailures = 5;
    cfg.sisters.enabled = true;
    cfg.sisters.seed = 42;
    cfg.sisters.keepAda24x7 = true;
    cfg.sisters.adaReplacementDelayMs = 400;
    cfg.sisters.emptyGapEnabled = false;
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
    await orch.applyScene('ada_plus_one');
    expect(orch.getStatus().adaOnline).toBe(true);
    expect(orch.getStatus().activeSisterCount).toBe(1);

    // Unexpected Ada drop -> Ada autorejoins automatically after backoff
    const adaMock = adapters.get('Ada')!;
    adaMock.connected = false;
    adaMock.events.emit('end', 'ECONNRESET');
    expect(orch.getStatus().adaOnline).toBe(false);
    await new Promise((r) => setTimeout(r, 260));
    expect(orch.getStatus().adaOnline).toBe(true);

    // Unexpected sister drop -> sister recovers automatically to preserve scene target
    const activeSister = [...adapters.values()].find((a) => a.username !== adaMock.username && a.connected)!;
    activeSister.connected = false;
    activeSister.events.emit('end', 'ETIMEDOUT');
    expect(orch.getStatus().activeSisterCount).toBe(0);
    await new Promise((r) => setTimeout(r, 260));
    expect(orch.getStatus().activeSisterCount).toBe(1);

    await orch.stop('done');
  });
});

describe('Intent-aware probabilistic chat, seeded topics & echo/cooldown anti-loop', () => {
  it('classifies casual Minecraft intents and picks coherent reply categories', () => {
    expect(classifyMessageIntent('i will go now')).toBe('brb_leave');
    expect(classifyMessageIntent('gotta go ttyl')).toBe('brb_leave');
    expect(classifyMessageIntent('bye!')).toBe('brb_leave');
    expect(classifyMessageIntent('hey there')).toBe('greetings');
    expect(classifyMessageIntent('my ping is spiking')).toBe('technical');
    expect(classifyMessageIntent('where r u')).toBe('meetup');
    expect(classifyMessageIntent('nice sunset tonight')).toBe('world');
    expect(classifyMessageIntent('are u lagging?')).toBe('questions');

    const rng = createSeededRng(10);
    expect(pickReplyCategories('brb_leave', 'i will go now', null, rng)).toEqual(['brb_leave']);
    expect(pickReplyCategories('questions', 'are u lagging?', null, rng)).toEqual(['technical', 'replies']);
    expect(pickReplyCategories('greetings', 'hey', null, rng)).toEqual(['greetings', 'casual']);
    expect(pickReplyCategories('replies', 'yeah', 'world', () => 0.1)).toEqual(['world', 'replies']);
  });

  it('replies to farewells probabilistically (not 0% and not 100%) with brb_leave phrases, suppresses echoes, and enforces cooldown', async () => {
    const logger = createLogger({ level: 'error', prettyConsole: false });
    const cfg = getDefaultConfig();
    const rng = createSeededRng(2026);
    const sent: Array<{ from: string; to: string; msg: string }> = [];
    const pc = new PrivateChatCoordinator(
      {
        enabled: true,
        command: 'msg',
        minIntervalMs: 60_000,
        maxIntervalMs: 120_000,
        replyChance: 0.65,
        secondReplyChance: 0.3,
        includeAda: true,
        randomWordChance: 0,
        typingMsPerChar: 0,
        minReplyDelayMs: 5,
        maxReplyDelayMs: 10,
      },
      rng,
      logger,
    );
    const ada = buildAdaProfile(cfg);
    const clara = buildSisterProfile(cfg.sisters.roster[2], cfg);
    pc.register({
      profile: ada,
      isOnline: () => true,
      getUsername: () => ada.identity.username,
      whisper: async (to, msg) => {
        sent.push({ from: 'Ada', to, msg });
        return true;
      },
    });
    pc.register({
      profile: clara,
      isOnline: () => true,
      getUsername: () => clara.identity.username,
      whisper: async (to, msg) => {
        sent.push({ from: 'Clara', to, msg });
        return true;
      },
    });

    // Over 25 farewell messages spaced past cooldown, Clara says bye MOST of the time, not 100%
    let repliedCount = 0;
    let skippedCount = 0;
    let clock = 100_000;
    for (let i = 0; i < 25; i++) {
      const outcome = await pc.handleIncomingWhisper('Clara', ada.identity.username, 'i will go now', {
        immediate: true,
        now: clock,
      });
      if (outcome === 'replied') repliedCount += 1;
      if (outcome === 'skipped_probability') skippedCount += 1;
      clock += 10_000;
    }
    expect(repliedCount).toBeGreaterThan(5);
    expect(skippedCount).toBeGreaterThan(0);

    // Every reply sent by Clara is actually drawn from brb_leave phrases
    const farewellSet = new Set(
      PLAYER_PHRASES.filter((p) => p.category === 'brb_leave').map((p) => p.text.toLowerCase()),
    );
    for (const s of sent) {
      const normalized = s.msg.toLowerCase().replace(/[.!]+$/g, '').trim();
      const matchesFarewell = [...farewellSet].some((f) => normalized.includes(f.replace(/[.!]+$/g, '')));
      expect(matchesFarewell, `unexpected non-farewell reply: "${s.msg}"`).toBe(true);
    }

    // Echo suppression: when Clara sends a message, Ada hearing that exact echo must ignore it
    const lastSent = sent[sent.length - 1];
    expect(
      await pc.handleIncomingWhisper('Ada', clara.identity.username, lastSent.msg, {
        immediate: true,
        now: Date.now(),
      }),
    ).toBe('ignored_echo');

    // Cooldown guard: rapid back-to-back non-echo whisper is throttled
    await pc.handleIncomingWhisper('Clara', ada.identity.username, 'hey', {
      immediate: true,
      now: clock + 20_000,
    });
    expect(
      await pc.handleIncomingWhisper('Clara', ada.identity.username, 'hey again', {
        immediate: true,
        now: clock + 20_500,
      }),
    ).toBe('ignored_cooldown');
  });

  it('tracks seeded conversation topic across turns and closes it on farewell', async () => {
    const logger = createLogger({ level: 'error', prettyConsole: false });
    const cfg = getDefaultConfig();
    const pc = new PrivateChatCoordinator(
      {
        enabled: true,
        command: 'msg',
        minIntervalMs: 60_000,
        maxIntervalMs: 120_000,
        replyChance: 1,
        secondReplyChance: 0,
        includeAda: true,
        randomWordChance: 0,
        typingMsPerChar: 0,
        minReplyDelayMs: 5,
        maxReplyDelayMs: 10,
      },
      () => 0.1, // deterministic roll that always replies & seeds 2 turns
      logger,
    );
    const ada = buildAdaProfile(cfg);
    const eve = buildSisterProfile(cfg.sisters.roster[0], cfg);
    pc.register({
      profile: ada,
      isOnline: () => true,
      getUsername: () => ada.identity.username,
      whisper: async () => true,
    });
    pc.register({
      profile: eve,
      isOnline: () => true,
      getUsername: () => eve.identity.username,
      whisper: async () => true,
    });

    await pc.handleIncomingWhisper('Eve', ada.identity.username, 'nice rain view', {
      immediate: true,
      now: 10_000,
    });
    expect(pc.getActiveTopic(10_500)?.topic).toBe('world');
    expect(pc.getActiveTopic(10_500)?.turnsLeft).toBeGreaterThanOrEqual(1);

    await pc.handleIncomingWhisper('Eve', ada.identity.username, 'gotta go bye', {
      immediate: true,
      now: 20_000,
    });
    expect(pc.getActiveTopic(20_500)).toBeNull();
  });
});

describe('Security wiring, secret redaction & .env.example completeness', () => {
  it('resolves enc:<key> vault references for bot.host and redacts resolved host', () => {
    const dir = makeTmpDir();
    const vaultPath = path.join(dir, 'vault.enc');
    const cfgPath = path.join(dir, 'config.yaml');
    const key = 'test-master-passphrase-12345';
    const vault = new SecretVault(vaultPath, key);
    vault.set('server_host', 'private.example.internal');
    vault.set('webhook', 'https://discord.com/api/webhooks/12345/secret');

    fs.writeFileSync(
      cfgPath,
      `
bot:
  host: "enc:server_host"
security:
  vaultPath: "${vaultPath}"
integrations:
  discord:
    enabled: true
    statusWebhook: "enc:webhook"
`,
      'utf8',
    );

    const loaded = loadConfig({
      configPath: cfgPath,
      env: { ADA_VAULT_KEY: key },
    });
    expect(loaded.bot.host).toBe('private.example.internal');
    expect(loaded.integrations.discord.statusWebhook).toBe('https://discord.com/api/webhooks/12345/secret');
    const redacted = redactConfig(loaded) as { bot: { host: string }; integrations: { discord: { statusWebhook: string } } };
    expect(redacted.bot.host).toBe('[REDACTED]');
    expect(redacted.integrations.discord.statusWebhook).toBe('[REDACTED]');
  });

  it('scrubs tokens, passwords, ADA_VAULT_KEY, and AES envelopes in logs while preserving device user_code', () => {
    const envelope = encryptAesGcm('secret-data', 'strong-passphrase');
    const sample =
      `access_token=abc123secret refresh_token="xyz789secret" ADA_VAULT_KEY=mykey ` +
      `{"password":"hidden"} env=${envelope} ` +
      `Open https://www.microsoft.com/link and enter code: WXYZ-1234`;
    const scrubbed = redactSecrets(sample);
    expect(scrubbed).not.toContain('abc123secret');
    expect(scrubbed).not.toContain('xyz789secret');
    expect(scrubbed).not.toContain('mykey');
    expect(scrubbed).not.toContain('hidden');
    expect(scrubbed).not.toContain(envelope);
    expect(scrubbed).toContain('WXYZ-1234');
  });

  it('loads .env without overriding already-set env vars and lists every ADA_* env var in .env.example', () => {
    const dir = makeTmpDir();
    const envPath = path.join(dir, '.env');
    fs.writeFileSync(
      envPath,
      '# comment\nADA_TEST_ONLY_FOO="hello"\nADA_TEST_ONLY_BAR=world\n',
      'utf8',
    );
    const prevFoo = process.env.ADA_TEST_ONLY_FOO;
    const prevBar = process.env.ADA_TEST_ONLY_BAR;
    try {
      process.env.ADA_TEST_ONLY_FOO = 'preset';
      delete process.env.ADA_TEST_ONLY_BAR;
      expect(loadDotEnvIfPresent(envPath)).toBe(true);
      expect(process.env.ADA_TEST_ONLY_FOO).toBe('preset');
      expect(process.env.ADA_TEST_ONLY_BAR).toBe('world');
    } finally {
      if (prevFoo === undefined) delete process.env.ADA_TEST_ONLY_FOO;
      else process.env.ADA_TEST_ONLY_FOO = prevFoo;
      if (prevBar === undefined) delete process.env.ADA_TEST_ONLY_BAR;
      else process.env.ADA_TEST_ONLY_BAR = prevBar;
    }

    const envExample = fs.readFileSync(path.resolve('.env.example'), 'utf8');
    const loaderSrc = fs.readFileSync(path.resolve('app/config/loader.ts'), 'utf8');
    const cliSrc = fs.readFileSync(path.resolve('app/cli.ts'), 'utf8');
    const referenced = new Set<string>([
      ...[...loaderSrc.matchAll(/\benv\.(ADA_[A-Z0-9_]+)\b/g)].map((m) => m[1]),
      ...[...cliSrc.matchAll(/process\.env\.(ADA_[A-Z0-9_]+)\b/g)].map((m) => m[1]),
    ]);
    expect(referenced.size).toBeGreaterThanOrEqual(12);
    for (const key of referenced) {
      expect(envExample, `.env.example missing ${key}`).toMatch(new RegExp(`^${key}=`, 'm'));
    }
  });
});

describe('Seeded multi-day sister absences, pair affinity & mixed-scale session bands (minutes to 2-3h)', () => {
  it('deterministically assigns multi-day breaks per seed, varies across seeds, and keeps >= 2 sisters available', () => {
    const cfg = getDefaultConfig().sisters;
    const roster = cfg.roster.map((m) => ({ name: m.name, joinWeight: m.joinWeight }));
    const now = Date.UTC(2026, 11, 29, 9, 0, 0);

    const a1 = evaluateMultiDayAvailability(12345, roster, cfg, now);
    const a2 = evaluateMultiDayAvailability(12345, roster, cfg, now);
    expect(a1).toEqual(a2);

    // Over 30 days, at least one sister takes a multi-day break and >= 2 always remain available
    let sawAway = false;
    const seenAwayNames = new Set<string>();
    for (let day = 0; day < 30; day++) {
      const snap = evaluateMultiDayAvailability(12345, roster, cfg, now + day * 86_400_000);
      const availCount = snap.filter((s) => s.available).length;
      expect(availCount).toBeGreaterThanOrEqual(2);
      for (const s of snap) {
        if (!s.available) {
          sawAway = true;
          seenAwayNames.add(s.name);
          expect(s.reason).toBe('multi_day_break');
          expect(s.awayUntil).not.toBeNull();
        }
      }
    }
    expect(sawAway).toBe(true);
    expect(seenAwayNames.size).toBeGreaterThanOrEqual(2);

    // Different seeds produce different break schedules across the month
    const seq1 = Array.from({ length: 15 }, (_, d) =>
      evaluateMultiDayAvailability(101, roster, cfg, now + d * 86_400_000)
        .filter((s) => !s.available)
        .map((s) => s.name)
        .join(','),
    ).join('|');
    const seq2 = Array.from({ length: 15 }, (_, d) =>
      evaluateMultiDayAvailability(90909, roster, cfg, now + d * 86_400_000)
        .filter((s) => !s.available)
        .map((s) => s.name)
        .join(','),
    ).join('|');
    expect(seq1).not.toBe(seq2);
  });

  it('produces symmetric seeded pair affinities and mixes quick, medium, and 2-3 hour session bands', () => {
    const names = ['Eve', 'Natasha', 'Clara', 'Alga'];
    const aff = buildSeededPairAffinities(777, names);
    expect(getPairAffinity(aff, 'Eve', 'Clara')).toBe(getPairAffinity(aff, 'Clara', 'Eve'));
    expect(getPairAffinity(aff, 'Eve', 'Clara')).toBeGreaterThanOrEqual(0.45);
    expect(getPairAffinity(aff, 'Eve', 'Clara')).toBeLessThanOrEqual(1.55);

    const cfg = getDefaultConfig().sisters;
    const rng = createSeededRng(2026);
    const bands = new Set<string>();
    let sawTwoToThreeHour = false;
    for (let i = 0; i < 120; i++) {
      const sample = pickSceneDuration('ada_plus_one', cfg, 1.0, rng);
      bands.add(sample.band);
      const mins = sample.durationMs / 60_000;
      if (sample.band === 'long' && mins >= 120 && mins <= 180) {
        sawTwoToThreeHour = true;
      }
    }
    expect(bands).toEqual(new Set(['quick', 'medium', 'long']));
    expect(sawTwoToThreeHour).toBe(true);

    // Higher stayDurationMultiplier (Alga 1.2) yields longer session than Natasha (0.88) for same RNG roll
    const shortStay = pickSceneDuration('ada_plus_one', cfg, 0.88, () => 0.9);
    const longStay = pickSceneDuration('ada_plus_one', cfg, 1.2, () => 0.9);
    expect(longStay.durationMs).toBeGreaterThan(shortStay.durationMs);
  });

  it('excludes away sisters in SistersOrchestrator, reports status fields, and validates new config bounds', async () => {
    const dir = makeTmpDir();
    const cfg = getDefaultConfig();
    cfg.security.auditLogPath = path.join(dir, 'avail-audit.jsonl');
    cfg.logging.file = path.join(dir, 'avail.log');
    cfg.choreography.enabled = false;
    cfg.world.tickFreeze.unfreezeFlushMs = 50;
    cfg.sisters.enabled = true;
    cfg.sisters.emptyGapEnabled = false;
    cfg.sisters.privateChat.enabled = false;
    cfg.sisters.multiDayAbsenceEnabled = true;
    cfg.sisters.absenceChance = 1.0; // force a sister break in every window

    // Pick a seed that puts a sister on break RIGHT NOW
    let pickedSeed = 1;
    let awayName: string | null = null;
    for (let seed = 1; seed <= 50; seed++) {
      const snap = evaluateMultiDayAvailability(seed, cfg.sisters.roster, cfg.sisters);
      const away = snap.find((s) => !s.available);
      if (away) {
        pickedSeed = seed;
        awayName = away.name;
        break;
      }
    }
    expect(awayName).not.toBeNull();
    cfg.sisters.seed = pickedSeed;

    const logger = createLogger({ level: 'error', prettyConsole: false });
    const orch = new SistersOrchestrator({
      config: cfg,
      logger,
      adapterFactory: (profile) => new MockSisterAdapter(profile.identity.username, true),
    });

    await orch.start();
    await orch.applyScene('ada_plus_two');
    const st = orch.getStatus();
    expect(st.sessionBand).toMatch(/^(quick|medium|long)$/);
    expect(st.nextSceneChangeAt).not.toBeNull();
    expect(st.sisterAvailability.find((a) => a.name === awayName)?.available).toBe(false);
    expect(st.bots.find((b) => b.name === awayName)?.connected).toBe(false);
    expect(st.activeSisterCount).toBe(2);
    await orch.stop('done');

    // Invalid bounds rejected
    const badCfgPath = path.join(dir, 'bad-sisters.yaml');
    fs.writeFileSync(
      badCfgPath,
      `
sisters:
  longSessionMinMinutes: 200
  longSessionMaxMinutes: 120
`,
      'utf8',
    );
    expect(() => loadConfig({ configPath: badCfgPath, resolveVaultSecrets: false })).toThrow(
      /longSessionMinMinutes/,
    );
  });
});
