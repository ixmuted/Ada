import type { Logger } from 'winston';
import { redactSecrets } from '../core/logger.js';
import { hmacSha256 } from '../security/hash.js';

export interface DiscordWebhookConfig {
  enabled: boolean;
  statusWebhook: string;
  hmacSecret: string;
  minIntervalMs: number;
  maxRetries: number;
}

export interface StatusEmbed {
  title: string;
  description: string;
  color?: number;
  fields?: Array<{ name: string; value: string; inline?: boolean }>;
}

/**
 * Stateless, rate-limited Discord status webhook dispatcher with optional HMAC-SHA256 signing.
 * No database, no chat history archival.
 */
export class DiscordNotifier {
  private lastSentAt = 0;

  constructor(
    private readonly config: DiscordWebhookConfig,
    private readonly logger: Logger,
  ) {}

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
    if (this.config.hmacSecret) {
      headers['X-Ada-Signature-256'] = `sha256=${hmacSha256(this.config.hmacSecret, body)}`;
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
