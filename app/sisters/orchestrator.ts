import crypto from 'node:crypto';
import fs from 'node:fs';
import type { Logger } from 'winston';
import type { PlatformAdapter } from '../adapters/types.js';
import { createSeededRng } from '../choreography/math.js';
import type { AdaConfig } from '../config/schema.js';
import { DiscordNotifier } from '../integrations/discord.js';
import { AuditChain } from '../security/audit.js';
import {
  buildSeededPairAffinities,
  evaluateMultiDayAvailability,
  getPairAffinity,
  pickSceneDuration,
} from './availability.js';
import { BotInstance } from './botInstance.js';
import { FormationCoordinator } from './formation.js';
import { PrivateChatCoordinator } from './privateChat.js';
import { buildAdaProfile, buildSisterProfile } from './profiles.js';
import type {
  PresenceScene,
  SessionDurationBand,
  SisterAvailabilitySnapshot,
  SisterProfile,
  SistersOrchestratorStatus,
} from './types.js';

export interface SistersOrchestratorOptions {
  config: AdaConfig;
  logger: Logger;
  /** Optional adapter factory for unit testing with mock adapters. */
  adapterFactory?: (profile: SisterProfile) => PlatformAdapter;
}

const MS_PER_MIN = 60_000;

/**
 * Multi-bot Sisters Orchestrator managing Ada (24/7 primary) + Eve, Natasha, Clara, and Alga.
 *
 * Core Invariants:
 * 1. NEVER more than 2 sister bots active simultaneously (`maxActiveSisters <= 2`).
 * 2. Varied seeded scenes (`ada_only`, `ada_plus_one`, `ada_plus_two`, `one_sister`, `two_sisters`)
 *    with mixed-scale durations (quick check-ins, medium sessions, and 2–3 hour hangouts).
 * 3. Seeded multi-day sister breaks: up to `absenceMaxSimultaneous` sister takes 1–3.5 days off
 *    while the remaining sisters keep rotating (always keeping >= 2 eligible for coverage).
 * 4. Always keeps at least ONE bot online, EXCEPT during rare 4–5 second all-bots-leave gaps.
 * 5. If Ada unexpectedly disconnects for a NON-moderation reason, a sister joins as replacement.
 *    If disconnected by a moderation action (ban, whitelist, mod/admin kick, auth failure), NO replacement joins.
 * 6. Before ANY bot leaves (and strictly before the last bot leaves in an empty gap or SIGTERM shutdown),
 *    `/tick unfreeze` is dispatched while the socket is still writable and flushed before disconnect.
 * 7. Spatial variety (`together` / `apart` / `rendezvous`) driven purely by real pathfinding & physics.
 * 8. Private messages ONLY (`/msg` / `/tell` / `/w`) between online Ada + sister bots.
 */
export class SistersOrchestrator {
  readonly seed: number;
  private readonly rng: () => number;
  private readonly logger: Logger;
  private readonly audit: AuditChain | null;
  private readonly discord: DiscordNotifier;
  private readonly formation: FormationCoordinator;
  private readonly privateChat: PrivateChatCoordinator;
  private readonly ada: BotInstance;
  private readonly sisters = new Map<string, BotInstance>();
  private readonly allBots = new Map<string, BotInstance>();
  private readonly maxActiveSisters: number;
  private readonly pairAffinities: Map<string, number>;

  private currentScene: PresenceScene = 'ada_only';
  private currentSessionBand: SessionDurationBand = 'medium';
  private nextSceneChangeAt: number | null = null;
  private started = false;
  private shuttingDown = false;
  private inEmptyGap = false;
  private emptyGapsCompleted = 0;
  private nonModerationReplacements = 0;

  private sceneTimer: NodeJS.Timeout | null = null;
  private emptyGapScheduleTimer: NodeJS.Timeout | null = null;
  private emptyGapResumeTimer: NodeJS.Timeout | null = null;
  private replacementTimer: NodeJS.Timeout | null = null;
  private adaRetryTimer: NodeJS.Timeout | null = null;
  private adaRetryAttempts = 0;
  private readonly sisterRetryAttempts = new Map<string, number>();
  private readonly sisterRecoveryTimers = new Map<string, NodeJS.Timeout>();
  private readonly retryResetTimers = new Map<string, NodeJS.Timeout>();

