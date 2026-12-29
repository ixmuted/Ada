#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHOREOGRAPHY_CATALOG, getCatalogSummary } from './choreography/catalog.js';
import { loadConfig, redactConfig } from './config/loader.js';
import { createLogger } from './core/logger.js';
import { AdaApplication } from './index.js';
import { decryptAesGcm, encryptAesGcm } from './security/aes.js';
import { AuditChain } from './security/audit.js';
import { generateRsaKeyPair, getPublicKeyFingerprint, saveRsaKeyPair, signRsaPss, verifyRsaPss } from './security/rsa.js';
import { SecretVault } from './security/vault.js';

function getFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function printBanner(): void {
  console.log('');
  console.log('  ╔══════════════════════════════════════════════╗');
  console.log('  ║   ADA · Physics-Only Spectator Companion     ║');
  console.log('  ║   Java (Mineflayer) · Bedrock · AES/RSA/SHA  ║');
  console.log('  ╚══════════════════════════════════════════════╝');
  console.log('');
}

function printHelp(): void {
  printBanner();
  console.log('Usage: ada <command> [options]');
  console.log('');
  console.log('Commands:');
  console.log('  start [-c path]              Start Ada with graceful SIGINT/SIGTERM handling');
  console.log('  init [-o path] [--force]     Copy config.example.yaml to config/config.yaml');
  console.log('  validate [-c path]           Validate YAML configuration and show redacted summary');
  console.log('  catalog                      List all 124 physics-only choreography actions');
  console.log('  keygen [-c path] [--bits N]  Generate RSA-2048/3072/4096 keypair (0600 private key)');
  console.log('  vault <set|get|list|delete>  Manage AES-256-GCM encrypted secrets vault (ADA_VAULT_KEY)');
  console.log('  encrypt <text>               Encrypt plaintext with AES-256-GCM (ADA_VAULT_KEY)');
  console.log('  decrypt <envelope>           Decrypt AES-256-GCM envelope (ADA_VAULT_KEY)');
  console.log('  sign <file> [-c path]        Sign a file using RSA-PSS SHA-256');
  console.log('  verify <file> <sig> [-c]     Verify an RSA-PSS SHA-256 signature');
  console.log('  verify-audit [-c path]       Verify SHA-256 hash-chained audit ledger integrity');
  console.log('  doctor [-c path]             Inspect Node, config, crypto keys, vault, and audit status');
  console.log('');
}

async function main(): Promise<void> {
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
      const target = path.resolve(getFlag(args, '-o') ?? './config/config.yaml');
      const force = args.includes('--force');
      const selfDir = path.dirname(fileURLToPath(import.meta.url));
      const candidates = [
        path.resolve('./config/config.example.yaml'),
        path.resolve(selfDir, '../config/config.example.yaml'),
      ];
      const template = candidates.find((p) => fs.existsSync(p));
      if (!template) throw new Error('Could not locate config/config.example.yaml');
      if (fs.existsSync(target) && !force) {
        console.log(`Config already exists at ${target} (use --force to overwrite).`);
        return;
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(template, target);
      console.log(`Initialized config at ${target}`);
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

    case 'verify-audit': {
      const config = loadConfig({ configPath, resolveVaultSecrets: false });
      const chain = new AuditChain(config.security.auditLogPath);
      const result = chain.verify();
      if (result.valid) {
        console.log(`Audit chain VALID (${result.totalEntries} entries verified).`);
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
      const summary = getCatalogSummary();
      const hasPriv = fs.existsSync(config.security.rsaPrivateKeyPath);
      const hasPub = fs.existsSync(config.security.rsaPublicKeyPath);
      const hasVault = fs.existsSync(config.security.vaultPath);
      const auditResult = new AuditChain(config.security.auditLogPath).verify();

      console.log(`Node.js:          ${process.version}`);
      console.log(`Edition:          ${config.bot.edition} (${config.bot.version})`);
      console.log(`Auth mode:        ${config.bot.auth}`);
      console.log(`Target:           ${config.bot.host}:${config.bot.port}`);
      console.log(`Spectator-only:   ${config.bot.spectatorOnly}`);
      console.log(`Choreography:     ${summary.total} actions (${summary.spectatorReady} spectator-ready)`);
      console.log(`RSA private key:  ${hasPriv ? 'present' : 'missing (run: ada keygen)'}`);
      console.log(
        `RSA public key:   ${hasPub ? `present (${getPublicKeyFingerprint(fs.readFileSync(config.security.rsaPublicKeyPath, 'utf8')).slice(0, 16)}...)` : 'missing'}`,
      );
      console.log(`AES vault:        ${hasVault ? 'present' : 'not initialized yet'}`);
      console.log(`Audit ledger:     ${auditResult.valid ? `valid (${auditResult.totalEntries} entries)` : `BROKEN (${auditResult.reason})`}`);
      return;
    }

    case 'start': {
      printBanner();
      const config = loadConfig({ configPath });
      const logger = createLogger(config.logging);
      const app = new AdaApplication({ config, logger });

      const onSignal = (sig: string) => {
        logger.info(`[CLI] Received ${sig}; stopping gracefully...`);
        void app.stop(sig).finally(() => process.exit(0));
      };
      process.once('SIGINT', () => onSignal('SIGINT'));
      process.once('SIGTERM', () => onSignal('SIGTERM'));

      await app.start();
      return;
    }

    default:
      console.error(`Unknown command: ${cmd}`);
      printHelp();
      process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
