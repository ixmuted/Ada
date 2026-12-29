import fs from 'node:fs';
import path from 'node:path';
import { decryptAesGcm, encryptAesGcm } from './aes.js';

interface VaultFileShape {
  version: 1;
  updatedAt: string;
  envelope: string;
}

const VAULT_AAD = 'ada-secrets-vault-v1';

/**
 * AES-256-GCM encrypted key-value secrets vault stored on disk with mode `0600`.
 * Supports `enc:<key>` references inside `config.yaml`.
 */
export class SecretVault {
  private readonly filePath: string;
  private readonly passphrase: string;
  private cache: Record<string, string> | null = null;

  constructor(filePath: string, passphrase: string) {
    if (!passphrase || passphrase.length < 8) {
      throw new Error('Vault passphrase must be at least 8 characters long');
    }
    this.filePath = filePath;
    this.passphrase = passphrase;
  }

  /** Load and decrypt all entries from disk into memory. */
  load(): Record<string, string> {
    if (!fs.existsSync(this.filePath)) {
      this.cache = {};
      return {};
    }
    const raw = fs.readFileSync(this.filePath, 'utf8');
    const parsed = JSON.parse(raw) as VaultFileShape;
    if (parsed.version !== 1 || typeof parsed.envelope !== 'string') {
      throw new Error('Unsupported or corrupted vault file format');
    }
    const decrypted = decryptAesGcm(parsed.envelope, this.passphrase, VAULT_AAD);
    const entries = JSON.parse(decrypted) as Record<string, string>;
    this.cache = entries;
    return { ...entries };
  }

  /** Encrypt and atomically persist the vault file with owner-only permissions. */
  private save(entries: Record<string, string>): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const envelope = encryptAesGcm(JSON.stringify(entries), this.passphrase, VAULT_AAD);
    const fileData: VaultFileShape = {
      version: 1,
      updatedAt: new Date().toISOString(),
      envelope,
    };
    const tmpPath = `${this.filePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, JSON.stringify(fileData, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, this.filePath);
    fs.chmodSync(this.filePath, 0o600);
    this.cache = { ...entries };
  }

  get(key: string): string | undefined {
    const entries = this.cache ?? this.load();
    return entries[key];
  }

  set(key: string, value: string): void {
    const entries = this.cache ? { ...this.cache } : this.load();
    entries[key] = value;
    this.save(entries);
  }

  delete(key: string): boolean {
    const entries = this.cache ? { ...this.cache } : this.load();
    if (!(key in entries)) return false;
    delete entries[key];
    this.save(entries);
    return true;
  }

  listKeys(): string[] {
    const entries = this.cache ?? this.load();
    return Object.keys(entries).sort();
  }

  /**
   * Resolve a secret string; if prefixed with `enc:`, decrypt the matching vault entry.
   */
  resolveRef(value: string): string {
    if (!value.startsWith('enc:')) return value;
    const key = value.slice(4).trim();
    const resolved = this.get(key);
    if (resolved === undefined) {
      throw new Error(`Vault secret "${key}" not found in ${this.filePath}`);
    }
    return resolved;
  }
}
