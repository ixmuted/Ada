import fs from 'node:fs';
import type { Logger } from 'winston';
import { BedrockAdapter } from './adapters/bedrockAdapter.js';
import { JavaAdapter } from './adapters/javaAdapter.js';
import type { PlatformAdapter } from './adapters/types.js';
import { ChoreographyEngine } from './choreography/engine.js';
import type { AdaConfig } from './config/schema.js';
import { BotHealthMonitor } from './core/health.js';
import { LifecycleStateMachine } from './core/lifecycle.js';
import { createLogger } from './core/logger.js';
import { SessionScheduler } from './core/scheduler.js';
import { DiscordNotifier } from './integrations/discord.js';
import { AuditChain } from './security/audit.js';
import { GeofenceManager } from './world/geofence.js';
import { TickController } from './world/tickController.js';

export interface AdaApplicationOptions {
  config: AdaConfig;
  adapter?: PlatformAdapter;
  logger?: Logger;
}

/**
 * Top-level Ada orchestrator coordinating adapter lifecycle, zero-false-positive health
 * monitoring, session schedule windows, pre-disconnect `/tick unfreeze`, soft 3D geofence,
 * 124-action physics-only choreography, tamper-evident audit logging, and optional Discord alerts.
 */
export class AdaApplication {
  private readonly logger: Logger;
  private readonly adapter: PlatformAdapter;
  private readonly lifecycle: LifecycleStateMachine;
  private readonly scheduler: SessionScheduler;
  private readonly geofence: GeofenceManager;
  private readonly tickController: TickController;
  private readonly choreography: ChoreographyEngine;
  private readonly health = new BotHealthMonitor();
  private readonly audit: AuditChain | null;
  private readonly discord: DiscordNotifier;

  private reconnectTimer: NodeJS.Timeout | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private stableTimer: NodeJS.Timeout | null = null;
  private scheduleTimer: NodeJS.Timeout | null = null;
  private started = false;
  private shuttingDown = false;

  constructor(private readonly options: AdaApplicationOptions) {
    const cfg = options.config;
    this.logger = options.logger ?? createLogger(cfg.logging);
    this.adapter =
      options.adapter ??
      (cfg.bot.edition === 'bedrock' ? new BedrockAdapter(cfg, this.logger) : new JavaAdapter(cfg, this.logger));

    this.audit = cfg.security.auditEnabled ? new AuditChain(cfg.security.auditLogPath) : null;
    this.discord = new DiscordNotifier(cfg.integrations.discord, this.logger);

    this.lifecycle = new LifecycleStateMachine({
      autoReconnect: cfg.lifecycle.autoReconnect,
      reconnectBaseMs: cfg.lifecycle.reconnectBaseMs,
      reconnectMinMs: cfg.lifecycle.reconnectMinMs,
      reconnectMaxMs: cfg.lifecycle.reconnectMaxMs,
      reconnectJitterRatio: cfg.lifecycle.reconnectJitterRatio,
      stableResetMs: cfg.lifecycle.stableResetMs,
      maxConsecutiveFailures: cfg.lifecycle.maxConsecutiveFailures,
    });

    this.scheduler = new SessionScheduler(cfg.lifecycle.schedule);
    this.geofence = new GeofenceManager(cfg.world.geofence, cfg.world.waypoints);

    this.tickController = new TickController(this.adapter, cfg.world.tickFreeze, this.logger, (event, details) =>
      this.recordAudit(event, details),
    );

    this.choreography = new ChoreographyEngine(
      this.adapter,
      this.geofence,
      {
        ...cfg.choreography,
        spectatorOnly: cfg.bot.spectatorOnly,
        pathfinding: cfg.world.pathfinding,
        onActionOutcome: (ok, err) => {
          if (ok) this.health.recordActionSuccess();
          else this.health.recordActionFailure(err);
        },
      },
      this.logger,
      () => this.checkSpectatorMode(),
    );

    this.bindAdapterEvents();
  }