  constructor(private readonly options: SistersOrchestratorOptions) {
    const cfg = options.config;
    const sCfg = cfg.sisters;
    this.logger = options.logger;

    // Generate & log a reproducible 32-bit random seed if none was configured
    this.seed = sCfg.seed !== null ? sCfg.seed >>> 0 : crypto.randomBytes(4).readUInt32BE(0);
    this.rng = createSeededRng(this.seed);
    this.maxActiveSisters = Math.min(2, Math.max(1, sCfg.maxActiveSisters));
    this.pairAffinities = buildSeededPairAffinities(
      this.seed,
      sCfg.roster.map((m) => m.name),
    );

    this.audit = cfg.security.auditEnabled ? new AuditChain(cfg.security.auditLogPath) : null;
    this.discord = new DiscordNotifier(cfg.integrations.discord, this.logger);

    const adaProfile = buildAdaProfile(cfg);
    const sisterProfiles = sCfg.roster.map((m) => buildSisterProfile(m, cfg));
    const allUsernames = [adaProfile.identity.username, ...sisterProfiles.map((p) => p.identity.username)];

    this.formation = new FormationCoordinator(
      {
        intervalMinMs: sCfg.formationIntervalMinMs,
        intervalMaxMs: sCfg.formationIntervalMaxMs,
        rendezvousRadius: sCfg.rendezvousRadius,
        spreadMinDistance: sCfg.spreadMinDistance,
        geofenceRadiusXZ: cfg.world.geofence.radiusXZ,
      },
      this.rng,
      this.logger,
      () => {
        const onlineNames = this.getActiveBots().map((b) => b.getName());
        if (onlineNames.length >= 2) {
          const initiator = onlineNames[Math.floor(this.rng() * onlineNames.length) % onlineNames.length];
          void this.privateChat.triggerContextual(initiator, ['meetup'], true);
        }
      },
    );

    this.privateChat = new PrivateChatCoordinator(sCfg.privateChat, this.rng, this.logger, (event, actor, details) =>
      this.recordAudit(event, actor, details),
    );

    const createBot = (profile: SisterProfile, idx: number): BotInstance => {
      const botSeed = (this.seed ^ Math.imul(idx + 1, 0x9e3779b1)) >>> 0;
      const instance = new BotInstance({
        baseConfig: cfg,
        profile,
        logger: this.logger,
        adapter: options.adapterFactory?.(profile),
        seed: botSeed,
        ignoredUsernames: allUsernames,
        onAudit: (ev, actor, det) => this.recordAudit(ev, actor, det),
        getFormationDirective: () => {
          const active = this.getActiveBots().map((b) => ({
            name: b.getName(),
            position: b.adapter.getPosition(),
          }));
          return this.formation.getDirective(profile.name, profile.altitudeBias, active, this.getSharedAnchor());
        },
      });
      this.bindBotEvents(instance);
      this.allBots.set(profile.name, instance);
      this.privateChat.register({
        profile,
        isOnline: () => instance.isOnline(),
        getUsername: () => instance.getUsername(),
        whisper: (target, msg, cmd) => instance.whisper(target, msg, cmd),
        onWhisperOutcome: (ok, detail) => instance.health.recordWhisperResult(ok, detail),
      });
      return instance;
    };

    this.ada = createBot(adaProfile, 0);
    sisterProfiles.forEach((profile, i) => {
      this.sisters.set(profile.name, createBot(profile, i + 1));
    });
  }

  private recordAudit(event: string, actor: string, details: Record<string, unknown> = {}): void {
    if (!this.audit) return;
    try {
      this.audit.append(event, actor, details);
    } catch (err) {
      this.logger.warn(`[Audit] Failed to append entry: ${(err as Error).message}`);
    }
  }

  private getSharedAnchor() {
    for (const bot of this.allBots.values()) {
      const anchor = bot.geofence.getAnchor();
      if (anchor) return anchor;
    }
    return this.options.config.world.geofence.anchor;
  }

  private getActiveBots(): BotInstance[] {
    return [...this.allBots.values()].filter((b) => b.isOnline());
  }

  private getActiveOrConnectingSisters(): BotInstance[] {
    return [...this.sisters.values()].filter((b) => b.isConnectingOrOnline());
  }

  getSisterAvailability(now = Date.now()): SisterAvailabilitySnapshot[] {
    return evaluateMultiDayAvailability(
      this.seed,
      this.options.config.sisters.roster,
      this.options.config.sisters,
      now,
    );
  }

  private isSisterAway(name: string, now = Date.now()): boolean {
    const entry = this.getSisterAvailability(now).find((a) => a.name === name);
    return entry ? !entry.available : false;
  }

