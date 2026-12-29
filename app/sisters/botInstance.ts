import type { Logger } from 'winston';
import { BedrockAdapter } from '../adapters/bedrockAdapter.js';
import { JavaAdapter } from '../adapters/javaAdapter.js';
import type { PlatformAdapter, WhisperCommand } from '../adapters/types.js';
import { ChoreographyEngine } from '../choreography/engine.js';
import type { FormationDirective } from '../choreography/types.js';
import type { AdaConfig } from '../config/schema.js';
import { isModerationDisconnect, type DisconnectCategory } from '../core/errors.js';
import { TypedEventEmitter } from '../core/eventBus.js';
import { BotHealthMonitor } from '../core/health.js';
import { LifecycleStateMachine } from '../core/lifecycle.js';
import { GeofenceManager } from '../world/geofence.js';
import { TickController } from '../world/tickController.js';
import type { BotRuntimeSnapshot, SisterProfile } from './types.js';

export interface BotInstanceEvents extends Record<string, (...args: never[]) => void> {
  online: (name: string) => void;
  unexpectedDisconnect: (name: string, category: DisconnectCategory, reason: string) => void;
  moderationDisconnect: (name: string, category: DisconnectCategory, reason: string) => void;
  voluntaryLeave: (name: string, reason: string) => void;
  whisper: (toBotName: string, from: string, message: string) => void;
}

export interface BotInstanceOptions {
  baseConfig: AdaConfig;
  profile: SisterProfile;
  logger: Logger;
  adapter?: PlatformAdapter;
  seed: number;
  ignoredUsernames: string[];
  onAudit?: (event: string, actor: string, details: Record<string, unknown>) => void;
  getFormationDirective?: () => FormationDirective | null;
}

/**
 * Isolated runtime controller for one Minecraft companion bot (Ada or a Sister: Eve, Natasha, Clara, Alga).
 *
 * Guarantees:
 * - Own adapter, lifecycle epoch state machine, zero-false-positive health monitor, geofence,
 *   tick controller, and seeded choreography engine.
 * - Distinguishes voluntary leave (scene rotation / 4–5s empty gap / SIGTERM) from unexpected drops
 *   and moderation disconnects (`banned`, `whitelist`, `moderation`, `auth_failed`).
 * - Sends `/tick unfreeze` and waits `unfreezeFlushMs` BEFORE closing the socket when leaving.
 */
export class BotInstance {
  readonly events = new TypedEventEmitter<BotInstanceEvents>();
  readonly profile: SisterProfile;
  readonly adapter: PlatformAdapter;
  readonly geofence: GeofenceManager;
  readonly tickController: TickController;
  readonly choreography: ChoreographyEngine;
  readonly lifecycle: LifecycleStateMachine;
  readonly health = new BotHealthMonitor();

  private readonly logger: Logger;
  private readonly baseConfig: AdaConfig;
  private readonly onAudit?: (event: string, actor: string, details: Record<string, unknown>) => void;

  private watchdogTimer: NodeJS.Timeout | null = null;
  private stableTimer: NodeJS.Timeout | null = null;
  private voluntaryExit = false;
  private blockedByModeration = false;

  constructor(options: BotInstanceOptions) {
    this.profile = options.profile;
    this.baseConfig = options.baseConfig;
    this.logger = options.logger;
    this.onAudit = options.onAudit;

    const edition = options.profile.identity.edition ?? options.baseConfig.bot.edition;
    this.adapter =
      options.adapter ??
      (edition === 'bedrock'
        ? new BedrockAdapter(options.baseConfig, options.logger, options.profile.identity)
        : new JavaAdapter(options.baseConfig, options.logger, options.profile.identity));

    this.lifecycle = new LifecycleStateMachine({
      autoReconnect: false, // Orchestrator owns reconnect & replacement decisions
      reconnectBaseMs: options.baseConfig.lifecycle.reconnectBaseMs,
      reconnectMinMs: options.baseConfig.lifecycle.reconnectMinMs,
      reconnectMaxMs: options.baseConfig.lifecycle.reconnectMaxMs,
      reconnectJitterRatio: options.baseConfig.lifecycle.reconnectJitterRatio,
      stableResetMs: options.baseConfig.lifecycle.stableResetMs,
      maxConsecutiveFailures: options.baseConfig.lifecycle.maxConsecutiveFailures,
    });

    this.geofence = new GeofenceManager(options.baseConfig.world.geofence, options.baseConfig.world.waypoints);

    this.tickController = new TickController(
      this.adapter,
      options.baseConfig.world.tickFreeze,
      options.logger,
      (event, details) => this.onAudit?.(event, this.profile.name, details),
    );
    this.tickController.setIgnoredUsernames(options.ignoredUsernames);

    this.choreography = new ChoreographyEngine(
      this.adapter,
      this.geofence,
      {
        ...options.baseConfig.choreography,
        seed: options.seed,
        spectatorOnly: options.baseConfig.bot.spectatorOnly,
        categoryWeights: options.profile.categoryWeights,
        energyTransitions: options.profile.energyTransitions,
        intervalScale: options.profile.intervalScale,
        preferredSpeedMultiplier: options.profile.preferredSpeedMultiplier,
        pathfinding: options.baseConfig.world.pathfinding,
        getFormationDirective: options.getFormationDirective,
        onActionOutcome: (ok, err) => {
          if (ok) this.health.recordActionSuccess();
          else this.health.recordActionFailure(err);
        },
      },
      options.logger,
      () => this.checkSpectatorMode(),
    );

    this.bindAdapterEvents();
  }

