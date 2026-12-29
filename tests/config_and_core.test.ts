import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig, redactConfig } from '../src/config/loader.js';
import { classifyDisconnectReason } from '../src/core/errors.js';
import { LifecycleStateMachine } from '../src/core/lifecycle.js';
import { redactSecrets } from '../src/core/logger.js';
import { isWithinActiveWindow, msUntilActiveWindow, SessionScheduler } from '../src/core/scheduler.js';
import { SecretVault } from '../src/security/vault.js';

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ada-cfg-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Config loader & validation', () => {
  it('loads YAML config, applies env overrides, resolves enc: vault secrets, and redacts output', () => {
    const dir = makeTmpDir();
    const vaultPath = path.join(dir, 'vault.enc');
    const vault = new SecretVault(vaultPath, 'vault-pass-123');
    vault.set('hook', 'https://discord.com/api/webhooks/123456/secret-token');

    const cfgPath = path.join(dir, 'config.yaml');
    fs.writeFileSync(
      cfgPath,
      `
bot:
  host: "play.example.local"
  port: 25565
  edition: "java"
security:
  vaultPath: "${vaultPath}"
integrations:
  discord:
    enabled: true
    statusWebhook: "enc:hook"
`,
      'utf8',
    );

    const cfg = loadConfig({
      configPath: cfgPath,
      env: {
        ADA_BOT_USERNAME: 'AdaTest',
        ADA_VAULT_KEY: 'vault-pass-123',
      },
    });
    expect(cfg.bot.username).toBe('AdaTest');
    expect(cfg.integrations.discord.statusWebhook).toBe('https://discord.com/api/webhooks/123456/secret-token');

    const redacted = redactConfig(cfg) as { integrations: { discord: { statusWebhook: string } } };
    expect(redacted.integrations.discord.statusWebhook).toBe('[REDACTED]');
  });

  it('rejects invalid cross-field intervals', () => {
    const dir = makeTmpDir();
    const cfgPath = path.join(dir, 'bad.yaml');
    fs.writeFileSync(cfgPath, 'choreography:\n  minIntervalMs: 9000\n  maxIntervalMs: 1000\n', 'utf8');
    expect(() => loadConfig({ configPath: cfgPath, resolveVaultSecrets: false })).toThrow();
  });
});

describe('LifecycleStateMachine & Error classifier', () => {
  it('prevents double reconnect when error and end fire in the same epoch', () => {
    const sm = new LifecycleStateMachine({
      autoReconnect: true,
      reconnectBaseMs: 30_000,
      reconnectMinMs: 20_000,
      reconnectMaxMs: 300_000,
      reconnectJitterRatio: 0,
      stableResetMs: 120_000,
      maxConsecutiveFailures: 0,
    });
    sm.beginConnect();
    sm.markOnline();
    const first = sm.handleDisconnect('ECONNRESET', () => 0.5);
    const second = sm.handleDisconnect('socket closed', () => 0.5);
    expect(first.shouldReconnect).toBe(true);
    expect(first.delayMs).toBe(30_000);
    expect(second.shouldReconnect).toBe(false);
    expect(second.reason).toBe('already_scheduled');
    expect(sm.getConsecutiveFailures()).toBe(1);
  });

  it('stops retrying on terminal disconnects and classifies idle/duplicate login properly', () => {
    const sm = new LifecycleStateMachine({
      autoReconnect: true,
      reconnectBaseMs: 30_000,
      reconnectMinMs: 20_000,
      reconnectMaxMs: 300_000,
      reconnectJitterRatio: 0,
      stableResetMs: 120_000,
      maxConsecutiveFailures: 0,
    });
    expect(classifyDisconnectReason('duplicate_login')).toBe('duplicate_login');
    expect(classifyDisconnectReason('Kicked for inactivity')).toBe('idle_timeout');
    expect(classifyDisconnectReason('You are not whitelisted')).toBe('whitelist');

    sm.beginConnect();
    const banned = sm.handleDisconnect('You are permanently banned', () => 0.5);
    expect(banned.shouldReconnect).toBe(false);
    expect(sm.getState()).toBe('stopped');
  });
});

describe('SessionScheduler & Logger redaction', () => {
  it('handles daytime and overnight UTC windows plus rest breaks', () => {
    const dayCfg = {
      enabled: true,
      activeStartUtc: '08:00',
      activeEndUtc: '20:00',
      sessionMaxMinutes: 60,
      restBreakMinutes: 10,
    };
    expect(isWithinActiveWindow(dayCfg, new Date('2026-01-01T12:00:00Z'))).toBe(true);
    expect(isWithinActiveWindow(dayCfg, new Date('2026-01-01T07:00:00Z'))).toBe(false);
    expect(msUntilActiveWindow(dayCfg, new Date('2026-01-01T07:00:00Z'))).toBe(60 * 60 * 1000);

    const nightCfg = { ...dayCfg, activeStartUtc: '22:00', activeEndUtc: '06:00' };
    expect(isWithinActiveWindow(nightCfg, new Date('2026-01-01T23:30:00Z'))).toBe(true);
    expect(isWithinActiveWindow(nightCfg, new Date('2026-01-01T04:00:00Z'))).toBe(true);
    expect(isWithinActiveWindow(nightCfg, new Date('2026-01-01T12:00:00Z'))).toBe(false);

    const sched = new SessionScheduler(dayCfg);
    expect(sched.shouldTakeRestBreak(0, 61 * 60_000)).toEqual({ takeBreak: true, breakMs: 10 * 60_000 });
  });

  it('scrubs Discord webhooks and bearer tokens from log messages', () => {
    const scrubbed = redactSecrets(
      'POST https://discord.com/api/webhooks/111/secret Authorization: Bearer abcdef123',
    );
    expect(scrubbed).not.toContain('secret');
    expect(scrubbed).not.toContain('abcdef123');
  });
});