  private getAvailableSisters(options?: { includeAwayIfEmpty?: boolean; now?: number }): BotInstance[] {
    const now = options?.now ?? Date.now();
    const availMap = new Map(this.getSisterAvailability(now).map((a) => [a.name, a.available]));
    const notBlocked = [...this.sisters.values()].filter(
      (b) => !b.isConnectingOrOnline() && !b.isBlockedByModeration(),
    );
    const activeEligible = notBlocked.filter((b) => availMap.get(b.getName()) !== false);
    if (activeEligible.length > 0 || !options?.includeAwayIfEmpty) {
      return activeEligible;
    }
    return notBlocked;
  }

  private pickWeightedSisters(
    pool: BotInstance[],
    count: number,
    existingPeers: BotInstance[] = this.getActiveOrConnectingSisters(),
  ): BotInstance[] {
    const remaining = [...pool];
    const picked: BotInstance[] = [];
    const target = Math.min(count, remaining.length);
    while (picked.length < target && remaining.length > 0) {
      const peers = [...existingPeers, ...picked];
      const weights = remaining.map((b) => {
        if (peers.length === 0) return b.profile.joinWeight;
        const avgAffinity =
          peers.reduce((sum, peer) => sum + getPairAffinity(this.pairAffinities, b.getName(), peer.getName()), 0) /
          peers.length;
        return Math.max(0.05, b.profile.joinWeight * avgAffinity);
      });
      const total = weights.reduce((sum, w) => sum + w, 0);
      let roll = this.rng() * total;
      let idx = 0;
      for (let i = 0; i < remaining.length; i++) {
        roll -= weights[i];
        if (roll <= 0) {
          idx = i;
          break;
        }
      }
      picked.push(remaining.splice(idx, 1)[0]);
    }
    return picked;
  }

  private computeRetryDelayMs(attempt: number, category: string): number {
    const lc = this.options.config.lifecycle;
    const exponent = Math.min(Math.max(1, attempt), 6);
    const exp = lc.reconnectBaseMs * 2 ** (exponent - 1);
    const categoryFloor =
      category === 'duplicate_login' ? 60_000 : category === 'idle_timeout' ? 90_000 : lc.reconnectMinMs;
    const bounded = Math.max(categoryFloor, Math.min(exp, lc.reconnectMaxMs));
    const jitterFactor = 1 + (this.rng() * 2 - 1) * lc.reconnectJitterRatio;
    return Math.max(lc.reconnectMinMs, Math.round(bounded * jitterFactor));
  }

  private getDesiredSisterCountForScene(scene: PresenceScene): number {
    switch (scene) {
      case 'ada_plus_one':
      case 'one_sister':
        return Math.min(2, this.maxActiveSisters, 1);
      case 'ada_plus_two':
      case 'two_sisters':
        return Math.min(2, this.maxActiveSisters, 2);
      case 'ada_only':
      case 'empty_gap':
      default:
        return 0;
    }
  }

  private scheduleRetryReset(bot: BotInstance): void {
    const key = bot.getName();
    const prev = this.retryResetTimers.get(key);
    if (prev) clearTimeout(prev);

    const timer = setTimeout(() => {
      this.retryResetTimers.delete(key);
      if (!bot.isOnline()) return;
      if (bot.profile.role === 'ada') {
        this.adaRetryAttempts = 0;
      } else {
        this.sisterRetryAttempts.delete(key);
      }
    }, this.options.config.lifecycle.stableResetMs);
    timer.unref?.();
    this.retryResetTimers.set(key, timer);
  }

  private cancelBotRetryTimer(bot: BotInstance): void {
    if (bot.profile.role === 'ada') {
      if (this.adaRetryTimer) {
        clearTimeout(this.adaRetryTimer);
        this.adaRetryTimer = null;
      }
      return;
    }
    const timer = this.sisterRecoveryTimers.get(bot.getName());
    if (timer) {
      clearTimeout(timer);
      this.sisterRecoveryTimers.delete(bot.getName());
    }
  }

