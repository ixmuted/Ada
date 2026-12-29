import type { Logger } from 'winston';
import type { ControlKey, PlatformAdapter } from '../adapters/types.js';
import type { ChoreographyCategory } from '../config/schema.js';
import type { GeofenceManager } from '../world/geofence.js';
import { ACTION_BY_ID, CHOREOGRAPHY_CATALOG } from './catalog.js';
import { executeChoreographyAction, steerTowardPoint } from './executors.js';
import {
  clampPitchRad,
  createSeededRng,
  cryptoRandom,
  easeProgress,
  quantizeAngleDelta,
  sampleNaturalDelay,
  shortestAngleDelta,
  wrapAngleRad,
  type EasingName,
} from './math.js';
import type { ChoreographyAction, EnergyPhase, ExecutionContext, FormationDirective } from './types.js';

export interface ChoreographyEngineConfig {
  enabled: boolean;
  minIntervalMs: number;
  maxIntervalMs: number;
  mouseSensitivity: number;
  maxTurnDegPerTick: number;
  pitchMinDeg: number;
  pitchMaxDeg: number;
  enabledCategories: ChoreographyCategory[];
  repeatCooldownCount: number;
  playerScanRadius: number;
  adaptiveEnergy: boolean;
  seed: number | null;
  spectatorOnly: boolean;
  categoryWeights?: Partial<Record<ChoreographyCategory, number>>;
  energyTransitions?: Record<EnergyPhase, Array<[EnergyPhase, number]>>;
  intervalScale?: number;
  preferredSpeedMultiplier?: number;
  pathfinding?: {
    enabled: boolean;
    preferOpenAir: boolean;
    solidPenalty: number;
    maxExpansions: number;
    allowPhaseFallback: boolean;
    arrivalRadius: number;
  };
  getFormationDirective?: () => FormationDirective | null;
  onActionOutcome?: (ok: boolean, error?: unknown) => void;
}

const DEFAULT_PHASE_TRANSITIONS: Record<EnergyPhase, Array<[EnergyPhase, number]>> = {
  active: [
    ['active', 0.45],
    ['cruise', 0.35],
    ['observe', 0.15],
    ['rest', 0.05],
  ],
  cruise: [
    ['active', 0.2],
    ['cruise', 0.45],
    ['observe', 0.25],
    ['rest', 0.1],
  ],
  observe: [
    ['active', 0.1],
    ['cruise', 0.3],
    ['observe', 0.4],
    ['rest', 0.2],
  ],
  rest: [
    ['active', 0.2],
    ['cruise', 0.25],
    ['observe', 0.3],
    ['rest', 0.25],
  ],
};

/**
 * Markov-chain, epoch-gated choreography engine coordinating all 124 physics-only actions,
 * 3D A* / `mineflayer-pathfinder` steering, per-bot personality biases, custom Markov energy
 * transitions, seeded organic variance, and sister formation goals.
 */
export class ChoreographyEngine {
  private readonly rng: () => number;
  private readonly enabledCategorySet: Set<ChoreographyCategory>;
  private readonly phaseTransitions: Record<EnergyPhase, Array<[EnergyPhase, number]>>;
  private epoch = 0;
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private energyPhase: EnergyPhase = 'cruise';
  private phaseTickCount = 0;
  private actionsExecuted = 0;
  private recentActionIds: string[] = [];
  private lastActionId: string | null = null;

  constructor(
    private readonly adapter: PlatformAdapter,
    private readonly geofence: GeofenceManager,
    private readonly config: ChoreographyEngineConfig,
    private readonly logger: Logger,
    private readonly onSpectatorCheck?: () => void,
  ) {
    this.rng = config.seed !== null ? createSeededRng(config.seed) : cryptoRandom;
    this.enabledCategorySet = new Set(config.enabledCategories);
    this.phaseTransitions = config.energyTransitions ?? DEFAULT_PHASE_TRANSITIONS;
  }

  getStats(): { phase: EnergyPhase; actionsExecuted: number; lastActionId: string | null; running: boolean } {
    return {
      phase: this.energyPhase,
      actionsExecuted: this.actionsExecuted,
      lastActionId: this.lastActionId,
      running: this.running,
    };
  }

