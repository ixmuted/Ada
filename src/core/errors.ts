export type AdaErrorCode =
  | 'CONFIG_ERROR'
  | 'AUTH_ERROR'
  | 'PROTOCOL_ERROR'
  | 'NETWORK_ERROR'
  | 'PERMISSION_ERROR'
  | 'CRYPTO_ERROR'
  | 'STORAGE_ERROR'
  | 'LIFECYCLE_ERROR';

export class AdaError extends Error {
  readonly code: AdaErrorCode;
  readonly retryable: boolean;

  constructor(code: AdaErrorCode, message: string, retryable = false, cause?: unknown) {
    super(message, { cause });
    this.name = 'AdaError';
    this.code = code;
    this.retryable = retryable;
  }
}

export type DisconnectCategory =
  | 'duplicate_login'
  | 'idle_timeout'
  | 'server_restart'
  | 'banned'
  | 'whitelist'
  | 'version_mismatch'
  | 'auth_failed'
  | 'network'
  | 'unknown';

/**
 * Classify a kick or disconnect reason into a recovery category for adaptive backoff.
 */
export function classifyDisconnectReason(reason: string): DisconnectCategory {
  const lower = reason.toLowerCase();
  if (/duplicate_login|logged in from another location|already online/.test(lower)) {
    return 'duplicate_login';
  }
  if (/idle|afk|inactivity/.test(lower)) {
    return 'idle_timeout';
  }
  if (/restart|shutting down|server closed|maintenance/.test(lower)) {
    return 'server_restart';
  }
  if (/banned|blacklist|suspended/.test(lower)) {
    return 'banned';
  }
  if (/not white-?listed|whitelist/.test(lower)) {
    return 'whitelist';
  }
  if (/outdated|incompatible version|version mismatch|multiplayer\.disconnect\.incompatible/.test(lower)) {
    return 'version_mismatch';
  }
  if (/invalid session|failed to verify username|authentication/.test(lower)) {
    return 'auth_failed';
  }
  if (/econnrefused|econnreset|etimedout|enotfound|socket hang up|watchdog/.test(lower)) {
    return 'network';
  }
  return 'unknown';
}