  private bindBotEvents(bot: BotInstance): void {
    bot.events.on('online', (name) => {
      this.cancelBotRetryTimer(bot);
      this.scheduleRetryReset(bot);
      if (this.shuttingDown || this.inEmptyGap) return;
      const online = this.getActiveBots();
      if (online.length >= 2 && this.rng() < 0.7) {
        void this.privateChat.triggerContextual(name, ['greetings'], true);
      }
    });

    bot.events.on('whisper', (toBotName, fromUsername, message) => {
      if (this.shuttingDown || this.inEmptyGap) return;
      void this.privateChat.handleIncomingWhisper(toBotName, fromUsername, message);
    });

    bot.events.on('moderationDisconnect', (name, category, reason) => {
      this.cancelBotRetryTimer(bot);
      this.logger.warn(
        `[Sisters] ${name} disconnected due to moderation (${category}: ${reason}). No replacement will join.`,
      );
      void this.discord.send({
        title: `${name} Moderation Disconnect`,
        description: `Category: \`${category}\` — replacement suppressed.`,
        color: 0xf85149,
      });
    });

    bot.events.on('unexpectedDisconnect', (name, category, reason) => {
      if (this.shuttingDown || this.inEmptyGap) return;
      this.logger.info(`[Sisters] ${name} dropped unexpectedly (${category}: ${reason}).`);
      const lc = this.options.config.lifecycle;
      const pendingReset = this.retryResetTimers.get(name);
      if (pendingReset) {
        clearTimeout(pendingReset);
        this.retryResetTimers.delete(name);
      }

      if (bot.profile.role === 'ada') {
        // Non-moderation unexpected Ada disconnect -> let a sister join as replacement!
        this.scheduleAdaReplacement(category);
        // Also autorejoin Ada with exponential backoff + jitter since Ada is intended to be 24/7
        if (this.options.config.sisters.keepAda24x7 && lc.autoReconnect && !this.ada.isBlockedByModeration()) {
          this.adaRetryAttempts += 1;
          if (lc.maxConsecutiveFailures > 0 && this.adaRetryAttempts > lc.maxConsecutiveFailures) {
            this.logger.warn(
              `[Sisters] Ada reached maxConsecutiveFailures (${lc.maxConsecutiveFailures}); pausing Ada auto-rejoin.`,
            );
            return;
          }
          if (this.adaRetryTimer) clearTimeout(this.adaRetryTimer);
          const delay = this.computeRetryDelayMs(this.adaRetryAttempts, category);
          this.logger.info(
            `[Sisters] Scheduling Ada auto-rejoin in ${(delay / 1000).toFixed(1)}s (attempt ${this.adaRetryAttempts}, category=${category}).`,
          );
          this.adaRetryTimer = setTimeout(() => {
            this.adaRetryTimer = null;
            if (
              !this.shuttingDown &&
              !this.inEmptyGap &&
              !this.ada.isConnectingOrOnline() &&
              !this.ada.isBlockedByModeration()
            ) {
              void this.ada.connect();
            }
          }, delay);
          this.adaRetryTimer.unref?.();
        }
      } else {
        const attempts = (this.sisterRetryAttempts.get(name) ?? 0) + 1;
        this.sisterRetryAttempts.set(name, attempts);
        if (this.getActiveBots().length === 0 && !this.ada.isConnectingOrOnline()) {
          // Never leave the server completely empty outside the intentional 4–5s gap
          this.scheduleAdaReplacement(category);
        } else if (lc.autoReconnect) {
          this.scheduleSisterRecovery(bot, category, attempts);
        }
      }
    });
  }

  private scheduleSisterRecovery(dropped: BotInstance, category: string, attempts: number): void {
    if (this.shuttingDown || this.inEmptyGap) return;
    const desiredSisters = this.getDesiredSisterCountForScene(this.currentScene);
    if (this.getActiveOrConnectingSisters().length >= desiredSisters) return;

    const name = dropped.getName();
    this.cancelBotRetryTimer(dropped);

    const lc = this.options.config.lifecycle;
    const canRetrySame =
      !dropped.isBlockedByModeration() && (lc.maxConsecutiveFailures === 0 || attempts <= lc.maxConsecutiveFailures);
    const delay = this.computeRetryDelayMs(attempts, category);

    this.logger.info(
      `[Sisters] Scheduling sister recovery for ${name} in ${(delay / 1000).toFixed(1)}s (attempt ${attempts}, retrySame=${canRetrySame}).`,
    );
    const timer = setTimeout(() => {
      this.sisterRecoveryTimers.delete(name);
      if (this.shuttingDown || this.inEmptyGap) return;
      const target = this.getDesiredSisterCountForScene(this.currentScene);
      if (this.getActiveOrConnectingSisters().length >= Math.min(this.maxActiveSisters, target)) return;

      if (canRetrySame && !dropped.isConnectingOrOnline() && !dropped.isBlockedByModeration()) {
        this.recordAudit('sister_autorejoin', name, { attempt: attempts, reason: category });
        void dropped.connect();
        return;
      }

      const [replacement] = this.pickWeightedSisters(this.getAvailableSisters(), 1);
      if (replacement) {
        this.recordAudit('sister_replacement', replacement.getName(), {
          replaced: name,
          reason: category,
        });
        void replacement.connect();
      }
    }, delay);
    timer.unref?.();
    this.sisterRecoveryTimers.set(name, timer);
  }

