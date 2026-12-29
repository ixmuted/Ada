import type { Logger } from 'winston';
import type { PlatformAdapter } from '../adapters/types.js';

export interface TickFreezeConfig {
  enabled: boolean;
  freezeWhenAlone: boolean;
  unfreezeOnJoin: boolean;
  unfreezeBeforeDisconnect: boolean;
  forceUnfreezeBeforeDisconnect?: boolean;
  unfreezeFlushMs?: number;
  freezeDelayMs: number;
  permissionCheck: boolean;
  queryIntervalMs: number;
}

const PERMISSION_ERROR_RE =
  /unknown or incomplete command|do not have permission|permission level|cannot execute|not allowed/i;

/**
 * Manages Java 1.20.3+ `/tick freeze`, `/tick unfreeze`, and `/tick query` automation.
 *
 * Key guarantees:
 * - Explicitly disables itself on Bedrock (which lacks Java's `/tick` command).
 * - Detects permission denials from server system messages and backs off instead of spamming.
 * - Debounces freeze calls when players bounce quickly.
 * - Unfreezes BEFORE `adapter.disconnect()` while the connection is still live, even if local
 *   `frozen` tracking drifted out of sync (when `forceUnfreezeBeforeDisconnect` is enabled).
 */
export class TickController {
  private frozen = false;
  private permissionDenied = false;
  private pendingFreezeTimer: NodeJS.Timeout | null = null;
  private queryTimer: NodeJS.Timeout | null = null;
  private lastTpsSummary: string | null = null;
  private ignoreUsernames = new Set<string>();

  constructor(
    private readonly adapter: PlatformAdapter,
    private readonly config: TickFreezeConfig,
    private readonly logger: Logger,
    private readonly onAudit?: (event: string, details: Record<string, unknown>) => void,
  ) {}

  /** Register bot-family usernames (e.g. Ada & Sisters) that should not count as human players for auto-freeze. */
  setIgnoredUsernames(usernames: Iterable<string>): void {
    this.ignoreUsernames = new Set([...usernames].map((u) => u.toLowerCase()));
  }

  private getExternalPlayerCount(): number {
    return this.adapter.getPlayers().filter((p) => !this.ignoreUsernames.has(p.username.toLowerCase())).length;
  }

  isFrozen(): boolean {
    return this.frozen;
  }

  isPermissionDenied(): boolean {
    return this.permissionDenied;
  }

  getLastQuerySummary(): string | null {
    return this.lastTpsSummary;
  }

  private canOperate(): boolean {
    return (
      this.config.enabled &&
      this.adapter.supportsTickCommand &&
      this.adapter.isConnected() &&
      (!this.config.permissionCheck || !this.permissionDenied)
    );
  }

  start(): void {
    this.stopTimers();
    if (!this.config.enabled || !this.adapter.supportsTickCommand) return;
    if (this.config.queryIntervalMs > 0) {
      this.queryTimer = setInterval(() => {
        if (this.canOperate()) {
          void this.adapter.sendCommand('/tick query').catch(() => {
            // Safe ignore
          });
        }
      }, this.config.queryIntervalMs);
      this.queryTimer.unref?.();
    }
    this.evaluatePlayerCount();
  }

  reset(): void {
    this.stopTimers();
    this.frozen = false;
    this.permissionDenied = false;
  }

  private stopTimers(): void {
    if (this.pendingFreezeTimer) {
      clearTimeout(this.pendingFreezeTimer);
      this.pendingFreezeTimer = null;
    }
    if (this.queryTimer) {
      clearInterval(this.queryTimer);
      this.queryTimer = null;
    }
  }

  /** Inspect server system messages for `/tick` permission denials or `/tick query` output. */
  handleSystemMessage(message: string): void {
    if (!this.config.enabled || !this.adapter.supportsTickCommand) return;
    const lower = message.toLowerCase();
    if (this.config.permissionCheck && PERMISSION_ERROR_RE.test(message) && lower.includes('tick')) {
      this.permissionDenied = true;
      this.frozen = false;
      this.stopTimers();
      this.logger.warn(
        '[TickController] Server denied /tick command (requires OP level 3); disabling automation for this session.',
      );
      this.onAudit?.('tick_permission_denied', { message });
      return;
    }
    if (
      lower.includes('target tick rate') ||
      lower.includes('game is frozen') ||
      lower.includes('game is running normally')
    ) {
      this.lastTpsSummary = message.trim();
      if (lower.includes('game is frozen')) this.frozen = true;
      if (lower.includes('game is running normally')) this.frozen = false;
    }
  }

  evaluatePlayerCount(): void {
    if (!this.canOperate()) return;
    const others = this.getExternalPlayerCount();

    if (others === 0 && this.config.freezeWhenAlone && !this.frozen) {
      if (!this.pendingFreezeTimer) {
        this.pendingFreezeTimer = setTimeout(() => {
          this.pendingFreezeTimer = null;
          void this.freezeNow();
        }, this.config.freezeDelayMs);
        this.pendingFreezeTimer.unref?.();
      }
    } else if (others > 0) {
      if (this.pendingFreezeTimer) {
        clearTimeout(this.pendingFreezeTimer);
        this.pendingFreezeTimer = null;
      }
      if (this.config.unfreezeOnJoin && this.frozen) {
        void this.unfreezeNow('player_joined');
      }
    }
  }

  async freezeNow(): Promise<boolean> {
    if (!this.canOperate() || this.frozen) return false;
    if (this.getExternalPlayerCount() > 0) return false;
    await this.adapter.sendCommand('/tick freeze');
    this.frozen = true;
    this.logger.info('[TickController] Time frozen (/tick freeze) — no external players online');
    this.onAudit?.('tick_freeze', { reason: 'empty_server' });
    return true;
  }

  async unfreezeNow(reason = 'manual', force = false): Promise<boolean> {
    if (!this.config.enabled || !this.adapter.supportsTickCommand || !this.adapter.isConnected()) {
      return false;
    }
    if (this.config.permissionCheck && this.permissionDenied) return false;
    if (!this.frozen && !force) return false;
    await this.adapter.sendCommand('/tick unfreeze');
    this.frozen = false;
    this.logger.info(`[TickController] Time unfrozen (/tick unfreeze) — ${reason}`);
    this.onAudit?.('tick_unfreeze', { reason, forced: force });
    return true;
  }

  /**
   * MUST be called BEFORE `adapter.disconnect()` while the TCP socket is still writable.
   */
  async prepareForDisconnect(options: { force?: boolean; reason?: string } = {}): Promise<boolean> {
    this.stopTimers();
    if (!this.config.unfreezeBeforeDisconnect) return false;
    if (!this.adapter.isConnected() || !this.adapter.supportsTickCommand) return false;
    if (this.config.permissionCheck && this.permissionDenied) return false;

    const shouldForce = options.force ?? this.config.forceUnfreezeBeforeDisconnect ?? false;
    if (!this.frozen && !shouldForce) return false;

    const flushMs = Math.max(100, Math.min(5000, this.config.unfreezeFlushMs ?? 400));
    try {
      const sent = await this.unfreezeNow(options.reason ?? 'pre_disconnect', shouldForce);
      if (sent) {
        // Grace wait so the server flushes the command packet before TCP FIN / SIGTERM exit
        await new Promise((resolve) => setTimeout(resolve, flushMs));
      }
      return sent;
    } catch (err) {
      this.logger.warn(`[TickController] Failed pre-disconnect unfreeze: ${(err as Error).message}`);
      return false;
    }
  }
}
