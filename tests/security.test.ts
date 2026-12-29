import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  decryptAesGcm,
  decryptAesGcmWithKey,
  encryptAesGcm,
  encryptAesGcmWithKey,
  isAesEnvelope,
} from '../app/security/aes.js';
import { AuditChain } from '../app/security/audit.js';
import {
  canonicalJson,
  escapeRegex,
  hmacSha256,
  sha256,
  sha512,
  timingSafeEqualStr,
  verifyHmacSha256,
} from '../app/security/hash.js';
import {
  decryptHybridEnvelope,
  decryptRsaOaep,
  encryptHybridEnvelope,
  encryptRsaOaep,
  generateRsaKeyPair,
  saveRsaKeyPair,
  signRsaPss,
  verifyRsaPss,
} from '../app/security/rsa.js';
import { SecretVault } from '../app/security/vault.js';

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ada-sec-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Security: Hash & HMAC', () => {
  it('computes SHA-256 and SHA-512 digests accurately', () => {
    expect(sha256('ada')).toMatch(/^[a-f0-9]{64}$/);
    expect(sha512('ada')).toMatch(/^[a-f0-9]{128}$/);
  });

  it('signs and verifies HMAC-SHA256 in constant time', () => {
    const mac = hmacSha256('secret-key', 'payload');
    expect(verifyHmacSha256('secret-key', 'payload', mac)).toBe(true);
    expect(verifyHmacSha256('wrong-key', 'payload', mac)).toBe(false);
    expect(verifyHmacSha256('secret-key', 'tampered', mac)).toBe(false);
    expect(timingSafeEqualStr('abc', 'abcd')).toBe(false);
  });

  it('canonicalizes JSON keys deterministically and escapes regex metacharacters', () => {
    expect(canonicalJson({ b: 2, a: [1, { d: 4, c: 3 }] })).toBe('{"a":[1,{"c":3,"d":4}],"b":2}');
    expect(escapeRegex('a+b*(c)?^$[d]|\\')).toBe('a\\+b\\*\\(c\\)\\?\\^\\$\\[d\\]\\|\\\\');
  });
});

describe('Security: AES-256-GCM', () => {
  it('round-trips passphrase-derived AES-256-GCM with AAD and rejects tampering', () => {
    const env = encryptAesGcm('hello spectator world', 'super-secret-pass', 'aad-context');
    expect(isAesEnvelope(env)).toBe(true);
    expect(decryptAesGcm(env, 'super-secret-pass', 'aad-context')).toBe('hello spectator world');
    expect(() => decryptAesGcm(env, 'wrong-pass', 'aad-context')).toThrow();
    expect(() => decryptAesGcm(env, 'super-secret-pass', 'wrong-aad')).toThrow();

    const parts = env.split(':');
    parts[4] = Buffer.from('corrupted').toString('base64');
    expect(() => decryptAesGcm(parts.join(':'), 'super-secret-pass', 'aad-context')).toThrow();
  });

  it('round-trips raw 256-bit key AES-256-GCM', () => {
    const key = crypto.randomBytes(32);
    const env = encryptAesGcmWithKey('binary-secret', key, 'hdr');
    expect(decryptAesGcmWithKey(env, key, 'hdr').toString('utf8')).toBe('binary-secret');
    expect(() => decryptAesGcmWithKey(env, crypto.randomBytes(32), 'hdr')).toThrow();
  });
});

describe('Security: RSA-OAEP, Hybrid Envelope & RSA-PSS', () => {
  it('generates keypair, persists with 0600 private mode, encrypts hybrid payloads, and verifies PSS signatures', () => {
    const dir = makeTmpDir();
    const pair = generateRsaKeyPair(2048);
    const privPath = path.join(dir, 'priv.pem');
    const pubPath = path.join(dir, 'pub.pem');
    saveRsaKeyPair(pair, privPath, pubPath);

    const mode = fs.statSync(privPath).mode & 0o777;
    expect(mode).toBe(0o600);

    const smallCt = encryptRsaOaep('short-token', pair.publicKeyPem);
    expect(decryptRsaOaep(smallCt, pair.privateKeyPem).toString('utf8')).toBe('short-token');

    const longPlaintext = 'Ada!'.repeat(1000);
    const hybrid = encryptHybridEnvelope(longPlaintext, pair.publicKeyPem, 'ada-hybrid');
    expect(decryptHybridEnvelope(hybrid, pair.privateKeyPem)).toBe(longPlaintext);

    const sig = signRsaPss(longPlaintext, pair.privateKeyPem);
    expect(verifyRsaPss(longPlaintext, sig, pair.publicKeyPem)).toBe(true);
    expect(verifyRsaPss(`${longPlaintext}!`, sig, pair.publicKeyPem)).toBe(false);
  });
});

describe('Security: SecretVault & AuditChain', () => {
  it('stores, resolves, lists, and deletes AES-256-GCM encrypted vault secrets', () => {
    const dir = makeTmpDir();
    const vaultPath = path.join(dir, 'vault.enc');
    const vault = new SecretVault(vaultPath, 'master-passphrase-123');
    vault.set('webhook', 'https://discord.example/hook');
    expect(vault.listKeys()).toEqual(['webhook']);
    expect(vault.resolveRef('enc:webhook')).toBe('https://discord.example/hook');
    expect(vault.resolveRef('plain-value')).toBe('plain-value');

    const reloaded = new SecretVault(vaultPath, 'master-passphrase-123');
    expect(reloaded.get('webhook')).toBe('https://discord.example/hook');

    const wrong = new SecretVault(vaultPath, 'wrong-passphrase-999');
    expect(() => wrong.load()).toThrow();

    expect(vault.delete('webhook')).toBe(true);
    expect(vault.listKeys()).toEqual([]);
  });

  it('chains audit entries with SHA-512 and detects tampering', () => {
    const dir = makeTmpDir();
    const auditPath = path.join(dir, 'audit.jsonl');
    const chain = new AuditChain(auditPath);
    chain.append('app_start', 'Ada', { edition: 'java' });
    chain.append('spawn', 'Ada', { mode: 'spectator' });
    chain.append('tick_freeze', 'Ada', { reason: 'empty_server' });
    expect(chain.verify()).toEqual({ valid: true, totalEntries: 3, algo: 'sha512' });

    const lines = fs.readFileSync(auditPath, 'utf8').trim().split('\n');
    const parsed = JSON.parse(lines[1]) as Record<string, unknown>;
    parsed.actor = 'Mallory';
    lines[1] = JSON.stringify(parsed);
    fs.writeFileSync(auditPath, `${lines.join('\n')}\n`, 'utf8');

    const verifyResult = new AuditChain(auditPath).verify();
    expect(verifyResult.valid).toBe(false);
    expect(verifyResult.brokenAtIndex).toBe(1);
  });
});