  private scheduleAdaReplacement(category: string): void {
    if (this.shuttingDown || this.inEmptyGap) return;
    if (this.replacementTimer) return;

    const activeSisters = this.getActiveOrConnectingSisters();
    if (activeSisters.length >= 1) {
      this.logger.info(
        `[Sisters] Ada dropped (${category}); sister(s) already active (${activeSisters.map((s) => s.getName()).join(', ')}).`,
      );
      return;
    }

    const candidates = this.getAvailableSisters({ includeAwayIfEmpty: true });
    if (candidates.length === 0) return;

    const delayMs = this.options.config.sisters.adaReplacementDelayMs;
    this.logger.info(
      `[Sisters] Ada unexpectedly disconnected (${category}); bringing in a sister replacement in ${(delayMs / 1000).toFixed(1)}s.`,
    );

    this.replacementTimer = setTimeout(() => {
      this.replacementTimer = null;
      if (this.shuttingDown || this.inEmptyGap) return;
      if (this.getActiveOrConnectingSisters().length >= this.maxActiveSisters) return;
      const available = this.getAvailableSisters({ includeAwayIfEmpty: true });
      const [sub] = this.pickWeightedSisters(available, 1);
      if (!sub) return;
      this.nonModerationReplacements += 1;
      this.currentScene = this.ada.isConnectingOrOnline() ? 'ada_plus_one' : 'one_sister';
      this.recordAudit('ada_replacement', sub.getName(), { reason: category });
      this.logger.info(`[Sisters] ${sub.getName()} joining as Ada's replacement.`);
      void sub.connect();
    }, delayMs);
    this.replacementTimer.unref?.();
  }

  /**
   * Select the next presence scene honoring the 24/7 Ada bias, hard cap of 2 active sisters,
   * seeded multi-day absences, gentle momentum (fewer immediate identical rerolls),
   * and ensuring at least 1 bot stays online.
   */
  chooseNextScene(): PresenceScene {
    const sCfg = this.options.config.sisters;
    const adaAllowed = !this.ada.isBlockedByModeration();
    const availMap = new Map(this.getSisterAvailability().map((a) => [a.name, a.available]));
    const availableCount = [...this.sisters.values()].filter(
      (s) => !s.isBlockedByModeration() && availMap.get(s.getName()) !== false,
    ).length;
    const canHaveTwo = this.maxActiveSisters >= 2 && availableCount >= 2;
    const canHaveOne = availableCount >= 1;

    const weighted: Array<[PresenceScene, number]> = [];
    if (adaAllowed) {
      weighted.push(['ada_only', sCfg.keepAda24x7 ? 24 : 15]);
      if (canHaveOne) weighted.push(['ada_plus_one', sCfg.keepAda24x7 ? 32 : 22]);
      if (canHaveTwo) weighted.push(['ada_plus_two', sCfg.keepAda24x7 ? 22 : 18]);
    }
    if (sCfg.adaBreakEnabled || !adaAllowed) {
      if (canHaveOne) weighted.push(['one_sister', adaAllowed ? 12 : 50]);
      if (canHaveTwo) weighted.push(['two_sisters', adaAllowed ? 10 : 50]);
    }

    if (weighted.length === 0) return 'ada_only';
    // Gentle human momentum: avoid repeating the exact same scene back-to-back too often
    const adjusted =
      weighted.length > 1
        ? weighted.map<[PresenceScene, number]>(([scene, w]) => [scene, scene === this.currentScene ? w * 0.65 : w])
        : weighted;
    const total = adjusted.reduce((acc, [, w]) => acc + w, 0);
    let roll = this.rng() * total;
    for (const [scene, w] of adjusted) {
      roll -= w;
      if (roll <= 0) return scene;
    }
    return adjusted[0][0];
  }

