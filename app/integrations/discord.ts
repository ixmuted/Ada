import type { Logger } from 'winston';
import { redactSecrets } from '../core/logger.js';
import type { AuditCheckpoint } from '../security/audit.js';
import { hmacSha256, sha512, timingSafeEqualStr } from '../security/hash.js';

export type WebhookMode = 'auto' | 'discord' | 'relay';

export interface DiscordWebhookConfig {
  enabled: boolean;
  statusWebhook: string;
  hmacSecret: string;
  webhookMode?: WebhookMode;
  minIntervalMs: number;
  maxRetries: number;
}

export interface StatusEmbed {
  title: string;
  description: string;
  color?: number;
  fields?: Array<{ name: string; value: string; inline?: boolean }>;
}

const NATIVE_DISCORD_HOST_RE = /^https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks\//i;

export function isNativeDiscordWebhook(url: string): boolean {
  return NATIVE_DISCORD_HOST_RE.test(url.trim());
}

/**
 * Verify timestamp-bound HMAC-SHA256 + SHA-512 body integrity headers emitted by
 * {@link DiscordNotifier} when targeting a custom verifying relay endpoint.
 */
export function verifyWebhookSignature(
  rawBody: string,
  timestampHeader: string | undefined,
  signatureHeader: string | undefined,
  bodySha512Header: string | undefined,
  secret: string,
  maxSkewMs = 300_000,
  now = Date.now(),
): { valid: boolean; reason?: string } {
  if (!secret) return { valid: false, reason: 'Missing HMAC secret' };
  if (!timestampHeader || !signatureHeader) {
    return { valid: false, reason: 'Missing signature or timestamp header' };
  }
  const ts = Number.parseInt(timestampHeader, 10);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > maxSkewMs) {
    return { valid: false, reason: 'Webhook timestamp outside allowed replay window' };
  }
  if (bodySha512Header && !timingSafeEqualStr(sha512(rawBody), bodySha512Header.toLowerCase())) {
    return { valid: false, reason: 'SHA-512 body digest mismatch' };
  }
  const expected = `sha256=${hmacSha256(secret, `${timestampHeader}.${rawBody}`)}`;
  if (!timingSafeEqualStr(expected, signatureHeader.toLowerCase())) {
    return { valid: false, reason: 'HMAC-SHA256 signature mismatch' };
  }
  return { valid: true };
}

/**
 * Stateless, rate-limited status webhook dispatcher + off-box audit checkpoint anchor.
 *
 * Honesty note: Standard `discord.com/api/webhooks/*` endpoints IGNORE custom HMAC headers.
 * In `auto` mode, `X-Ada-Timestamp`, `X-Ada-Body-SHA512`, and `X-Ada-Signature-256` are
 * attached ONLY when posting to a custom relay URL (or when `webhookMode: "relay"`).
 */
export class DiscordNotifier {
  private lastSentAt = 0;
  private warnedNativeHmac = false;

  constructor(
    private readonly config: DiscordWebhookConfig,
    private readonly logger: Logger,
  ) {}

  usesRelaySigning(): boolean {
    if (!this.config.hmacSecret || !this.config.statusWebhook) return false;
    const mode = this.config.webhookMode ?? 'auto';
    if (mode === 'relay') return true;
    if (mode === 'discord') return false;
    return !isNativeDiscordWebhook(this.config.statusWebhook);
  }

  /**
   * Anchor a signed SHA-512 audit chain checkpoint off-box so local disk truncation/recomputation
   * is detectable via {@link AuditChain.verifyAgainstCheckpoint}.
   */
  async sendAuditAnchor(checkpoint: AuditCheckpoint): Promise<boolean> {
    return this.send({
      title: 'Ada Audit Checkpoint Anchor',
      description: `Off-box anchor for ${checkpoint.algo.toUpperCase()} ledger`,
      color: 0x58a6ff,
      fields: [
        { name: 'Head Index', value: String(checkpoint.headIndex), inline: true },
        { name: 'Entries', value: String(checkpoint.totalEntries), inline: true },
        { name: 'Algorithm', value: checkpoint.algo, inline: true },
        { name: 'Head Hash', value: checkpoint.headHash.slice(0, 32) + '...', inline: false },
        ...(checkpoint.keyFingerprint
          ? [{ name: 'RSA Key FP', value: checkpoint.keyFingerprint.slice(0, 16), inline: true }]
          : []),
      ],
    });
  }

  async send(embed: StatusEmbed): Promise<boolean> {
    if (!this.config.enabled || !this.config.statusWebhook) return false;
    const now = Date.now();
    const waitMs = this.config.minIntervalMs - (now - this.lastSentAt);
    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }

    const body = JSON.stringify({
      embeds: [
        {
          title: redactSecrets(embed.title),
          description: redactSecrets(embed.description),
          color: embed.color ?? 0x58a6ff,
          fields: (embed.fields ?? []).map((f) => ({
            name: f.name,
            value: redactSecrets(f.value),
            inline: f.inline ?? true,
          })),
          timestamp: new Date().toISOString(),
        },
      ],
    });

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.usesRelaySigning()) {
      const ts = String(Date.now());
      headers['X-Ada-Timestamp'] = ts;
      headers['X-Ada-Body-SHA512'] = sha512(body);
      headers['X-Ada-Signature-256'] = `sha256=${hmacSha256(this.config.hmacSecret, `${ts}.${body}`)}`;
    } else if (this.config.hmacSecret && !this.warnedNativeHmac && isNativeDiscordWebhook(this.config.statusWebhook)) {
      this.warnedNativeHmac = true;
      this.logger.info(
        '[DiscordNotifier] hmacSecret is set on a native Discord webhook URL; Discord ignores custom HMAC headers, so X-Ada-Signature-256 is omitted. Point statusWebhook at a verifying relay (or set webhookMode: "relay") to enforce HMAC verification.',
      );
    }

    for (let attempt = 0; attempt <= this.config.maxRetries; attempt++) {
      try {
        const res = await fetch(this.config.statusWebhook, {
          method: 'POST',
          headers,
          body,
          signal: AbortSignal.timeout(5000),
        });
        if (res.ok) {
          this.lastSentAt = Date.now();
          return true;
        }
        if (res.status === 429 && attempt < this.config.maxRetries) {
          await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
          continue;
        }
        this.logger.warn(`[DiscordNotifier] Webhook responded HTTP ${res.status}`);
        return false;
      } catch (err) {
        if (attempt >= this.config.maxRetries) {
          this.logger.warn(`[DiscordNotifier] Failed to send webhook: ${(err as Error).message}`);
          return false;
        }
        await new Promise((resolve) => setTimeout(resolve, 800 * (attempt + 1)));
      }
    }
    return false;
  }
}
