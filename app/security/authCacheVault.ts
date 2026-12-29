import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decryptAesGcm, decryptAesGcmWithKey, encryptAesGcm, encryptAesGcmWithKey, zeroBuffer } from './aes.js';
import { canonicalJson, sha512, timingSafeEqualStr } from './hash.js';
import { decryptRsaOaep, encryptRsaOaep, getPublicKeyFingerprint, signRsaPss, verifyRsaPss } from './rsa.js';

export type AuthCacheEncryptionMode =
  'hybrid_rsa_aes_passphrase' | 'hybrid_rsa_aes' | 'aes_passphrase' | 'plaintext_fallback';

export interface AuthCacheVaultOptions {
  /** Base path (e.g. `./data/auth-cache/ada`). Sealed archive is stored at `<basePath>.enc`. */
  baseDir: string;
  botLabel: string;
  edition: 'java' | 'bedrock';
  vaultPassphrase?: string;
  rsaPublicKeyPath?: string;
  rsaPrivateKeyPath?: string;
  /** Prefer Linux `/dev/shm` tmpfs so decrypted OAuth tokens stay in RAM instead of disk. */
  preferTmpfs?: boolean;
  /** Called if encryption keys are absent or migration notices occur. */
  onWarn?: (message: string) => void;
}

interface SealedAuthArchive {
  version: 2;
  mode: Exclude<AuthCacheEncryptionMode, 'plaintext_fallback'>;
  botLabel: string;
  edition: 'java' | 'bedrock';
  updatedAt: string;
  keyFingerprint?: string;
  /** RSA-OAEP-SHA256 wrapped 256-bit DEK (when RSA mode is active). */
  encryptedKey?: string;
  /** AES-256-GCM ciphertext (`v1:raw:...` under DEK, or `v1:<salt>:...` under passphrase). */
  payload: string;
  /** Optional outer AES-256-GCM + scrypt layer when BOTH RSA and ADA_VAULT_KEY are present. */
  outerWrapped?: boolean;
  /** SHA-512 integrity digest over canonical payload metadata + ciphertext. */
  payloadSha512: string;
  /** Detached RSA-PSS-SHA256 signature over header + payloadSha512 (when RSA private key present). */
  signature?: string;
}

const MAX_TOKEN_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOKEN_FILES = 64;

function loadIfExists(filePath?: string): string | null {
  if (!filePath || !fs.existsSync(filePath)) return null;
  return fs.readFileSync(filePath, 'utf8');
}

function isSafeRelativePath(relPath: string): boolean {
  if (!relPath || path.isAbsolute(relPath)) return false;
  const normalized = path.posix.normalize(relPath.replace(/\\/g, '/'));
  return !normalized.startsWith('..') && !normalized.includes('/../');
}

function secureWipeFile(filePath: string): void {
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isFile() && stat.size > 0 && stat.size <= MAX_TOKEN_FILE_BYTES) {
      const fd = fs.openSync(filePath, 'r+');
      try {
        const zeros = Buffer.alloc(Math.min(stat.size, 65_536));
        let remaining = stat.size;
        let offset = 0;
        while (remaining > 0) {
          const chunk = Math.min(remaining, zeros.length);
          fs.writeSync(fd, zeros, 0, chunk, offset);
          offset += chunk;
          remaining -= chunk;
        }
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {
    // Best-effort overwrite before unlink
  }
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // Ignore cleanup errors
  }
}

/**
 * Overwrite every file inside `dir` with zeros before deleting the directory tree.
 */
export function secureWipeDirectory(dir: string): void {
  if (!fs.existsSync(dir)) return;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        secureWipeDirectory(full);
      } else {
        secureWipeFile(full);
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore
    }
  }
}

function collectDirectoryFiles(rootDir: string): Record<string, string> {
  const files: Record<string, string> = {};
  if (!fs.existsSync(rootDir)) return files;

  const walk = (dir: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (Object.keys(files).length >= MAX_TOKEN_FILES) break;
      const full = path.join(dir, entry.name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        walk(full);
      } else if (stat.isFile() && stat.size <= MAX_TOKEN_FILE_BYTES) {
        const rel = path.relative(rootDir, full).replace(/\\/g, '/');
        if (!isSafeRelativePath(rel)) continue;
        files[rel] = fs.readFileSync(full).toString('base64');
      }
    }
  };
  walk(rootDir);
  return files;
}