  /**
   * Transition smoothly into the target presence scene while keeping at least one bot
   * online during handoffs (join newcomers BEFORE removing departing bots).
   */
  async applyScene(scene: PresenceScene): Promise<void> {
    if (this.shuttingDown || this.inEmptyGap) return;
    this.currentScene = scene;

    let wantAda = false;
    let desiredSisters = 0;
    switch (scene) {
      case 'ada_only':
        wantAda = true;
        desiredSisters = 0;
        break;
      case 'ada_plus_one':
        wantAda = true;
        desiredSisters = 1;
        break;
      case 'ada_plus_two':
        wantAda = true;
        desiredSisters = 2;
        break;
      case 'one_sister':
        wantAda = false;
        desiredSisters = 1;
        break;
      case 'two_sisters':
        wantAda = false;
        desiredSisters = 2;
        break;
      case 'empty_gap':
        await this.runEmptyGap();
        return;
    }

    // Hard invariant: never exceed 2 sister bots active simultaneously
    desiredSisters = Math.min(2, this.maxActiveSisters, desiredSisters);

    if (this.ada.isBlockedByModeration() && wantAda) {
      wantAda = false;
      desiredSisters = Math.max(1, desiredSisters);
    }

    const activeSisters = this.getActiveOrConnectingSisters();
    const toJoin: BotInstance[] = [];
    const toLeave: BotInstance[] = [];

    if (wantAda && !this.ada.isConnectingOrOnline() && !this.ada.isBlockedByModeration()) {
      toJoin.push(this.ada);
    }
    if (!wantAda && this.ada.isConnectingOrOnline()) {
      toLeave.push(this.ada);
    }

    // Smoothly retire any active sister who entered a seeded multi-day break
    const stayingActive: BotInstance[] = [];
    for (const s of activeSisters) {
      if (this.isSisterAway(s.getName())) {
        toLeave.push(s);
      } else {
        stayingActive.push(s);
      }
    }

    if (stayingActive.length < desiredSisters) {
      const needed = desiredSisters - stayingActive.length;
      const picked = this.pickWeightedSisters(
        this.getAvailableSisters({ includeAwayIfEmpty: !wantAda && stayingActive.length === 0 }),
        needed,
        stayingActive,
      );
      toJoin.push(...picked);
    } else if (stayingActive.length > desiredSisters) {
      const excess = stayingActive.length - desiredSisters;
      const shuffled = [...stayingActive].sort(() => this.rng() - 0.5);
      toLeave.push(...shuffled.slice(0, excess));
    }

    // Always connect incoming bots FIRST so nobody leaves the server empty during rotation
    for (const bot of toJoin) {
      if (this.shuttingDown || this.inEmptyGap) return;
      await bot.connect();
    }

    // Send brief casual private goodbye before voluntary leaves if another bot stays online
    for (const bot of toLeave) {
      if (this.shuttingDown) return;
      const remainingOnline = this.getActiveBots().filter((b) => b.getName() !== bot.getName()).length;
      if (remainingOnline >= 1 && this.rng() < 0.65) {
        void this.privateChat.triggerFarewellFromLeavingBot(bot.getName());
      }
      await bot.leaveVoluntarily(`scene_${scene}`, {
        forceUnfreeze: remainingOnline === 0 || this.options.config.world.tickFreeze.forceUnfreezeBeforeDisconnect,
      });
    }

    this.logger.info(
      `[Sisters] Scene -> ${scene} (active=${
        this.getActiveBots()
          .map((b) => b.getName())
          .join(', ') || 'none'
      })`,
    );
    this.recordAudit('scene_change', 'SistersOrchestrator', {
      scene,
      active: this.getActiveBots().map((b) => b.getName()),
    });
  }