  start(): void {
    this.stop();
    if (!this.config.enabled) {
      this.logger.info('[Choreography] Disabled by configuration.');
      return;
    }
    this.epoch += 1;
    this.running = true;
    // Randomize initial energy phase via the bot's own seeded PRNG so sisters don't move in lockstep
    const phases: EnergyPhase[] = ['active', 'cruise', 'observe', 'rest'];
    this.energyPhase = phases[Math.floor(this.rng() * phases.length) % phases.length];
    this.phaseTickCount = Math.floor(this.rng() * 4);
    this.applyPhaseSpeed();
    const myEpoch = this.epoch;
    this.logger.info(
      `[Choreography] Started physics-only engine (${CHOREOGRAPHY_CATALOG.length} catalog actions, phase=${this.energyPhase}, spectatorOnly=${this.config.spectatorOnly})`,
    );
    this.scheduleNext(myEpoch);
  }

  stop(): void {
    this.epoch += 1;
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.adapter.stopNavigation?.();
    this.adapter.clearControlStates();
  }

  private applyPhaseSpeed(overrideMult?: number): void {
    const base = this.config.preferredSpeedMultiplier ?? 1.0;
    const phaseFactor =
      overrideMult ??
      (this.energyPhase === 'active'
        ? 1.25
        : this.energyPhase === 'observe'
          ? 0.65
          : this.energyPhase === 'rest'
            ? 0.45
            : 1.0);
    this.adapter.setSpectatorSpeedMultiplier?.(base * phaseFactor);
  }

  private transitionEnergyPhase(): void {
    if (!this.config.adaptiveEnergy) return;
    this.phaseTickCount += 1;
    const threshold = 4 + Math.floor(this.rng() * 5);
    if (this.phaseTickCount < threshold) return;
    this.phaseTickCount = 0;
    const roll = this.rng();
    let acc = 0;
    for (const [nextPhase, prob] of this.phaseTransitions[this.energyPhase]) {
      acc += prob;
      if (roll <= acc) {
        if (nextPhase !== this.energyPhase) {
          this.logger.debug(`[Choreography] Energy phase ${this.energyPhase} -> ${nextPhase}`);
          this.energyPhase = nextPhase;
          this.applyPhaseSpeed();
        }
        return;
      }
    }
  }

  /**
   * Select the next valid action using geofence awareness, mode gating, player proximity,
   * energy-phase weighting, personality category biases, and recent-action cooldown memory.
   */
  selectNextAction(): ChoreographyAction {
    const pos = this.adapter.getPosition();
    if (pos) {
      const fence = this.geofence.evaluate(pos);
      if (fence?.needsSteerBack) {
        const recenter = ACTION_BY_ID.get('util_geofence_recenter');
        if (recenter) return recenter;
      }
    }

    const mode = this.adapter.getGameMode();
    const isSpectator = this.config.spectatorOnly || mode === 'spectator' || mode === 'unknown';
    const hasNearbyPlayers = this.getNearbyPlayers().length > 0;

    const candidates = CHOREOGRAPHY_CATALOG.filter((action) => {
      if (!this.enabledCategorySet.has(action.category)) return false;
      if (isSpectator && action.mode === 'surface') return false;
      if (action.requiresPlayers && !hasNearbyPlayers) return false;
      return true;
    });

    const pool = candidates.length > 0 ? candidates : [ACTION_BY_ID.get('calm_brief_pause') ?? CHOREOGRAPHY_CATALOG[0]];

    // Filter out recently used IDs unless doing so empties the pool
    const nonRecent = pool.filter((a) => !this.recentActionIds.includes(a.id));
    const effectivePool = nonRecent.length > 0 ? nonRecent : pool;

    let totalWeight = 0;
    const weights = effectivePool.map((action) => {
      let w = action.weight;
      const personalityBias = this.config.categoryWeights?.[action.category];
      if (personalityBias !== undefined) w *= personalityBias;
      if (hasNearbyPlayers && action.category === 'social') w *= 2.5;
      switch (this.energyPhase) {
        case 'active':
          if (action.category === 'aerial' || action.category === 'orbital' || action.category === 'cinematic')
            w *= 1.6;
          if (action.category === 'calm') w *= 0.4;
          break;
        case 'observe':
          if (action.category === 'gaze' || action.category === 'environment' || action.category === 'social') w *= 1.8;
          break;
        case 'rest':
          if (action.category === 'calm') w *= 2.6;
          if (action.category === 'orbital' || action.category === 'sequence') w *= 0.4;
          break;
        case 'cruise':
          break;
      }
      totalWeight += w;
      return w;
    });

    let pick = this.rng() * totalWeight;
    for (let i = 0; i < effectivePool.length; i++) {
      pick -= weights[i];
      if (pick <= 0) return effectivePool[i];
    }
    return effectivePool[0];
  }