  getName(): string {
    return this.profile.name;
  }

  getUsername(): string {
    return this.adapter.getUsername?.() ?? this.profile.identity.username;
  }

  isOnline(): boolean {
    return this.lifecycle.getState() === 'online' && this.adapter.isConnected();
  }

  isConnectingOrOnline(): boolean {
    const st = this.lifecycle.getState();
    return st === 'connecting' || st === 'online';
  }

  isBlockedByModeration(): boolean {
    return this.blockedByModeration;
  }

  private bindAdapterEvents(): void {
    this.adapter.events.on('spawn', () => {
      this.clearTimers();
      this.voluntaryExit = false;
      this.lifecycle.markOnline();

      const pos = this.adapter.getPosition();
      this.health.recordSpawn(pos);
      if (pos) this.geofence.setSpawnIfUnset(pos);

      this.logger.info(
        `[${this.profile.name}] Spawned as ${this.getUsername()} (edition=${this.adapter.edition}, mode=${this.adapter.getGameMode()})`,
      );
      this.onAudit?.('spawn', this.profile.name, {
        role: this.profile.role,
        edition: this.adapter.edition,
        gameMode: this.adapter.getGameMode(),
      });

      this.stableTimer = setTimeout(() => {
        this.lifecycle.markStable();
      }, this.baseConfig.lifecycle.stableResetMs);
      this.stableTimer.unref?.();

      this.checkSpectatorMode();
      this.tickController.start();
      this.choreography.start();
      this.events.emit('online', this.profile.name);
    });

    this.adapter.events.on('physicsTick', () => {
      this.health.recordPhysicsTick(this.adapter.getPosition());
    });

    this.adapter.events.on('serverActivity', () => {
      this.health.recordServerActivity();
    });

    this.adapter.events.on('gameModeChanged', (mode) => {
      this.health.recordServerActivity();
      this.logger.info(`[${this.profile.name}] Game mode -> ${mode}`);
    });

    this.adapter.events.on('playerJoined', () => {
      this.health.recordServerActivity();
      this.tickController.evaluatePlayerCount();
    });

    this.adapter.events.on('playerLeft', () => {
      this.health.recordServerActivity();
      this.tickController.evaluatePlayerCount();
    });

    this.adapter.events.on('systemMessage', (msg) => {
      this.health.recordServerActivity();
      this.tickController.handleSystemMessage(msg);
    });

    this.adapter.events.on('whisper', (from, message) => {
      this.health.recordServerActivity();
      this.events.emit('whisper', this.profile.name, from, message);
    });

    this.adapter.events.on('error', (err) => {
      this.health.recordError('adapter', 'ADAPTER_ERROR', err.message, 'error', true);
      this.logger.warn(`[${this.profile.name}] Adapter error: ${err.message}`);
      this.handleUnexpectedDrop(err.message);
    });

    this.adapter.events.on('kicked', (reason) => {
      this.health.recordError('adapter', 'KICKED', reason, 'error', false);
      this.logger.warn(`[${this.profile.name}] Kicked: ${reason}`);
      this.handleUnexpectedDrop(reason);
    });

    this.adapter.events.on('end', (reason) => {
      this.health.recordDisconnect();
      if (this.voluntaryExit) {
        this.logger.debug(`[${this.profile.name}] Closed cleanly (${reason})`);
        return;
      }
      this.logger.info(`[${this.profile.name}] Disconnected: ${reason}`);
      this.handleUnexpectedDrop(reason);
    });
  }

  private checkSpectatorMode(): void {
    const mode = this.adapter.getGameMode();
    if (
      this.baseConfig.bot.spectatorOnly &&
      this.baseConfig.bot.requestSpectatorOnJoin &&
      mode !== 'spectator' &&
      mode !== 'unknown'
    ) {
      void this.adapter.sendCommand('/gamemode spectator').catch(() => {
        // Safe ignore
      });
    }
  }