  /**
   * Intentional brief 4–5 second gap where all bots unfreeze ticks, disconnect, pause, and rejoin.
   */
  async runEmptyGap(): Promise<void> {
    if (this.shuttingDown || this.inEmptyGap) return;
    const sCfg = this.options.config.sisters;
    const span = Math.max(0, sCfg.emptyGapMaxMs - sCfg.emptyGapMinMs);
    const gapMs = sCfg.emptyGapMinMs + Math.round(this.rng() * span);

    this.inEmptyGap = true;
    this.currentScene = 'empty_gap';
    if (this.sceneTimer) {
      clearTimeout(this.sceneTimer);
      this.sceneTimer = null;
    }

    this.logger.info(
      `[Sisters] Entering brief all-bots-leave gap (${(gapMs / 1000).toFixed(1)}s); unfreezing before exit.`,
    );
    this.recordAudit('empty_gap_start', 'SistersOrchestrator', { gapMs });

    await this.unfreezeAndDisconnectAll('empty_gap');

    await new Promise<void>((resolve) => {
      this.emptyGapResumeTimer = setTimeout(() => {
        this.emptyGapResumeTimer = null;
        resolve();
      }, gapMs);
      this.emptyGapResumeTimer.unref?.();
    });

    if (this.shuttingDown) return;
    this.inEmptyGap = false;
    this.emptyGapsCompleted += 1;
    this.recordAudit('empty_gap_end', 'SistersOrchestrator', { completed: this.emptyGapsCompleted });

    const nextScene = this.chooseNextScene();
    await this.applyScene(nextScene);
    this.scheduleNextScene();
    this.scheduleNextEmptyGap();
  }

  /**
   * Force `/tick unfreeze` on a connected Java bot BEFORE disconnecting ALL active bots.
   * Safe for SIGTERM, SIGINT, SIGHUP, and empty-gap transitions.
   */
  async unfreezeAndDisconnectAll(reason: string): Promise<void> {
    const active = [...this.allBots.values()].filter((b) => b.isConnectingOrOnline() || b.adapter.isConnected());
    if (active.length === 0) return;

    // Step 1: Unfreeze using the first connected Java bot while everyone is still online & writable
    const javaConnected = active.find((b) => b.adapter.supportsTickCommand && b.adapter.isConnected());
    let unfroze = false;
    if (javaConnected) {
      unfroze = await javaConnected.tickController.prepareForDisconnect({
        force: this.options.config.world.tickFreeze.forceUnfreezeBeforeDisconnect,
        reason,
      });
    }

    // Step 2: Disconnect every bot cleanly (skipping duplicate unfreeze if already flushed)
    await Promise.allSettled(
      active.map((bot) =>
        bot.leaveVoluntarily(reason, {
          skipUnfreeze: unfroze || bot === javaConnected,
        }),
      ),
    );
  }

  private scheduleNextScene(): void {
    if (this.shuttingDown || this.inEmptyGap) return;
    if (this.sceneTimer) clearTimeout(this.sceneTimer);
    const sCfg = this.options.config.sisters;
    const activeSisters = this.getActiveOrConnectingSisters();
    const avgStayMultiplier =
      activeSisters.length > 0
        ? activeSisters.reduce((sum, s) => sum + s.profile.stayDurationMultiplier, 0) / activeSisters.length
        : 1.0;

    const { durationMs, band } = pickSceneDuration(this.currentScene, sCfg, avgStayMultiplier, this.rng);
    this.currentSessionBand = band;
    this.nextSceneChangeAt = Date.now() + durationMs;

    this.logger.info(
      `[Sisters] Next scene rotation in ${(durationMs / MS_PER_MIN).toFixed(1)}m (scene=${this.currentScene}, band=${band}, stayScale=${avgStayMultiplier.toFixed(2)})`,
    );

    this.sceneTimer = setTimeout(() => {
      this.sceneTimer = null;
      this.nextSceneChangeAt = null;
      if (this.shuttingDown || this.inEmptyGap) return;
      void this.applyScene(this.chooseNextScene()).finally(() => {
        if (!this.shuttingDown && !this.inEmptyGap) this.scheduleNextScene();
      });
    }, durationMs);
    this.sceneTimer.unref?.();
  }

  private scheduleNextEmptyGap(): void {
    if (this.shuttingDown || !this.options.config.sisters.emptyGapEnabled) return;
    if (this.emptyGapScheduleTimer) clearTimeout(this.emptyGapScheduleTimer);
    const sCfg = this.options.config.sisters;
    const minMs = Math.round(sCfg.emptyGapIntervalMinMinutes * MS_PER_MIN);
    const maxMs = Math.round(sCfg.emptyGapIntervalMaxMinutes * MS_PER_MIN);
    const delay = minMs + Math.round(this.rng() * Math.max(0, maxMs - minMs));

    this.emptyGapScheduleTimer = setTimeout(() => {
      this.emptyGapScheduleTimer = null;
      if (!this.shuttingDown) {
        void this.runEmptyGap();
      }
    }, delay);
    this.emptyGapScheduleTimer.unref?.();
  }

