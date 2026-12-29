import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../app/core/logger.js';
import { DiscordNotifier, isNativeDiscordWebhook, verifyWebhookSignature } from '../app/integrations/discord.js';
import { hmacSha256, sha512 } from '../app/security/hash.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('DiscordNotifier & webhook signature verifier', () => {
  it('detects native Discord webhooks and omits ignored custom HMAC headers in auto mode', async () => {
    expect(isNativeDiscordWebhook('https://discord.com/api/webhooks/123/abc')).toBe(true);
    expect(isNativeDiscordWebhook('https://canary.discordapp.com/api/webhooks/123/abc')).toBe(true);
    expect(isNativeDiscordWebhook('https://relay.example.internal/hook')).toBe(false);

    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204 });
    vi.stubGlobal('fetch', fetchMock);
    const logger = createLogger({ level: 'error', prettyConsole: false });

    const notifier = new DiscordNotifier(
      {
        enabled: true,
        statusWebhook: 'https://discord.com/api/webhooks/123/abc',
        hmacSecret: 'my-secret',
        webhookMode: 'auto',
        minIntervalMs: 0,
        maxRetries: 0,
      },
      logger,
    );
    expect(notifier.usesRelaySigning()).toBe(false);
    expect(await notifier.send({ title: 'Test', description: 'Hello' })).toBe(true);

    const callInit = fetchMock.mock.calls[0][1] as { headers: Record<string, string> };
    expect(callInit.headers['X-Ada-Signature-256']).toBeUndefined();
  });

  it('sends timestamp-bound HMAC-SHA256 + SHA-512 headers to custom relays and passes verifyWebhookSignature()', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetchMock);
    const logger = createLogger({ level: 'error', prettyConsole: false });
    const secret = 'relay-shared-secret-xyz';

    const notifier = new DiscordNotifier(
      {
        enabled: true,
        statusWebhook: 'https://relay.example.internal/ada-hook',
        hmacSecret: secret,
        webhookMode: 'auto',
        minIntervalMs: 0,
        maxRetries: 0,
      },
      logger,
    );
    expect(notifier.usesRelaySigning()).toBe(true);
    expect(
      await notifier.sendAuditAnchor({
        version: 2,
        algo: 'sha512',
        totalEntries: 5,
        headIndex: 4,
        headHash: 'a'.repeat(128),
        timestamp: new Date().toISOString(),
        keyFingerprint: 'b'.repeat(64),
      }),
    ).toBe(true);

    const callInit = fetchMock.mock.calls[0][1] as { headers: Record<string, string>; body: string };
    const ts = callInit.headers['X-Ada-Timestamp'];
    const bodyHash = callInit.headers['X-Ada-Body-SHA512'];
    const sig = callInit.headers['X-Ada-Signature-256'];
    expect(ts).toBeTruthy();
    expect(bodyHash).toHaveLength(128);
    expect(sig).toMatch(/^sha256=[0-9a-f]{64}$/);

    // Valid signature passes
    expect(verifyWebhookSignature(callInit.body, ts, sig, bodyHash, secret).valid).toBe(true);

    // Tampered body fails SHA-512 check
    expect(verifyWebhookSignature(`${callInit.body} `, ts, sig, bodyHash, secret).reason).toMatch(/SHA-512/);

    // Wrong secret fails HMAC check
    expect(verifyWebhookSignature(callInit.body, ts, sig, bodyHash, 'wrong').reason).toMatch(/HMAC/);

    // Expired timestamp fails replay window check
    const oldTs = String(Date.now() - 600_000);
    const oldSig = `sha256=${hmacSha256(secret, `${oldTs}.${callInit.body}`)}`;
    expect(verifyWebhookSignature(callInit.body, oldTs, oldSig, sha512(callInit.body), secret).reason).toMatch(
      /replay/,
    );
  });
});
