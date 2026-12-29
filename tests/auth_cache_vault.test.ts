import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EncryptedAuthCache, secureWipeDirectory } from '../app/security/authCacheVault.js';
import { generateRsaKeyPair, saveRsaKeyPair } from '../app/security/rsa.js';

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ada-authvault-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('EncryptedAuthCache (hybrid RSA-2048-OAEP + AES-256-GCM + SHA-512 + RSA-PSS)', () => {
  it('seals, verifies, unseals, and wipes tokens in full hybrid_rsa_aes_passphrase mode', () => {
    const dir = makeTmpDir();
    const privPath = path.join(dir, 'priv.pem');
    const pubPath = path.join(dir, 'pub.pem');
    saveRsaKeyPair(generateRsaKeyPair(2048), privPath, pubPath);
    const baseDir = path.join(dir, 'auth-cache', 'ada');
    const passphrase = 'super-strong-passphrase-123';

    const cache = new EncryptedAuthCache({
      baseDir,
      botLabel: 'Ada',
      edition: 'java',
      vaultPassphrase: passphrase,
      rsaPublicKeyPath: pubPath,
      rsaPrivateKeyPath: privPath,
      preferTmpfs: false,
    });
    expect(cache.getMode()).toBe('hybrid_rsa_aes_passphrase');
    expect(cache.isEncrypted()).toBe(true);

    const runtimeDir = cache.open();
    expect(runtimeDir).not.toBe(baseDir);
    if (process.platform !== 'win32') {
      expect(fs.statSync(runtimeDir).mode & 0o777).toBe(0o700);
    }

    const tokenFile = path.join(runtimeDir, 'live_cache.json');
    fs.writeFileSync(tokenFile, JSON.stringify({ refresh_token: 'SECRET_REFRESH_TOKEN_VALUE' }), 'utf8');
    cache.close();

    // Ephemeral runtime dir wiped and deleted; sealed archive exists with 0600 and zero plaintext
    expect(fs.existsSync(runtimeDir)).toBe(false);
    expect(fs.existsSync(cache.sealedPath)).toBe(true);
    if (process.platform !== 'win32') {
      expect(fs.statSync(cache.sealedPath).mode & 0o777).toBe(0o600);
    }
    const sealedRaw = fs.readFileSync(cache.sealedPath, 'utf8');
    expect(sealedRaw).not.toContain('SECRET_REFRESH_TOKEN_VALUE');
    expect(sealedRaw).toContain('"signature"');
    expect(sealedRaw).toContain('"payloadSha512"');
    expect(sealedRaw).toContain('"outerWrapped": true');

    const verified = cache.verifySealed();
    expect(verified.valid).toBe(true);
    expect(verified.mode).toBe('hybrid_rsa_aes_passphrase');
    expect(verified.fileCount).toBe(1);

    // Re-open decrypts the exact token JSON cleanly
    const reopened = new EncryptedAuthCache({
      baseDir,
      botLabel: 'Ada',
      edition: 'java',
      vaultPassphrase: passphrase,
      rsaPublicKeyPath: pubPath,
      rsaPrivateKeyPath: privPath,
      preferTmpfs: false,
    });
    const rt2 = reopened.open();
    const restored = JSON.parse(fs.readFileSync(path.join(rt2, 'live_cache.json'), 'utf8')) as {
      refresh_token: string;
    };
    expect(restored.refresh_token).toBe('SECRET_REFRESH_TOKEN_VALUE');
    reopened.close();
  });

  it('supports hybrid_rsa_aes (RSA-only) and aes_passphrase (passphrase-only) modes', () => {
    const dir = makeTmpDir();
    const privPath = path.join(dir, 'priv.pem');
    const pubPath = path.join(dir, 'pub.pem');
    saveRsaKeyPair(generateRsaKeyPair(2048), privPath, pubPath);

    // RSA-only
    const rsaOnly = new EncryptedAuthCache({
      baseDir: path.join(dir, 'rsa-only'),
      botLabel: 'Eve',
      edition: 'bedrock',
      rsaPublicKeyPath: pubPath,
      rsaPrivateKeyPath: privPath,
      preferTmpfs: false,
    });
    expect(rsaOnly.getMode()).toBe('hybrid_rsa_aes');
    const rtRsa = rsaOnly.open();
    fs.writeFileSync(path.join(rtRsa, 'xbl.json'), '{"x":"rsa-token"}', 'utf8');
    rsaOnly.close();
    expect(rsaOnly.verifySealed().valid).toBe(true);

    // Passphrase-only
    const passOnly = new EncryptedAuthCache({
      baseDir: path.join(dir, 'pass-only'),
      botLabel: 'Clara',
      edition: 'java',
      vaultPassphrase: 'another-strong-passphrase',
      preferTmpfs: false,
    });
    expect(passOnly.getMode()).toBe('aes_passphrase');
    const rtPass = passOnly.open();
    fs.writeFileSync(path.join(rtPass, 'msa.json'), '{"x":"aes-token"}', 'utf8');
    passOnly.close();
    expect(passOnly.verifySealed().valid).toBe(true);
  });

  it('rejects tampered SHA-512 digest, bad RSA-PSS signature, bot swap (AAD), and wrong passphrase', () => {
    const dir = makeTmpDir();
    const privPath = path.join(dir, 'priv.pem');
    const pubPath = path.join(dir, 'pub.pem');
    saveRsaKeyPair(generateRsaKeyPair(2048), privPath, pubPath);
    const baseDir = path.join(dir, 'tamper');

    const cache = new EncryptedAuthCache({
      baseDir,
      botLabel: 'Ada',
      edition: 'java',
      vaultPassphrase: 'correct-horse-battery-staple',
      rsaPublicKeyPath: pubPath,
      rsaPrivateKeyPath: privPath,
      preferTmpfs: false,
    });
    const rt = cache.open();
    fs.writeFileSync(path.join(rt, 'tok.json'), '{"t":"123"}', 'utf8');
    cache.close();

    // 1. Wrong botLabel/edition rejected
    const wrongBot = new EncryptedAuthCache({
      baseDir,
      botLabel: 'Eve',
      edition: 'java',
      vaultPassphrase: 'correct-horse-battery-staple',
      rsaPublicKeyPath: pubPath,
      rsaPrivateKeyPath: privPath,
      preferTmpfs: false,
    });
    expect(wrongBot.verifySealed().valid).toBe(false);

    // 2. Wrong passphrase rejected
    const wrongPass = new EncryptedAuthCache({
      baseDir,
      botLabel: 'Ada',
      edition: 'java',
      vaultPassphrase: 'wrong-passphrase-value',
      rsaPublicKeyPath: pubPath,
      rsaPrivateKeyPath: privPath,
      preferTmpfs: false,
    });
    expect(wrongPass.verifySealed().valid).toBe(false);

    // 3. Tampered payload rejected by SHA-512 integrity check
    const raw = JSON.parse(fs.readFileSync(cache.sealedPath, 'utf8')) as Record<string, string>;
    const badShaPath = `${baseDir}-badsha.enc`;
    fs.writeFileSync(badShaPath, JSON.stringify({ ...raw, payload: `${raw.payload}AA` }), 'utf8');
    const badSha = new EncryptedAuthCache({
      baseDir: `${baseDir}-badsha`,
      botLabel: 'Ada',
      edition: 'java',
      vaultPassphrase: 'correct-horse-battery-staple',
      rsaPublicKeyPath: pubPath,
      rsaPrivateKeyPath: privPath,
      preferTmpfs: false,
    });
    expect(badSha.verifySealed().reason).toMatch(/SHA-512/);

    // 4. Tampered RSA-PSS signature rejected
    const badSigPath = `${baseDir}-badsig.enc`;
    fs.writeFileSync(
      badSigPath,
      JSON.stringify({ ...raw, signature: Buffer.from('forged').toString('base64') }),
      'utf8',
    );
    const badSig = new EncryptedAuthCache({
      baseDir: `${baseDir}-badsig`,
      botLabel: 'Ada',
      edition: 'java',
      vaultPassphrase: 'correct-horse-battery-staple',
      rsaPublicKeyPath: pubPath,
      rsaPrivateKeyPath: privPath,
      preferTmpfs: false,
    });
    expect(badSig.verifySealed().reason).toMatch(/RSA-PSS/);
  });

  it('migrates legacy plaintext auth cache into sealed archive and wipes plaintext directory', () => {
    const dir = makeTmpDir();
    const legacyDir = path.join(dir, 'legacy-ada');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'profile.json'), '{"token":"legacy-secret"}', 'utf8');
    const warn = vi.fn();

    const cache = new EncryptedAuthCache({
      baseDir: legacyDir,
      botLabel: 'Ada',
      edition: 'java',
      vaultPassphrase: 'migration-passphrase-123',
      preferTmpfs: false,
      onWarn: warn,
    });
    const rt = cache.open();
    expect(fs.existsSync(cache.sealedPath)).toBe(true);
    expect(fs.existsSync(legacyDir)).toBe(false);
    expect(warn).toHaveBeenCalled();
    expect(fs.readFileSync(path.join(rt, 'profile.json'), 'utf8')).toContain('legacy-secret');
    cache.close();
  });

  it('warns honestly in plaintext_fallback mode and refuses to open an encrypted file without keys', () => {
    const dir = makeTmpDir();
    const baseDir = path.join(dir, 'plain');
    const warn = vi.fn();
    const fallback = new EncryptedAuthCache({
      baseDir,
      botLabel: 'Alga',
      edition: 'java',
      preferTmpfs: false,
      onWarn: warn,
    });
    expect(fallback.getMode()).toBe('plaintext_fallback');
    expect(fallback.isEncrypted()).toBe(false);
    expect(fallback.open()).toBe(baseDir);
    expect(warn).toHaveBeenCalled();
    fallback.close();

    // Sealed file present but no keys -> hard error
    const sealedOnly = path.join(dir, 'sealed-only');
    fs.writeFileSync(`${sealedOnly}.enc`, '{}', 'utf8');
    const noKeys = new EncryptedAuthCache({
      baseDir: sealedOnly,
      botLabel: 'Alga',
      edition: 'java',
      preferTmpfs: false,
    });
    expect(() => noKeys.open()).toThrow(/neither RSA keypair nor ADA_VAULT_KEY/);

    // secureWipeDirectory removes nested files cleanly
    const nested = path.join(dir, 'wipe-me', 'sub');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(nested, 'a.txt'), 'secret-bytes', 'utf8');
    secureWipeDirectory(path.join(dir, 'wipe-me'));
    expect(fs.existsSync(path.join(dir, 'wipe-me'))).toBe(false);
  });
});