  private recordAudit(event: string, details: Record<string, unknown> = {}): void {
    if (!this.audit) return;
    try {
      this.audit.append(event, this.options.config.bot.name, details);
    } catch (err) {
      this.logger.warn(`[Audit] Failed to append audit entry: ${(err as Error).message}`);
    }
  }

  private bindAdapterEvents(): void {
    this.adapter.events.on('spawn', () => {
      this.clearWatchdog();
      this.lifecycle.markOnline();
      const pos = this.adapter.getPosition();
      this.health.recordSpawn(pos);
      if (pos) this.geofence.setSpawnIfUnset(pos);

      this.logger.info(
        `[Ada] Spawned on ${this.options.config.bot.host}:${this.options.config.bot.port} ` +
          `(edition=${this.adapter.edition}, version=${this.adapter.getVersion()}, mode=${this.adapter.getGameMode()})`,
      );
      this.recordAudit('spawn', {
        edition: this.adapter.edition,
        host: this.options.config.bot.host,
        port: this.options.config.bot.port,
        gameMode: this.adapter.getGameMode(),
      });
      void this.discord.send({
        title: `${this.options.config.bot.name} Connected`,
        description: `Joined as \`${this.options.config.bot.username}\` (${this.adapter.edition}, ${this.adapter.getGameMode()})`,
        color: 0x3fb950,
      });

      this.stableTimer = setTimeout(() => {
        this.lifecycle.markStable();
        this.logger.debug('[Ada] Connection stable — failure counter reset.');
      }, this.options.config.lifecycle.stableResetMs);
      this.stableTimer.unref?.();

      this.checkSpectatorMode();
      this.tickController.start();
      this.choreography.start();
    });

    this.adapter.events.on('physicsTick', () => {
      this.health.recordPhysicsTick(this.adapter.getPosition());
    });

    this.adapter.events.on('serverActivity', () => {
      this.health.recordServerActivity();
    });

    this.adapter.events.on('gameModeChanged', (mode) => {
      this.health.recordServerActivity();
      this.logger.info(`[Ada] Game mode changed -> ${mode}`);
      this.recordAudit('gamemode_changed', { mode });
      if (this.options.config.bot.spectatorOnly && mode !== 'spectator' && mode !== 'unknown') {
        this.logger.warn(`[Ada] spectatorOnly=true, but server assigned mode=${mode}`);
      }
    });

    this.adapter.events.on('playerJoined', (username) => {
      this.health.recordServerActivity();
      this.logger.info(`[Ada] Player joined: ${username}`);
      this.tickController.evaluatePlayerCount();
    });

    this.adapter.events.on('playerLeft', (username) => {
      this.health.recordServerActivity();
      this.logger.info(`[Ada] Player left: ${username}`);
      this.tickController.evaluatePlayerCount();
    });

    this.adapter.events.on('systemMessage', (msg) => {
      this.health.recordServerActivity();
      this.tickController.handleSystemMessage(msg);
    });

    this.adapter.events.on('error', (err) => {
      this.health.recordError('adapter', 'ADAPTER_ERROR', err.message, 'error', true);
      this.logger.error(`[Ada] Adapter error: ${err.message}`);
      this.handleDisconnectEvent(err.message, 'error');
    });

    this.adapter.events.on('kicked', (reason) => {
      this.health.recordError('adapter', 'KICKED', reason, 'error', false);
      this.logger.warn(`[Ada] Kicked: ${reason}`);
      this.handleDisconnectEvent(reason, 'kicked');
    });

    this.adapter.events.on('end', (reason) => {
      this.health.recordDisconnect();
      this.logger.info(`[Ada] Disconnected: ${reason}`);
      this.handleDisconnectEvent(reason, 'end');
    });
  }

  private checkSpectatorMode(): void {
    const mode = this.adapter.getGameMode();
    if (
      this.options.config.bot.spectatorOnly &&
      this.options.config.bot.requestSpectatorOnJoin &&
      mode !== 'spectator' &&
      mode !== 'unknown'
    ) {
      this.logger.info('[Ada] Requesting /gamemode spectator...');
      void this.adapter.sendCommand('/gamemode spectator').catch(() => {
        // Safe ignore
      });
    }
  }

