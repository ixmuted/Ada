#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHOREOGRAPHY_CATALOG, getCatalogSummary } from './choreography/catalog.js';
import { loadConfig, redactConfig } from './config/loader.js';
import { createLogger } from './core/logger.js';
import { AdaApplication } from './index.js';
import { isNativeDiscordWebhook } from './integrations/discord.js';
import { decryptAesGcm, encryptAesGcm } from './security/aes.js';
import { AuditChain } from './security/audit.js';
import { EncryptedAuthCache } from './security/authCacheVault.js';
import { signConfigManifest, verifyConfigManifest } from './security/configIntegrity.js';
import { sha512 } from './security/hash.js';
import {
  generateRsaKeyPair,
  getPublicKeyFingerprint,
  saveRsaKeyPair,
  signRsaPss,
  verifyRsaPss,
} from './security/rsa.js';
import { SecretVault } from './security/vault.js';
import { evaluateMultiDayAvailability, getPhraseStats, SistersOrchestrator } from './sisters/index.js';
import type { Logger } from 'winston';

/**
 * Zero-dependency `.env` loader invoked by the CLI so `ada`, `npm run dev`,
 * and `docker` behave consistently without overwriting already-exported variables.
 */
export function loadDotEnvIfPresent(envPath = path.resolve('.env')): boolean {
  if (!fs.existsSync(envPath)) return false;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (Object.hasOwn(process.env, key) && process.env[key] !== undefined) {
      continue;
    }
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
  return true;
}

function getFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function flushLogger(logger: Logger): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        resolve();
      }
    };
    const timer = setTimeout(finish, 1000);
    timer.unref?.();
    logger.on('finish', finish);
    try {
      logger.end();
    } catch {
      finish();
    }
  });
}

/**
 * Install hardened POSIX signal handlers (`SIGINT`, `SIGTERM`, `SIGHUP`, `SIGQUIT`)
 * that ALWAYS run graceful shutdown (including pre-disconnect `/tick unfreeze`) before exiting,
 * guard against duplicate signals, and enforce a bounded timeout so processes never hang.
 */
export function installShutdownHandlers(
  stopFn: (reason: string) => Promise<void>,
  logger: Logger,
  timeoutMs = 12_000,
): () => void {
  let shuttingDown = false;
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'];

  const handle = (sig: NodeJS.Signals) => {
    if (shuttingDown) {
      logger.warn(`[CLI] Received second ${sig}; forcing immediate exit.`);
      process.exit(130);
    }
    shuttingDown = true;
    logger.info(`[CLI] Received ${sig}; unfreezing ticks & disconnecting gracefully...`);

    const forceTimer = setTimeout(() => {
      logger.error(`[CLI] Graceful shutdown exceeded ${timeoutMs}ms; exiting.`);
      process.exit(1);
    }, timeoutMs);
    forceTimer.unref?.();

    void (async () => {
      let exitCode = 0;
      try {
        await stopFn(sig);
      } catch (err) {
        logger.error(`[CLI] Shutdown error: ${(err as Error).message}`);
        exitCode = 1;
      } finally {
        clearTimeout(forceTimer);
        await flushLogger(logger);
        process.exit(exitCode);
      }
    })();
  };

  const listeners = new Map<NodeJS.Signals, () => void>();
  for (const sig of signals) {
    const fn = () => handle(sig);
    listeners.set(sig, fn);
    process.on(sig, fn);
  }

  return () => {
    for (const [sig, fn] of listeners) {
      process.off(sig, fn);
    }
  };
}

function printBanner(): void {
  console.log('');
  console.log('  ╔══════════════════════════════════════════════╗');
  console.log('  ║   ADA · Physics-Only Spectator Companion     ║');
  console.log('  ║   Java · Bedrock · Sisters · AES/RSA/SHA     ║');
  console.log('  ╚══════════════════════════════════════════════╝');
  console.log('');
}