  private getNearbyPlayers() {
    return this.adapter.getPlayers().filter((p) => p.distance !== null && p.distance <= this.config.playerScanRadius);
  }

  private buildContext(capturedEpoch: number): ExecutionContext {
    const isAlive = () => this.running && this.epoch === capturedEpoch && this.adapter.isConnected();

    const sleep = (ms: number) =>
      new Promise<boolean>((resolve) => {
        if (!isAlive() || ms <= 0) {
          resolve(isAlive());
          return;
        }
        const t = setTimeout(() => resolve(isAlive()), ms);
        t.unref?.();
      });

    const smoothLookTo = async (
      targetYaw: number,
      targetPitch: number,
      durationMs: number,
      easing: EasingName = 'quintic',
    ): Promise<void> => {
      const start = this.adapter.getOrientation();
      if (!start || !isAlive()) return;
      const dYaw = shortestAngleDelta(start.yaw, wrapAngleRad(targetYaw));
      const clampedPitch = clampPitchRad(targetPitch, this.config.pitchMinDeg, this.config.pitchMaxDeg);
      const dPitch = clampedPitch - start.pitch;
      const maxStepRad = (this.config.maxTurnDegPerTick * Math.PI) / 180;
      const stepMs = 50;
      const steps = Math.max(1, Math.round(Math.max(stepMs, durationMs) / stepMs));
      let curYaw = start.yaw;
      let curPitch = start.pitch;

      for (let i = 1; i <= steps && isAlive(); i++) {
        const progress = easeProgress(i / steps, easing);
        const desiredYaw = start.yaw + dYaw * progress;
        const desiredPitch = start.pitch + dPitch * progress;

        const rawStepYaw = Math.max(-maxStepRad, Math.min(maxStepRad, shortestAngleDelta(curYaw, desiredYaw)));
        const rawStepPitch = Math.max(-maxStepRad, Math.min(maxStepRad, desiredPitch - curPitch));

        const qYaw = quantizeAngleDelta(rawStepYaw, this.config.mouseSensitivity);
        const qPitch = quantizeAngleDelta(rawStepPitch, this.config.mouseSensitivity);

        curYaw = wrapAngleRad(curYaw + qYaw);
        curPitch = clampPitchRad(curPitch + qPitch, this.config.pitchMinDeg, this.config.pitchMaxDeg);

        await this.adapter.setLook(curYaw, curPitch);
        if (i < steps && !(await sleep(stepMs))) break;
      }
    };

    const ctx: ExecutionContext = {
      rng: this.rng,
      isAlive,
      getPosition: () => this.adapter.getPosition(),
      getOrientation: () => this.adapter.getOrientation(),
      getGameMode: () => this.adapter.getGameMode(),
      getNearbyPlayers: () => this.getNearbyPlayers(),
      getAnchor: () => this.geofence.getAnchor(),
      pickWaypoint: (selector) => {
        if (selector === 'next') return this.geofence.getNextWaypoint();
        if (selector === 'random') return this.geofence.getRandomWaypoint(this.rng);
        const pos = this.adapter.getPosition();
        return pos ? this.geofence.getNearestWaypoint(pos) : this.geofence.getNextWaypoint();
      },
      setControls: (controls: ControlKey[], active: boolean) => {
        for (const c of controls) this.adapter.setControlState(c, active);
      },
      clearControls: () => this.adapter.clearControlStates(),
      smoothLookTo,
      sleep,
      isBlockSolid: this.adapter.isBlockSolid ? (pos) => this.adapter.isBlockSolid!(pos) : undefined,
      navigateGround: this.adapter.navigateGround
        ? (target, range, timeoutMs) => this.adapter.navigateGround!(target, { range, timeoutMs })
        : undefined,
      stopNavigation: this.adapter.stopNavigation ? () => this.adapter.stopNavigation!() : undefined,
      setSpeedMultiplier: this.adapter.setSpectatorSpeedMultiplier
        ? (mult) => this.adapter.setSpectatorSpeedMultiplier!(mult)
        : undefined,
      pathfindingOptions: this.config.pathfinding,
      swingArm: this.adapter.swingArm ? () => this.adapter.swingArm?.() : undefined,
      cycleHotbar: this.adapter.cycleHotbar ? (slot) => this.adapter.cycleHotbar?.(slot) : undefined,
      requestSpectatorCheck: this.onSpectatorCheck,
      pitchMinDeg: this.config.pitchMinDeg,
      pitchMaxDeg: this.config.pitchMaxDeg,
      mouseSensitivity: this.config.mouseSensitivity,
      executeById: async (id: string, depth: number) => {
        const sub = ACTION_BY_ID.get(id);
        if (sub && isAlive()) {
          await executeChoreographyAction(sub, ctx, depth);
        }
      },
    };
    return ctx;
  }

