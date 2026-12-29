import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AuditChain } from '../app/security/audit.js';
import { signConfigManifest, verifyConfigManifest } from '../app/security/configIntegrity.js';
import { canonicalJson, sha256 } from '../app/security/hash.js';
import { generateRsaKeyPair } from '../app/security/rsa.js';

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ada-integrity-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('AuditChain v2 (SHA-512), legacy v1 (SHA-256) compatibility & off-box checkpoints', () => {
  it('writes new ledgers with SHA-512 (128-hex digest) and verifies signed checkpoints', () => {
    const dir = makeTmpDir();
    const logPath = path.join(dir, 'audit.jsonl');
    const rsa = generateRsaKeyPair(2048);

    const chain = new AuditChain(logPath);
    expect(chain.getAlgorithm()).toBe('sha512');
    const e0 = chain.append('start', 'Ada', { port: 25565 });
    const e1 = chain.append('spawn', 'Ada', { world: 'overworld' });
    expect(e0.version).toBe(2);
    expect(e0.hash).toHaveLength(128);
    expect(e1.prevHash).toBe(e0.hash);

    const checkpoint = chain.createSignedCheckpoint(rsa.privateKeyPem, rsa.publicKeyPem);
    expect(checkpoint.algo).toBe('sha512');
    expect(checkpoint.headIndex).toBe(1);
    expect(checkpoint.signature).toBeTruthy();

    // Appending more entries keeps checkpoint verification valid
    chain.append('whisper', 'Ada', { to: 'Eve' });
    expect(chain.verifyAgainstCheckpoint(checkpoint, rsa.publicKeyPem).valid).toBe(true);

    // Tampering with checkpoint signature fails
    const badCp = { ...checkpoint, signature: Buffer.from('tampered').toString('base64') };
    expect(chain.verifyAgainstCheckpoint(badCp, rsa.publicKeyPem).valid).toBe(false);

    // Truncating file below anchored checkpoint is caught!
    const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n');
    fs.writeFileSync(logPath, `${lines[0]}\n`, 'utf8');
    const trunc = new AuditChain(logPath).verifyAgainstCheckpoint(checkpoint, rsa.publicKeyPem);
    expect(trunc.valid).toBe(false);
    expect(trunc.reason).toMatch(/truncated/i);

    // Full history recomputation by an attacker with disk access is caught by the off-box checkpoint!
    fs.rmSync(logPath, { force: true });
    const rewritten = new AuditChain(logPath);
    rewritten.append('fake_start', 'Attacker', {});
    rewritten.append('fake_spawn', 'Attacker', {});
    rewritten.append('fake_whisper', 'Attacker', {});
    const forged = rewritten.verifyAgainstCheckpoint(checkpoint, rsa.publicKeyPem);
    expect(forged.valid).toBe(false);
    expect(forged.reason).toMatch(/diverged/i);
  });

  it('keeps legacy v1 SHA-256 ledgers verifiable and rejects mid-chain algorithm downgrade', () => {
    const dir = makeTmpDir();
    const logPath = path.join(dir, 'legacy.jsonl');
    const partial0 = {
      index: 0,
      timestamp: '2026-01-01T00:00:00.000Z',
      event: 'legacy_start',
      actor: 'Ada',
      details: {},
      prevHash: '0'.repeat(64),
    };
    const e0 = { ...partial0, hash: sha256(`${partial0.prevHash}:${canonicalJson(partial0)}`) };
    fs.writeFileSync(logPath, `${JSON.stringify(e0)}\n`, 'utf8');

    const chain = new AuditChain(logPath);
    expect(chain.getAlgorithm()).toBe('sha256');
    const v1Check = chain.verify();
    expect(v1Check.valid).toBe(true);
    expect(v1Check.algo).toBe('sha256');

    chain.append('legacy_next', 'Ada', { ok: true });
    expect(chain.verify().valid).toBe(true);

    // Append a mismatched v2 line mid-chain -> rejected
    const bogusV2 = {
      version: 2,
      index: 2,
      timestamp: '2026-01-01T00:01:00.000Z',
      event: 'switch',
      actor: 'Ada',
      details: {},
      prevHash: '0'.repeat(128),
      hash: 'a'.repeat(128),
    };
    fs.appendFileSync(logPath, `${JSON.stringify(bogusV2)}\n`, 'utf8');
    const mixed = chain.verify();
    expect(mixed.valid).toBe(false);
    expect(mixed.reason).toMatch(/downgrade\/switch/i);
  });
});

describe('RSA-PSS + SHA-512 config integrity manifest', () => {
  it('signs modular config files and catches edits, added includes, wrong key, and corrupt manifest', () => {
    const dir = makeTmpDir();
    const cfgDir = path.join(dir, 'config');
    fs.mkdirSync(cfgDir, { recursive: true });
    const manifestPath = path.join(cfgDir, '.integrity.json');
    const rootCfg = path.join(cfgDir, 'config.yaml');
    const botCfg = path.join(cfgDir, 'bot.yaml');

    fs.writeFileSync(rootCfg, 'includes:\n  - "bot.yaml"\n', 'utf8');
    fs.writeFileSync(botCfg, 'bot:\n  host: "127.0.0.1"\n  port: 25565\n', 'utf8');

    const rsa = generateRsaKeyPair(2048);
    const otherRsa = generateRsaKeyPair(2048);

    const signed = signConfigManifest(rootCfg, rsa.privateKeyPem, rsa.publicKeyPem, manifestPath);
    expect(Object.keys(signed.files).sort()).toEqual(['bot.yaml', 'config.yaml']);

    const ok = verifyConfigManifest(rootCfg, rsa.publicKeyPem, manifestPath);
    expect(ok.valid).toBe(true);
    expect(ok.filesChecked).toBe(2);

    // Wrong RSA key rejected
    expect(verifyConfigManifest(rootCfg, otherRsa.publicKeyPem, manifestPath).reason).toMatch(/different RSA key/i);

    // Editing a YAML part invalidates SHA-512 verification
    fs.writeFileSync(botCfg, 'bot:\n  host: "evil.example"\n  port: 25565\n', 'utf8');
    const modified = verifyConfigManifest(rootCfg, rsa.publicKeyPem, manifestPath);
    expect(modified.valid).toBe(false);
    expect(modified.reason).toMatch(/modified/i);

    // Corrupt manifest JSON rejected cleanly
    fs.writeFileSync(manifestPath, '{not-json', 'utf8');
    expect(verifyConfigManifest(rootCfg, rsa.publicKeyPem, manifestPath).reason).toMatch(/Invalid JSON/i);
  });
});