function printHelp(): void {
  printBanner();
  console.log('Usage: ada <command> [options]');
  console.log('');
  console.log('Commands:');
  console.log('  start [-c path]              Start Ada (and Sisters if enabled) with SIGTERM/SIGINT unfreeze');
  console.log('  init [-o dir]                Confirm the ready-to-edit modular config/ YAML directory');
  console.log('  validate [-c path]           Validate YAML configuration and show redacted summary');
  console.log('  catalog                      List all 124 physics-only choreography actions');
  console.log('  sisters [-c path]            Display configured Sisters roster, seed, and PM rules');
  console.log('  phrases                      Show statistics for the natural player private-message bank');
  console.log('  keygen [-c path] [--bits N]  Generate RSA-2048/3072/4096 keypair (0600 private key)');
  console.log('  vault <set|get|list|delete>  Manage AES-256-GCM encrypted secrets vault (ADA_VAULT_KEY)');
  console.log('  encrypt <text>               Encrypt plaintext with AES-256-GCM (ADA_VAULT_KEY)');
  console.log('  decrypt <envelope>           Decrypt AES-256-GCM envelope (ADA_VAULT_KEY)');
  console.log('  sign <file> [-c path]        Sign a file using RSA-PSS SHA-256');
  console.log('  verify <file> <sig> [-c]     Verify an RSA-PSS SHA-256 signature');
  console.log('  sign-config [-c path]        Sign modular config/*.yaml manifest (RSA-PSS + SHA-512)');
  console.log('  verify-config [-c path]      Verify signed config integrity manifest');
  console.log('  checkpoint-audit [-c path]   Emit RSA-PSS signed SHA-512 audit checkpoint for off-box anchoring');
  console.log('  verify-audit [-c path]       Verify SHA-512 (or legacy SHA-256) hash-chained audit ledger');
  console.log('  doctor [-c path]             Inspect Node, config, auth-cache encryption, keys, vault, and audit');
  console.log('');
}