  private handleDisconnectEvent(reason: string, source: 'error' | 'kicked' | 'end'): void {
    this.clearTimersForConnection();
    this.choreography.stop();
    this.tickController.reset();

    if (this.shuttingDown) return;

    const decision = this.lifecycle.handleDisconnect(reason);
    if (decision.reason === 'already_scheduled' || decision.reason === 'paused') return;

    this.recordAudit('disconnect', { source, reason, category: decision.category, retry: decision.shouldReconnect });

    if (source === 'kicked' || decision.shouldReconnect) {
      void this.discord.send({
        title: `${this.options.config.bot.name} Disconnected`,
        description: `Source: \`${source}\` | Category: \`${decision.category}\``,
        color: source === 'kicked' ? 0xf85149 : 0xd29922,
      });
    }

    if (decision.shouldReconnect) {
      this.logger.info(
        `[Ada] Reconnecting in ${(decision.delayMs / 1000).toFixed(1)}s (attempt ${this.lifecycle.getConsecutiveFailures()}, category=${decision.category})`,
      );
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        void this.connectIfAllowed();
      }, decision.delayMs);
      this.reconnectTimer.unref?.();
    } else {
      this.logger.warn(`[Ada] Not reconnecting (${decision.reason}).`);
    }
  }

  private clearWatchdog(): void {
    if (this.watchdogTimer) {
      clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private clearTimersForConnection(): void {
    this.clearWatchdog();
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private startScheduleMonitor(): void {
    if (!this.options.config.lifecycle.schedule.enabled) return;
    if (this.scheduleTimer) clearInterval(this.scheduleTimer);
    this.scheduleTimer = setInterval(() => {
      void this.enforceSchedule();
    }, 30_000);
    this.scheduleTimer.unref?.();
  }

  private async enforceSchedule(): Promise<void> {
    if (this.shuttingDown) return;
    const windowCheck = this.scheduler.shouldBeOnline();
    const state = this.lifecycle.getState();

    if (!windowCheck.allowed && state === 'online') {
      this.logger.info(`[Ada] Entering scheduled quiet window (${windowCheck.reason}); disconnecting gracefully.`);
      await this.pauseSession(windowCheck.retryInMs, windowCheck.reason);
      return;
    }

    if (state === 'online') {
      const rest = this.scheduler.shouldTakeRestBreak(this.lifecycle.getConnectedAt());
      if (rest.takeBreak) {
        this.logger.info(`[Ada] Taking scheduled rest break (${Math.round(rest.breakMs / 60_000)}m).`);
        await this.pauseSession(rest.breakMs, 'scheduled_rest_break');
      }
    }
  }

  private async pauseSession(resumeInMs: number, reason: string): Promise<void> {
    this.lifecycle.markPaused(reason);
    this.clearTimersForConnection();
    this.choreography.stop();
    await this.tickController.prepareForDisconnect({
      force: this.options.config.world.tickFreeze.forceUnfreezeBeforeDisconnect,
      reason,
    });
    await this.adapter.disconnect(reason);
    this.recordAudit('scheduled_pause', { reason, resumeInMs });

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectIfAllowed();
    }, resumeInMs);
    this.reconnectTimer.unref?.();
  }

  async connectIfAllowed(): Promise<void> {
    if (this.shuttingDown) return;
    const windowCheck = this.scheduler.shouldBeOnline();
    if (!windowCheck.allowed) {
      this.logger.info(
        `[Ada] Outside active UTC window (${windowCheck.reason}). Waiting ${(windowCheck.retryInMs / 60_000).toFixed(1)}m.`,
      );
      this.lifecycle.markPaused(windowCheck.reason);
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        void this.connectIfAllowed();
      }, windowCheck.retryInMs);
      this.reconnectTimer.unref?.();
      return;
    }

    this.clearTimersForConnection();
    const epoch = this.lifecycle.beginConnect();
    this.recordAudit('connect_attempt', { epoch, host: this.options.config.bot.host });

    this.watchdogTimer = setTimeout(() => {
      if (!this.lifecycle.isEpochActive(epoch) && this.lifecycle.getEpoch() === epoch) {
        this.logger.warn('[Ada] Spawn watchdog expired — recycling connection.');
        void this.adapter.disconnect('watchdog timeout');
        this.handleDisconnectEvent('watchdog timeout', 'error');
      }
    }, this.options.config.lifecycle.spawnWatchdogMs);
    this.watchdogTimer.unref?.();

    try {
      await this.adapter.connect();
    } catch (err) {
      this.handleDisconnectEvent((err as Error).message, 'error');
    }
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.shuttingDown = false;
    this.recordAudit('app_start', {
      name: this.options.config.bot.name,
      edition: this.options.config.bot.edition,
    });
    this.startScheduleMonitor();
    await this.connectIfAllowed();
  }

  async stop(reason = 'graceful_shutdown'): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.lifecycle.markStopping();
    if (this.scheduleTimer) {
      clearInterval(this.scheduleTimer);
      this.scheduleTimer = null;
    }
    this.clearTimersForConnection();
    this.choreography.stop();
    // Critical fix: unfreeze world ticks BEFORE closing the TCP connection
    await this.tickController.prepareForDisconnect({
      force: this.options.config.world.tickFreeze.forceUnfreezeBeforeDisconnect,
      reason,
    });
    await this.adapter.disconnect(reason);
    this.lifecycle.markStopped();
    this.recordAudit('app_stop', { reason });
    if (this.audit && this.options.config.security.auditAnchorToWebhook) {
      const sec = this.options.config.security;
      const priv = fs.existsSync(sec.rsaPrivateKeyPath) ? fs.readFileSync(sec.rsaPrivateKeyPath, 'utf8') : undefined;
      const pub = fs.existsSync(sec.rsaPublicKeyPath) ? fs.readFileSync(sec.rsaPublicKeyPath, 'utf8') : undefined;
      await this.discord.sendAuditAnchor(this.audit.createSignedCheckpoint(priv, pub));
    }
    await this.discord.send({
      title: `${this.options.config.bot.name} Stopped`,
      description: `Graceful shutdown (${reason})`,
      color: 0x8b949e,
    });
  }

  getStatus() {
    const health = this.health.evaluate({
      connected: this.adapter.isConnected(),
      lifecycleState: this.lifecycle.getState(),
      gameMode: this.adapter.getGameMode(),
      position: this.adapter.getPosition(),
      tickPermissionDenied: this.tickController.isPermissionDenied(),
      spectatorOnly: this.options.config.bot.spectatorOnly,
    });
    return {
      state: this.lifecycle.getState(),
      epoch: this.lifecycle.getEpoch(),
      edition: this.adapter.edition,
      connected: this.adapter.isConnected(),
      gameMode: this.adapter.getGameMode(),
      position: this.adapter.getPosition(),
      playersOnline: this.adapter.getPlayers().length,
      timeFrozen: this.tickController.isFrozen(),
      choreography: this.choreography.getStats(),
      consecutiveFailures: this.lifecycle.getConsecutiveFailures(),
      health,
    };
  }
}

export * from './config/loader.js';
export * from './config/schema.js';
export * from './core/health.js';
export * from './security/aes.js';
export * from './security/rsa.js';
export * from './security/hash.js';
export * from './security/vault.js';
export * from './security/audit.js';
export * from './security/authCacheVault.js';
export * from './security/configIntegrity.js';
export * from './choreography/catalog.js';
export * from './choreography/engine.js';
export * from './choreography/math.js';
export * from './world/spectatorPhysics.js';
export * from './world/pathfinder.js';
export * from './world/tickController.js';
export * from './world/geofence.js';
export * from './sisters/index.js';