  private handleUnexpectedDrop(reason: string): void {
    this.clearTimers();
    this.choreography.stop();
    this.tickController.reset();

    if (this.voluntaryExit) return;

    const decision = this.lifecycle.handleDisconnect(reason);
    if (
      decision.reason === 'already_scheduled' ||
      decision.reason === 'paused' ||
      decision.reason === 'stopping' ||
      decision.reason === 'stopped'
    ) {
      // Even when autoReconnect=false, still emit the first event for this epoch
      if (decision.reason === 'already_scheduled' || decision.reason === 'paused' || decision.reason === 'stopping') {
        return;
      }
    }

    if (isModerationDisconnect(decision.category)) {
      this.blockedByModeration = true;
      this.logger.warn(
        `[${this.profile.name}] Moderation/access disconnect (${decision.category}): ${reason} — will NOT auto-replace or rejoin.`,
      );
      this.onAudit?.('moderation_disconnect', this.profile.name, {
        category: decision.category,
        reason,
      });
      this.events.emit('moderationDisconnect', this.profile.name, decision.category, reason);
      return;
    }

    this.onAudit?.('unexpected_disconnect', this.profile.name, {
      category: decision.category,
      reason,
    });
    this.events.emit('unexpectedDisconnect', this.profile.name, decision.category, reason);
  }

  private clearTimers(): void {
    if (this.watchdogTimer) {
      clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
  }

  async connect(): Promise<void> {
    if (this.blockedByModeration || this.isConnectingOrOnline()) return;
    this.clearTimers();
    this.voluntaryExit = false;
    const epoch = this.lifecycle.beginConnect();
    this.onAudit?.('connect_attempt', this.profile.name, { epoch });

    this.watchdogTimer = setTimeout(() => {
      if (!this.lifecycle.isEpochActive(epoch) && this.lifecycle.getEpoch() === epoch) {
        this.logger.warn(`[${this.profile.name}] Spawn watchdog expired.`);
        void this.adapter.disconnect('watchdog timeout');
        this.handleUnexpectedDrop('watchdog timeout');
      }
    }, this.baseConfig.lifecycle.spawnWatchdogMs);
    this.watchdogTimer.unref?.();

    try {
      await this.adapter.connect();
    } catch (err) {
      this.handleUnexpectedDrop((err as Error).message);
    }
  }

  /**
   * Gracefully stop choreography, send `/tick unfreeze` (when `unfreeze` is true or forced)
   * while the socket is still writable, and then disconnect.
   */
  async leaveVoluntarily(
    reason: string,
    options: { forceUnfreeze?: boolean; skipUnfreeze?: boolean } = {},
  ): Promise<boolean> {
    this.voluntaryExit = true;
    this.clearTimers();
    this.lifecycle.markStopping();
    this.choreography.stop();

    let unfroze = false;
    if (!options.skipUnfreeze && this.adapter.isConnected()) {
      unfroze = await this.tickController.prepareForDisconnect({
        force: options.forceUnfreeze,
        reason,
      });
    } else {
      this.tickController.reset();
    }

    await this.adapter.disconnect(reason);
    this.health.recordDisconnect();
    this.lifecycle.markStopped();
    this.onAudit?.('voluntary_leave', this.profile.name, { reason, unfroze });
    this.events.emit('voluntaryLeave', this.profile.name, reason);
    return unfroze;
  }

  async whisper(targetUsername: string, message: string, command: WhisperCommand = 'msg'): Promise<boolean> {
    if (!this.isOnline() || !this.adapter.whisper) return false;
    return this.adapter.whisper(targetUsername, message, command);
  }

  getSnapshot(): BotRuntimeSnapshot {
    const chStats = this.choreography.getStats();
    const report = this.health.evaluate({
      connected: this.adapter.isConnected(),
      lifecycleState: this.lifecycle.getState(),
      gameMode: this.adapter.getGameMode(),
      position: this.adapter.getPosition(),
      blockedByModeration: this.blockedByModeration,
      tickPermissionDenied: this.tickController.isPermissionDenied(),
      spectatorOnly: this.baseConfig.bot.spectatorOnly,
    });
    return {
      name: this.profile.name,
      username: this.getUsername(),
      role: this.profile.role,
      personality: this.profile.personality,
      state: this.lifecycle.getState(),
      connected: this.adapter.isConnected(),
      blockedByModeration: this.blockedByModeration,
      gameMode: this.adapter.getGameMode(),
      position: this.adapter.getPosition(),
      timeFrozen: this.tickController.isFrozen(),
      consecutiveFailures: this.lifecycle.getConsecutiveFailures(),
      choreographyPhase: chStats.phase,
      actionsExecuted: chStats.actionsExecuted,
      lastActionId: chStats.lastActionId,
      health: report,
    };
  }
}