  private clearTimers(): void {
    for (const timer of [
      this.sceneTimer,
      this.emptyGapScheduleTimer,
      this.emptyGapResumeTimer,
      this.replacementTimer,
      this.adaRetryTimer,
    ]) {
      if (timer) clearTimeout(timer);
    }
    for (const timer of this.sisterRecoveryTimers.values()) {
      clearTimeout(timer);
    }
    for (const timer of this.retryResetTimers.values()) {
      clearTimeout(timer);
    }
    this.sisterRecoveryTimers.clear();
    this.retryResetTimers.clear();
    this.sceneTimer = null;
    this.nextSceneChangeAt = null;
    this.emptyGapScheduleTimer = null;
    this.emptyGapResumeTimer = null;
    this.replacementTimer = null;
    this.adaRetryTimer = null;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.shuttingDown = false;

    const avail = this.getSisterAvailability();
    const away = avail.filter((a) => !a.available).map((a) => `${a.name} (until ${a.awayUntil})`);
    this.logger.info(
      `[Sisters] Starting orchestrator (seed=${this.seed}, maxActiveSisters=${this.maxActiveSisters}, roster=${[...this.sisters.keys()].join(', ')}${away.length > 0 ? `, away=${away.join(', ')}` : ''})`,
    );
    this.recordAudit('sisters_start', 'SistersOrchestrator', {
      seed: this.seed,
      roster: [...this.sisters.keys()],
      maxActiveSisters: this.maxActiveSisters,
      away,
    });

    this.privateChat.start();

    // Start with Ada online (plus optional randomized sister scene after first cycle)
    await this.applyScene('ada_only');
    this.scheduleNextScene();
    this.scheduleNextEmptyGap();
  }

  async stop(reason = 'graceful_shutdown'): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.clearTimers();
    this.privateChat.stop();
    await this.unfreezeAndDisconnectAll(reason);
    this.recordAudit('sisters_stop', 'SistersOrchestrator', { reason });
    if (this.audit && this.options.config.security.auditAnchorToWebhook) {
      const sec = this.options.config.security;
      const priv = fs.existsSync(sec.rsaPrivateKeyPath) ? fs.readFileSync(sec.rsaPrivateKeyPath, 'utf8') : undefined;
      const pub = fs.existsSync(sec.rsaPublicKeyPath) ? fs.readFileSync(sec.rsaPublicKeyPath, 'utf8') : undefined;
      await this.discord.sendAuditAnchor(this.audit.createSignedCheckpoint(priv, pub));
    }
    await this.discord.send({
      title: 'Ada & Sisters Stopped',
      description: `Unfroze ticks & shut down cleanly (${reason})`,
      color: 0x8b949e,
    });
  }

  getStatus(): SistersOrchestratorStatus {
    const bots = [...this.allBots.values()].map((b) => b.getSnapshot());
    const activeBots = bots.filter((b) => b.connected);
    const activeSisterCount = activeBots.filter((b) => b.role === 'sister').length;
    const adaOnline = activeBots.some((b) => b.role === 'ada');

    let overallHealth: SistersOrchestratorStatus['overallHealth'] = 'healthy';
    if (activeBots.length === 0) {
      overallHealth = this.inEmptyGap ? 'connecting' : 'offline';
    } else if (activeBots.some((b) => b.health.status === 'unhealthy' || b.health.status === 'blocked_by_moderation')) {
      overallHealth = 'unhealthy';
    } else if (activeBots.some((b) => b.health.status !== 'healthy')) {
      overallHealth = 'degraded';
    }

    const allActiveBotsHealthy = activeBots.length > 0 && activeBots.every((b) => b.health.isActuallyWorking);

    return {
      enabled: true,
      seed: this.seed,
      scene: this.currentScene,
      sessionBand: this.currentSessionBand,
      nextSceneChangeAt: this.nextSceneChangeAt ? new Date(this.nextSceneChangeAt).toISOString() : null,
      formation: this.formation.getMode(),
      overallHealth,
      allActiveBotsHealthy,
      activeBotCount: activeBots.length,
      activeSisterCount,
      adaOnline,
      inEmptyGap: this.inEmptyGap,
      bots,
      sisterAvailability: this.getSisterAvailability(),
      privateMessagesSent: this.privateChat.getMessagesSent(),
      randomWordMessagesSent: this.privateChat.getRandomWordMessagesSent(),
      emptyGapsCompleted: this.emptyGapsCompleted,
      nonModerationReplacements: this.nonModerationReplacements,
    };
  }
}