function writeFilesToDirectory(rootDir: string, files: Record<string, string>): void {
  fs.mkdirSync(rootDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(rootDir, 0o700);
  } catch {
    // Ignore non-POSIX FS
  }
  const resolvedRoot = path.resolve(rootDir);
  for (const [rel, b64] of Object.entries(files)) {
    if (!isSafeRelativePath(rel)) {
      throw new Error(`Unsafe token cache entry path rejected: ${rel}`);
    }
    const target = path.resolve(resolvedRoot, rel);
    if (!target.startsWith(resolvedRoot + path.sep)) {
      throw new Error(`Token cache entry escapes runtime dir: ${rel}`);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.writeFileSync(target, Buffer.from(b64, 'base64'), { mode: 0o600 });
  }
}

function computeArchiveDigest(archive: {
  version: number;
  mode: string;
  botLabel: string;
  edition: string;
  updatedAt: string;
  keyFingerprint?: string;
  encryptedKey?: string;
  payload: string;
  outerWrapped?: boolean;
}): string {
  return sha512(
    canonicalJson({
      version: archive.version,
      mode: archive.mode,
      botLabel: archive.botLabel,
      edition: archive.edition,
      updatedAt: archive.updatedAt,
      keyFingerprint: archive.keyFingerprint ?? null,
      encryptedKey: archive.encryptedKey ?? null,
      payload: archive.payload,
      outerWrapped: Boolean(archive.outerWrapped),
    }),
  );
}

/**
 * Encrypts `prismarine-auth` Microsoft/Xbox OAuth token caches at rest using:
 * - Hybrid **RSA-2048/3072/4096-OAEP-SHA256 + AES-256-GCM** (when RSA keypair exists)
 * - Optional outer **AES-256-GCM + scrypt** layer (when `ADA_VAULT_KEY` is set)
 * - **SHA-512** digest verification + **RSA-PSS-SHA256** envelope signature
 * - Ephemeral `0700` runtime dir (preferring `/dev/shm` RAM tmpfs on Linux), wiped with zeros on close.
 */
export class EncryptedAuthCache {
  readonly sealedPath: string;
  private readonly aad: string;
  private runtimeDir: string | null = null;
  private lastSealedHash: string | null = null;
  private readonly mode: AuthCacheEncryptionMode;
  private readonly publicKeyPem: string | null;
  private readonly privateKeyPem: string | null;
  private readonly passphrase: string | null;

  constructor(private readonly options: AuthCacheVaultOptions) {
    this.sealedPath = `${options.baseDir.replace(/[\\/]+$/, '')}.enc`;
    this.aad = `ada-auth-cache-v2:${options.edition}:${options.botLabel.toLowerCase()}`;
    this.publicKeyPem = loadIfExists(options.rsaPublicKeyPath);
    this.privateKeyPem = loadIfExists(options.rsaPrivateKeyPath);
    this.passphrase = options.vaultPassphrase && options.vaultPassphrase.length >= 8 ? options.vaultPassphrase : null;

    const hasRsaPair = Boolean(this.publicKeyPem && this.privateKeyPem);
    if (hasRsaPair && this.passphrase) {
      this.mode = 'hybrid_rsa_aes_passphrase';
    } else if (hasRsaPair) {
      this.mode = 'hybrid_rsa_aes';
    } else if (this.passphrase) {
      this.mode = 'aes_passphrase';
    } else {
      this.mode = 'plaintext_fallback';
    }
  }

  getMode(): AuthCacheEncryptionMode {
    return this.mode;
  }

  getRuntimeDir(): string | null {
    return this.runtimeDir;
  }

  isEncrypted(): boolean {
    return this.mode !== 'plaintext_fallback';
  }

  private createEphemeralDir(): string {
    const useShm = this.options.preferTmpfs !== false && process.platform === 'linux' && fs.existsSync('/dev/shm');
    const parent = useShm ? '/dev/shm' : os.tmpdir();
    const safeLabel = this.options.botLabel.replace(/[^A-Za-z0-9_-]/g, '_');
    const dir = fs.mkdtempSync(path.join(parent, `ada-auth-${safeLabel}-`));
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Non-POSIX FS
    }
    return dir;
  }

  private decryptArchive(rawJson: string): Record<string, string> {
    const parsed = JSON.parse(rawJson) as SealedAuthArchive;
    if (parsed.version !== 2) {
      throw new Error(`Unsupported sealed auth cache version: ${String(parsed.version)}`);
    }
    if (parsed.botLabel !== this.options.botLabel || parsed.edition !== this.options.edition) {
      throw new Error('Sealed auth cache identity mismatch (botLabel/edition)');
    }

    const expectedSha = computeArchiveDigest(parsed);
    if (!timingSafeEqualStr(expectedSha, parsed.payloadSha512)) {
      throw new Error('Sealed auth cache SHA-512 integrity check failed (tampered archive)');
    }

    if (parsed.signature) {
      if (!this.publicKeyPem) {
        throw new Error('Sealed auth cache is RSA-PSS signed, but RSA public key is missing');
      }
      if (!verifyRsaPss(parsed.payloadSha512, parsed.signature, this.publicKeyPem)) {
        throw new Error('Sealed auth cache RSA-PSS signature verification failed');
      }
    }

    let innerPayload = parsed.payload;
    if (parsed.outerWrapped) {
      if (!this.passphrase) {
        throw new Error('Sealed auth cache requires ADA_VAULT_KEY to unwrap outer AES-256-GCM layer');
      }
      innerPayload = decryptAesGcm(innerPayload, this.passphrase, `${this.aad}:outer`);
    }

    let plaintext: string;
    if (parsed.mode === 'hybrid_rsa_aes' || parsed.mode === 'hybrid_rsa_aes_passphrase') {
      if (!this.privateKeyPem || !parsed.encryptedKey) {
        throw new Error('Sealed auth cache requires RSA private key for RSA-OAEP unwrapping');
      }
      const dek = decryptRsaOaep(parsed.encryptedKey, this.privateKeyPem);
      try {
        plaintext = decryptAesGcmWithKey(innerPayload, dek, this.aad).toString('utf8');
      } finally {
        zeroBuffer(dek);
      }
    } else if (parsed.mode === 'aes_passphrase') {
      if (!this.passphrase) {
        throw new Error('Sealed auth cache requires ADA_VAULT_KEY to decrypt');
      }
      plaintext = decryptAesGcm(innerPayload, this.passphrase, this.aad);
    } else {
      throw new Error(`Unknown sealed auth cache mode: ${String(parsed.mode)}`);
    }

    const files = JSON.parse(plaintext) as unknown;
    if (!files || typeof files !== 'object' || Array.isArray(files)) {
      throw new Error('Decrypted auth cache payload is malformed');
    }
    return files as Record<string, string>;
  }

  private encryptArchive(files: Record<string, string>): SealedAuthArchive {
    if (this.mode === 'plaintext_fallback') {
      throw new Error('Cannot encrypt auth cache without RSA keypair or ADA_VAULT_KEY');
    }
    const serialized = JSON.stringify(files);
    const updatedAt = new Date().toISOString();

    let payload: string;
    let encryptedKey: string | undefined;
    let keyFingerprint: string | undefined;
    let outerWrapped = false;

    if (this.mode === 'hybrid_rsa_aes' || this.mode === 'hybrid_rsa_aes_passphrase') {
      if (!this.publicKeyPem || !this.privateKeyPem) {
        throw new Error('RSA keypair missing during auth cache sealing');
      }
      const dek = crypto.randomBytes(32);
      try {
        encryptedKey = encryptRsaOaep(dek, this.publicKeyPem);
        keyFingerprint = getPublicKeyFingerprint(this.publicKeyPem);
        payload = encryptAesGcmWithKey(serialized, dek, this.aad);
      } finally {
        zeroBuffer(dek);
      }
      if (this.mode === 'hybrid_rsa_aes_passphrase') {
        if (!this.passphrase) throw new Error('ADA_VAULT_KEY missing for outer wrap');
        payload = encryptAesGcm(payload, this.passphrase, `${this.aad}:outer`);
        outerWrapped = true;
      }
    } else {
      if (!this.passphrase) throw new Error('ADA_VAULT_KEY missing during AES auth cache sealing');
      payload = encryptAesGcm(serialized, this.passphrase, this.aad);
    }

    const base = {
      version: 2 as const,
      mode: this.mode,
      botLabel: this.options.botLabel,
      edition: this.options.edition,
      updatedAt,
      ...(keyFingerprint ? { keyFingerprint } : {}),
      ...(encryptedKey ? { encryptedKey } : {}),
      payload,
      ...(outerWrapped ? { outerWrapped: true } : {}),
    };

    const payloadSha512 = computeArchiveDigest(base);
    const signature = this.privateKeyPem ? signRsaPss(payloadSha512, this.privateKeyPem) : undefined;
    return {
      ...base,
      payloadSha512,
      ...(signature ? { signature } : {}),
    };
  }

  /**
   * Prepare the directory passed to `prismarine-auth`'s `profilesFolder`.
   * - If encrypted mode is active: unseals `<baseDir>.enc` into an ephemeral `0700` dir
   *   (migrating and securely wiping any legacy plaintext `baseDir` if present).
   * - Otherwise warns honestly and uses `baseDir` with mode `0700`.
   */
  open(): string {
    if (this.runtimeDir && fs.existsSync(this.runtimeDir)) {
      return this.runtimeDir;
    }

    if (this.mode === 'plaintext_fallback') {
      if (fs.existsSync(this.sealedPath)) {
        throw new Error(
          `Found encrypted auth cache ${this.sealedPath}, but neither RSA keypair nor ADA_VAULT_KEY is configured`,
        );
      }
      this.options.onWarn?.(
        `[AuthCache:${this.options.botLabel}] No RSA keypair or ADA_VAULT_KEY configured — Microsoft/Xbox OAuth tokens remain plaintext in ${this.options.baseDir} (mode 0700). Run "ada keygen" and/or set ADA_VAULT_KEY to seal tokens.`,
      );
      fs.mkdirSync(this.options.baseDir, { recursive: true, mode: 0o700 });
      try {
        fs.chmodSync(this.options.baseDir, 0o700);
      } catch {
        // Non-POSIX FS
      }
      this.runtimeDir = this.options.baseDir;
      return this.runtimeDir;
    }

    const ephemeral = this.createEphemeralDir();
    try {
      if (fs.existsSync(this.sealedPath)) {
        const files = this.decryptArchive(fs.readFileSync(this.sealedPath, 'utf8'));
        writeFilesToDirectory(ephemeral, files);
        this.lastSealedHash = sha512(canonicalJson(files));
      } else if (fs.existsSync(this.options.baseDir)) {
        // Migrate existing plaintext prismarine-auth cache into the encrypted archive
        const legacyFiles = collectDirectoryFiles(this.options.baseDir);
        if (Object.keys(legacyFiles).length > 0) {
          writeFilesToDirectory(ephemeral, legacyFiles);
          this.runtimeDir = ephemeral;
          this.seal(true);
          secureWipeDirectory(this.options.baseDir);
          this.options.onWarn?.(
            `[AuthCache:${this.options.botLabel}] Migrated plaintext OAuth cache into ${this.sealedPath} (${this.mode}) and wiped legacy plaintext files.`,
          );
          return ephemeral;
        }
      }
      this.runtimeDir = ephemeral;
      return ephemeral;
    } catch (err) {
      secureWipeDirectory(ephemeral);
      throw err;
    }
  }

  /**
   * Persist any changed OAuth token files from the ephemeral runtime directory
   * back into `<baseDir>.enc` atomically with mode `0600`.
   */
  seal(force = false): boolean {
    if (this.mode === 'plaintext_fallback' || !this.runtimeDir || !fs.existsSync(this.runtimeDir)) {
      return false;
    }
    const files = collectDirectoryFiles(this.runtimeDir);
    if (Object.keys(files).length === 0) return false;
    const contentHash = sha512(canonicalJson(files));
    if (!force && contentHash === this.lastSealedHash) return false;

    const archive = this.encryptArchive(files);
    fs.mkdirSync(path.dirname(this.sealedPath), { recursive: true, mode: 0o700 });
    const tmpPath = `${this.sealedPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmpPath, JSON.stringify(archive, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, this.sealedPath);
    try {
      fs.chmodSync(this.sealedPath, 0o600);
    } catch {
      // Non-POSIX FS
    }
    this.lastSealedHash = contentHash;
    return true;
  }

  /**
   * Seal updated tokens to disk and securely overwrite + delete the ephemeral plaintext directory.
   */
  close(): void {
    try {
      this.seal();
    } finally {
      if (this.mode !== 'plaintext_fallback' && this.runtimeDir) {
        secureWipeDirectory(this.runtimeDir);
      }
      this.runtimeDir = null;
    }
  }

  /**
   * Verify the sealed archive integrity (SHA-512 + optional RSA-PSS signature) without wiping or writing.
   */
  verifySealed(): { valid: boolean; mode?: string; fileCount?: number; reason?: string } {
    if (!fs.existsSync(this.sealedPath)) {
      return { valid: false, reason: 'Sealed archive not found' };
    }
    try {
      const files = this.decryptArchive(fs.readFileSync(this.sealedPath, 'utf8'));
      const parsed = JSON.parse(fs.readFileSync(this.sealedPath, 'utf8')) as SealedAuthArchive;
      return { valid: true, mode: parsed.mode, fileCount: Object.keys(files).length };
    } catch (err) {
      return { valid: false, reason: (err as Error).message };
    }
  }
}