async function main(): Promise<void> {
  loadDotEnvIfPresent();
  const args = process.argv.slice(2);
  const cmd = args[0] ?? 'help';
  const configPath = getFlag(args, '-c') ?? getFlag(args, '--config');

  switch (cmd) {
    case 'help':
    case '-h':
    case '--help':
      printHelp();
      return;

    case 'init': {
      const targetDir = path.resolve(getFlag(args, '-o') ?? './config');
      const configFile = path.join(targetDir, 'config.yaml');
      if (fs.existsSync(configFile)) {
        console.log(
          `Modular config already ready to edit under ${targetDir} (edit bot.yaml, sisters.yaml, world.yaml, etc.).`,
        );
        return;
      }
      console.log(
        `Config directory not found at ${targetDir}. Clone the repository config/ directory to start editing.`,
      );
      return;
    }

    case 'validate': {
      const config = loadConfig({ configPath, resolveVaultSecrets: false });
      console.log('Configuration valid.');
      console.log(JSON.stringify(redactConfig(config), null, 2));
      return;
    }

    case 'catalog': {
      const summary = getCatalogSummary();
      console.log(`Total actions: ${summary.total} (${summary.spectatorReady} spectator-ready)`);
      console.log('');
      for (const [category, count] of Object.entries(summary.byCategory)) {
        console.log(`── ${category.toUpperCase()} (${count}) ──`);
        for (const action of CHOREOGRAPHY_CATALOG.filter((a) => a.category === category)) {
          console.log(`  • ${action.id.padEnd(32)} [${action.mode.padEnd(9)}] ${action.label} — ${action.description}`);
        }
        console.log('');
      }
      return;
    }

    case 'sisters': {
      const config = loadConfig({ configPath, resolveVaultSecrets: false });
      const s = config.sisters;
      const previewAvail =
        s.seed !== null ? new Map(evaluateMultiDayAvailability(s.seed, s.roster, s).map((a) => [a.name, a])) : null;
      console.log(`Sisters enabled:     ${s.enabled}`);
      console.log(`Max active sisters:  ${Math.min(2, s.maxActiveSisters)} (hard cap: 2)`);
      console.log(`Ada 24/7 primary:    ${s.keepAda24x7} (breaks enabled: ${s.adaBreakEnabled})`);
      console.log(
        `Session bands:       quick ${s.sceneMinMinutes}-${s.sceneMaxMinutes}m | medium ${s.adaStayMinMinutes}-95m | long ${s.longSessionMinMinutes}-${s.longSessionMaxMinutes}m`,
      );
      console.log(
        `Multi-day breaks:    ${s.multiDayAbsenceEnabled ? `enabled (${s.absenceMinDays}-${s.absenceMaxDays}d, max ${s.absenceMaxSimultaneous} away, chance=${s.absenceChance})` : 'disabled'}`,
      );
      console.log(`All-leave gap:       ${s.emptyGapEnabled ? `${s.emptyGapMinMs}-${s.emptyGapMaxMs}ms` : 'disabled'}`);
      console.log(`Seed:                ${s.seed === null ? 'random (generated on start)' : s.seed}`);
      console.log(
        `Private chat:        ${s.privateChat.enabled ? `/${s.privateChat.command} (includeAda=${s.privateChat.includeAda}, randomWordChance=${s.privateChat.randomWordChance})` : 'disabled'}`,
      );
      console.log('');
      console.log(
        `Primary: ${config.bot.name} (${config.bot.username}, ${config.bot.edition}, auth=${config.bot.auth})`,
      );
      console.log('Roster:');
      for (const m of s.roster) {
        const av = previewAvail?.get(m.name);
        const avText = av ? (av.available ? 'available' : `away until ${av.awayUntil}`) : 'seed-dependent';
        console.log(
          `  • ${m.name.padEnd(10)} user=${m.username.padEnd(18)} personality=${m.personality.padEnd(9)} weight=${m.joinWeight} auth=${m.auth ?? config.bot.auth} status=${avText}`,
        );
      }
      return;
    }

    case 'phrases': {
      const stats = getPhraseStats();
      console.log(`Total handcrafted player phrases: ${stats.total}`);
      console.log(`  • common (shared): ${stats.common}`);
      for (const [bot, count] of Object.entries(stats.perBot)) {
        console.log(`  • ${bot.padEnd(16)} ${count} unique personality phrases`);
      }
      console.log('  • + unscripted random words via random-words generator');
      console.log('');
      console.log('By category:');
      for (const [cat, count] of Object.entries(stats.byCategory)) {
        console.log(`  • ${cat.padEnd(14)} ${count}`);
      }
      return;
    }

    case 'keygen': {
      const config = loadConfig({ configPath, resolveVaultSecrets: false });
      const bitsRaw = Number.parseInt(getFlag(args, '--bits') ?? String(config.security.rsaKeyBits), 10);
      if (bitsRaw !== 2048 && bitsRaw !== 3072 && bitsRaw !== 4096) {
        throw new Error('--bits must be 2048, 3072, or 4096');
      }
      const pair = generateRsaKeyPair(bitsRaw);
      saveRsaKeyPair(pair, config.security.rsaPrivateKeyPath, config.security.rsaPublicKeyPath);
      console.log(`Generated RSA-${bitsRaw} keypair.`);
      console.log(`  Private key (0600): ${config.security.rsaPrivateKeyPath}`);
      console.log(`  Public key  (0644): ${config.security.rsaPublicKeyPath}`);
      console.log(`  SHA-256 fingerprint: ${pair.fingerprint}`);
      return;
    }

    case 'vault': {
      const sub = args[1];
      const key = args[2];
      const val = args[3];
      const vaultKey = process.env.ADA_VAULT_KEY;
      if (!vaultKey) throw new Error('Set ADA_VAULT_KEY environment variable first.');
      const config = loadConfig({ configPath, resolveVaultSecrets: false });
      const vault = new SecretVault(config.security.vaultPath, vaultKey);
      if (sub === 'set' && key && val !== undefined) {
        vault.set(key, val);
        console.log(`Stored encrypted secret "${key}" in ${config.security.vaultPath}`);
      } else if (sub === 'get' && key) {
        const result = vault.get(key);
        if (result === undefined) throw new Error(`Secret "${key}" not found.`);
        console.log(result);
      } else if (sub === 'delete' && key) {
        const deleted = vault.delete(key);
        console.log(deleted ? `Deleted "${key}".` : `Secret "${key}" not found.`);
      } else if (sub === 'list') {
        const keys = vault.listKeys();
        console.log(keys.length === 0 ? 'Vault is empty.' : keys.join('\n'));
      } else {
        throw new Error('Usage: ada vault <set KEY VALUE | get KEY | delete KEY | list>');
      }
      return;
    }

    case 'encrypt': {
      const text = args[1];
      const vaultKey = process.env.ADA_VAULT_KEY;
      if (!text || !vaultKey) throw new Error('Usage: ADA_VAULT_KEY=... ada encrypt "<plaintext>"');
      console.log(encryptAesGcm(text, vaultKey));
      return;
    }

    case 'decrypt': {
      const envelope = args[1];
      const vaultKey = process.env.ADA_VAULT_KEY;
      if (!envelope || !vaultKey) throw new Error('Usage: ADA_VAULT_KEY=... ada decrypt "<envelope>"');
      console.log(decryptAesGcm(envelope, vaultKey));
      return;
    }

    case 'sign': {
      const file = args[1];
      if (!file) throw new Error('Usage: ada sign <file> [-c config.yaml]');
      const config = loadConfig({ configPath, resolveVaultSecrets: false });
      const privateKey = fs.readFileSync(config.security.rsaPrivateKeyPath, 'utf8');
      const data = fs.readFileSync(file);
      console.log(signRsaPss(data, privateKey));
      return;
    }

    case 'verify': {
      const file = args[1];
      const sig = args[2];
      if (!file || !sig) throw new Error('Usage: ada verify <file> <base64-signature> [-c config.yaml]');
      const config = loadConfig({ configPath, resolveVaultSecrets: false });
      const publicKey = fs.readFileSync(config.security.rsaPublicKeyPath, 'utf8');
      const data = fs.readFileSync(file);
      const ok = verifyRsaPss(data, sig, publicKey);
      console.log(ok ? 'VALID RSA-PSS signature.' : 'INVALID signature!');
      if (!ok) process.exitCode = 1;
      return;
    }

    case 'sign-config': {
      const config = loadConfig({ configPath, resolveVaultSecrets: false });
      const resolvedCfg = path.resolve(configPath ?? process.env.ADA_CONFIG_PATH ?? './config/config.yaml');
      const priv = fs.readFileSync(config.security.rsaPrivateKeyPath, 'utf8');
      const pub = fs.readFileSync(config.security.rsaPublicKeyPath, 'utf8');
      const manifest = signConfigManifest(resolvedCfg, priv, pub, config.security.configManifestPath);
      console.log(`Signed ${Object.keys(manifest.files).length} config file(s) with RSA-PSS + SHA-512.`);
      console.log(`  Manifest:        ${config.security.configManifestPath}`);
      console.log(`  Key fingerprint: ${manifest.keyFingerprint.slice(0, 16)}...`);
      return;
    }

    case 'verify-config': {
      const config = loadConfig({ configPath, resolveVaultSecrets: false });
      const resolvedCfg = path.resolve(configPath ?? process.env.ADA_CONFIG_PATH ?? './config/config.yaml');
      const pub = fs.readFileSync(config.security.rsaPublicKeyPath, 'utf8');
      const res = verifyConfigManifest(resolvedCfg, pub, config.security.configManifestPath);
      if (res.valid) {
        console.log(`Config integrity VALID (${res.filesChecked} files, key=${res.keyFingerprint?.slice(0, 16)}...).`);
      } else {
        console.error(`Config integrity FAILED: ${res.reason}`);
        process.exitCode = 1;
      }
      return;
    }

    case 'checkpoint-audit': {
      const config = loadConfig({ configPath, resolveVaultSecrets: false });
      const chain = new AuditChain(config.security.auditLogPath);
      const priv = fs.existsSync(config.security.rsaPrivateKeyPath)
        ? fs.readFileSync(config.security.rsaPrivateKeyPath, 'utf8')
        : undefined;
      const pub = fs.existsSync(config.security.rsaPublicKeyPath)
        ? fs.readFileSync(config.security.rsaPublicKeyPath, 'utf8')
        : undefined;
      console.log(JSON.stringify(chain.createSignedCheckpoint(priv, pub), null, 2));
      return;
    }

    case 'verify-audit': {
      const config = loadConfig({ configPath, resolveVaultSecrets: false });
      const chain = new AuditChain(config.security.auditLogPath);
      const result = chain.verify();
      if (result.valid) {
        console.log(`Audit chain VALID (${result.totalEntries} entries verified, algo=${result.algo ?? 'sha512'}).`);
      } else {
        console.error(
          `Audit chain BROKEN at index ${result.brokenAtIndex}: ${result.reason} (${result.totalEntries} entries)`,
        );
        process.exitCode = 1;
      }
      return;
    }

    case 'doctor': {
      printBanner();
      const config = loadConfig({ configPath, resolveVaultSecrets: false });
      const resolvedCfg = path.resolve(configPath ?? process.env.ADA_CONFIG_PATH ?? './config/config.yaml');
      const summary = getCatalogSummary();
      const phraseStats = getPhraseStats();
      const hasEnvFile = fs.existsSync(path.resolve('.env'));
      const hasVaultKey = Boolean(process.env.ADA_VAULT_KEY);
      const hasPriv = fs.existsSync(config.security.rsaPrivateKeyPath);
      const hasPub = fs.existsSync(config.security.rsaPublicKeyPath);
      const hasVault = fs.existsSync(config.security.vaultPath);
      const hasAuthCache = fs.existsSync(config.bot.authCacheDir);
      const auditResult = new AuditChain(config.security.auditLogPath).verify();

      const authCacheProbe = new EncryptedAuthCache({
        baseDir: config.bot.authCacheDir,
        botLabel: config.bot.name,
        edition: config.bot.edition,
        vaultPassphrase: process.env.ADA_VAULT_KEY,
        rsaPublicKeyPath: config.security.rsaPublicKeyPath,
        rsaPrivateKeyPath: config.security.rsaPrivateKeyPath,
        preferTmpfs: config.security.preferTmpfsAuthCache,
      });

      const cfgManifestOk =
        hasPub && fs.existsSync(config.security.configManifestPath)
          ? verifyConfigManifest(
              resolvedCfg,
              fs.readFileSync(config.security.rsaPublicKeyPath, 'utf8'),
              config.security.configManifestPath,
            )
          : null;

      const checkPerms = (p: string): string => {
        if (process.platform === 'win32') return 'present';
        const mode = fs.statSync(p).mode & 0o777;
        const octal = mode.toString(8).padStart(3, '0');
        return (mode & 0o077) === 0
          ? `present (mode ${octal} OK)`
          : `present (WARNING: mode ${octal}, recommend 0600/0700)`;
      };

      // Live in-memory cryptographic self-test (no secrets written to disk)
      const probeKey = crypto.randomBytes(32).toString('base64');
      const probePayload = `ada-self-test-${crypto.randomBytes(6).toString('hex')}`;
      const roundTripOk = decryptAesGcm(encryptAesGcm(probePayload, probeKey), probeKey) === probePayload;
      const hashOk = sha512('ada').length === 128;
      const targetDisplay = config.bot.host.startsWith('enc:')
        ? '[vault-encrypted]'
        : `${config.bot.host}:${config.bot.port}`;
      const wh = config.integrations.discord;
      const webhookSummary = !wh.enabled
        ? 'disabled'
        : wh.webhookMode === 'relay' ||
            (wh.webhookMode === 'auto' && wh.statusWebhook && !isNativeDiscordWebhook(wh.statusWebhook))
          ? 'custom relay (HMAC-SHA256 + SHA-512)'
          : 'native Discord (custom HMAC headers omitted)';

      console.log(`Node.js:          ${process.version}`);
      console.log(
        `.env file:        ${hasEnvFile ? 'present (auto-loaded)' : 'not present (optional; copy .env.example)'}`,
      );
      console.log(`ADA_VAULT_KEY:    ${hasVaultKey ? 'set' : 'unset'}`);
      console.log(`Edition:          ${config.bot.edition} (${config.bot.version})`);
      console.log(
        `Auth mode:        ${config.bot.auth}${config.bot.edition === 'bedrock' ? ` (platform=${config.bot.bedrockAuthPlatform})` : ''}`,
      );
      console.log(
        `Auth cache mode:  ${authCacheProbe.getMode()}${authCacheProbe.isEncrypted() ? ' (encrypted at rest)' : ' (run: ada keygen or set ADA_VAULT_KEY)'}`,
      );
      console.log(
        `Auth cache dir:   ${hasAuthCache ? checkPerms(config.bot.authCacheDir) : 'not created yet (ephemeral /dev/shm or 0700)'}`,
      );
      console.log(`Target:           ${targetDisplay}`);
      console.log(
        `Auto-rejoin:      ${config.lifecycle.autoReconnect} (base=${config.lifecycle.reconnectBaseMs}ms, max=${config.lifecycle.reconnectMaxMs}ms, maxFailures=${config.lifecycle.maxConsecutiveFailures})`,
      );
      console.log(`Spectator-only:   ${config.bot.spectatorOnly}`);
      console.log(
        `Sisters mode:     ${config.sisters.enabled ? `enabled (${config.sisters.roster.map((r) => r.name).join(', ')})` : 'disabled'}`,
      );
      console.log(
        `Pathfinding:      ${config.world.pathfinding.enabled ? 'enabled (3D A* + mineflayer-pathfinder)' : 'disabled'}`,
      );
      console.log(
        `Pre-leave unfreeze: ${config.world.tickFreeze.unfreezeBeforeDisconnect} (force=${config.world.tickFreeze.forceUnfreezeBeforeDisconnect})`,
      );
      console.log(`Choreography:     ${summary.total} actions (${summary.spectatorReady} spectator-ready)`);
      console.log(`Player phrases:   ${phraseStats.total} natural PM phrases`);
      console.log(`Crypto self-test: ${roundTripOk && hashOk ? 'PASS (AES-256-GCM + SHA-512)' : 'FAIL'}`);
      console.log(
        `RSA private key:  ${hasPriv ? checkPerms(config.security.rsaPrivateKeyPath) : 'missing (run: ada keygen)'}`,
      );
      console.log(
        `RSA public key:   ${hasPub ? `present (${getPublicKeyFingerprint(fs.readFileSync(config.security.rsaPublicKeyPath, 'utf8')).slice(0, 16)}...)` : 'missing'}`,
      );
      console.log(
        `Config manifest:  ${cfgManifestOk === null ? 'unsigned (run: ada sign-config)' : cfgManifestOk.valid ? `valid (${cfgManifestOk.filesChecked} files)` : `FAILED (${cfgManifestOk.reason})`}`,
      );
      console.log(`AES vault:        ${hasVault ? checkPerms(config.security.vaultPath) : 'not initialized yet'}`);
      console.log(
        `Audit ledger:     ${auditResult.valid ? `valid (${auditResult.totalEntries} entries, ${auditResult.algo ?? 'sha512'})` : `BROKEN (${auditResult.reason})`}`,
      );
      console.log(`Webhook mode:     ${webhookSummary}`);
      if (!roundTripOk || !hashOk || !auditResult.valid || (cfgManifestOk !== null && !cfgManifestOk.valid)) {
        process.exitCode = 1;
      }
      return;
    }

    case 'start': {
      printBanner();
      const config = loadConfig({ configPath });
      const logger = createLogger(config.logging);
      const resolvedCfg = path.resolve(configPath ?? process.env.ADA_CONFIG_PATH ?? './config/config.yaml');
      if (config.security.requireSignedConfig) {
        if (!fs.existsSync(config.security.rsaPublicKeyPath)) {
          throw new Error(
            `security.requireSignedConfig=true, but RSA public key is missing: ${config.security.rsaPublicKeyPath}`,
          );
        }
        const pub = fs.readFileSync(config.security.rsaPublicKeyPath, 'utf8');
        const check = verifyConfigManifest(resolvedCfg, pub, config.security.configManifestPath);
        if (!check.valid) {
          throw new Error(`Config integrity verification failed: ${check.reason}`);
        }
        logger.info(`[Security] Signed config manifest verified (${check.filesChecked} files, RSA-PSS + SHA-512).`);
      }

      const runner: { stop: (reason?: string) => Promise<void>; start: () => Promise<void> } = config.sisters.enabled
        ? new SistersOrchestrator({ config, logger })
        : new AdaApplication({ config, logger });

      installShutdownHandlers((sig) => runner.stop(sig), logger, 12_000);

      process.once('uncaughtException', (err) => {
        logger.error(`[CLI] Uncaught exception: ${err.message}`);
        void runner.stop('uncaughtException').finally(() => {
          void flushLogger(logger).finally(() => process.exit(1));
        });
      });
      process.once('unhandledRejection', (reason) => {
        logger.error(`[CLI] Unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`);
      });

      await runner.start();
      return;
    }

    default:
      console.error(`Unknown command: ${cmd}`);
      printHelp();
      process.exitCode = 1;
  }
}

const isMainModule =
  typeof process.argv[1] === 'string' && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  main().catch((err: unknown) => {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