  private scheduleNext(capturedEpoch: number): void {
    if (!this.running || this.epoch !== capturedEpoch) return;
    const baseScale = this.config.intervalScale ?? 1.0;
    const scale =
      baseScale *
      (this.energyPhase === 'active'
        ? 0.7
        : this.energyPhase === 'rest'
          ? 1.7
          : this.energyPhase === 'observe'
            ? 1.25
            : 1.0);

    const minMs = Math.max(300, Math.round(this.config.minIntervalMs * scale));
    const maxMs = Math.max(minMs + 100, Math.round(this.config.maxIntervalMs * scale));
    const delayMs = sampleNaturalDelay(minMs, maxMs, this.rng);

    this.timer = setTimeout(async () => {
      this.timer = null;
      if (!this.running || this.epoch !== capturedEpoch || !this.adapter.isConnected()) return;

      this.transitionEnergyPhase();
      const ctx = this.buildContext(capturedEpoch);
      const directive = this.config.getFormationDirective?.() ?? null;
      const pos = this.adapter.getPosition();

      // When a sister formation directive is active and bot is still far from its assigned spot,
      // navigate there using real 3D A* / ground pathfinding (never teleporting).
      if (directive && pos) {
        const dist = Math.hypot(directive.target.x - pos.x, directive.target.y - pos.y, directive.target.z - pos.z);
        if (dist > directive.stopRadius) {
          this.lastActionId = `formation_${directive.mode}`;
          this.applyPhaseSpeed(directive.mode === 'rendezvous' ? 1.35 : 1.05);
          this.logger.debug(
            `[Choreography] Steering (${directive.mode}) toward ${directive.label} (${dist.toFixed(1)}m away)`,
          );
          try {
            await steerTowardPoint(ctx, directive.target, 5500, directive.stopRadius);
            this.actionsExecuted += 1;
            this.config.onActionOutcome?.(true);
          } catch (err) {
            this.logger.warn(`[Choreography] Formation steer error: ${(err as Error).message}`);
            this.config.onActionOutcome?.(false, err);
            this.adapter.clearControlStates();
          } finally {
            this.applyPhaseSpeed();
          }
          if (this.running && this.epoch === capturedEpoch) {
            this.scheduleNext(capturedEpoch);
          }
          return;
        }
      }

      const action = this.selectNextAction();
      this.lastActionId = action.id;
      this.recentActionIds.push(action.id);
      if (this.recentActionIds.length > this.config.repeatCooldownCount) {
        this.recentActionIds.shift();
      }

      this.logger.debug(`[Choreography] [${this.energyPhase}] ${action.id} (${action.category})`);

      try {
        await executeChoreographyAction(action, ctx);
        this.actionsExecuted += 1;
        this.config.onActionOutcome?.(true);
      } catch (err) {
        this.logger.warn(`[Choreography] Action ${action.id} error: ${(err as Error).message}`);
        this.config.onActionOutcome?.(false, err);
        this.adapter.clearControlStates();
      }

      if (this.running && this.epoch === capturedEpoch) {
        this.scheduleNext(capturedEpoch);
      }
    }, delayMs);
    this.timer.unref?.();
  }
}
