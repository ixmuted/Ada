import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson, sha256, sha512, timingSafeEqualStr } from './hash.js';
import { getPublicKeyFingerprint, signRsaPss, verifyRsaPss } from './rsa.js';

export type AuditHashAlgo = 'sha256' | 'sha512';

export interface AuditEntry {
  version?: 1 | 2;
  index: number;
  timestamp: string;
  event: string;
  actor: string;
  details: Record<string, unknown>;
  prevHash: string;
  hash: string;
}

export interface AuditCheckpoint {
  version: 1 | 2;
  algo: AuditHashAlgo;
  totalEntries: number;
  headIndex: number;
  headHash: string;
  timestamp: string;
  keyFingerprint?: string;
  signature?: string;
}

export interface AuditVerifyResult {
  valid: boolean;
  totalEntries: number;
  algo?: AuditHashAlgo;
  brokenAtIndex?: number;
  reason?: string;
}

const GENESIS_SHA256 = '0'.repeat(64);
const GENESIS_SHA512 = '0'.repeat(128);

/**
 * Append-only hash-chained audit ledger for tamper detection.
 *
 * - New ledgers default to **SHA-512 (`version: 2`, 128-hex digest)**.
 * - Legacy **SHA-256 (`version: 1`, 64-hex digest)** ledgers remain readable and verifiable.
 * - Supports **RSA-PSS-SHA256 signed checkpoints** anchored off-box (e.g., webhook relay)
 *   to detect truncation or full-file recomputation by an attacker with local disk access.
 */
export class AuditChain {
  private readonly filePath: string;
  private version: 1 | 2 = 2;
  private lastHash = GENESIS_SHA512;
  private nextIndex = 0;

  constructor(filePath: string) {
    this.filePath = filePath;
    this.syncHead();
  }

  getAlgorithm(): AuditHashAlgo {
    return this.version === 2 ? 'sha512' : 'sha256';
  }

  getHead(): { index: number; hash: string; version: 1 | 2; algo: AuditHashAlgo } {
    return {
      index: this.nextIndex - 1,
      hash: this.lastHash,
      version: this.version,
      algo: this.getAlgorithm(),
    };
  }

  private computeHash(entry: Omit<AuditEntry, 'hash'>, version: 1 | 2): string {
    const payload = `${entry.prevHash}:${canonicalJson(entry)}`;
    return version === 2 ? sha512(payload) : sha256(payload);
  }

  private syncHead(): void {
    if (!fs.existsSync(this.filePath)) {
      this.version = 2;
      this.lastHash = GENESIS_SHA512;
      this.nextIndex = 0;
      return;
    }
    const content = fs.readFileSync(this.filePath, 'utf8').trim();
    if (!content) {
      this.version = 2;
      this.lastHash = GENESIS_SHA512;
      this.nextIndex = 0;
      return;
    }
    const lines = content.split('\n');
    const tail = JSON.parse(lines[lines.length - 1]) as AuditEntry;
    this.version = tail.version === 2 || tail.hash.length === 128 ? 2 : 1;
    this.lastHash = tail.hash;
    this.nextIndex = tail.index + 1;
  }

  append(event: string, actor: string, details: Record<string, unknown> = {}): AuditEntry {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const partial: Omit<AuditEntry, 'hash'> =
      this.version === 2
        ? {
            version: 2,
            index: this.nextIndex,
            timestamp: new Date().toISOString(),
            event,
            actor,
            details,
            prevHash: this.lastHash,
          }
        : {
            index: this.nextIndex,
            timestamp: new Date().toISOString(),
            event,
            actor,
            details,
            prevHash: this.lastHash,
          };
    const entry: AuditEntry = {
      ...partial,
      hash: this.computeHash(partial, this.version),
    };
    fs.appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
    this.lastHash = entry.hash;
    this.nextIndex += 1;
    return entry;
  }

  readRecent(limit = 50): AuditEntry[] {
    if (!fs.existsSync(this.filePath)) return [];
    const content = fs.readFileSync(this.filePath, 'utf8').trim();
    if (!content) return [];
    const lines = content.split('\n');
    return lines
      .slice(-Math.max(1, limit))
      .map((line) => JSON.parse(line) as AuditEntry)
      .reverse();
  }

  createSignedCheckpoint(privateKeyPem?: string, publicKeyPem?: string): AuditCheckpoint {
    const head = this.getHead();
    const base = {
      version: head.version,
      algo: head.algo,
      totalEntries: this.nextIndex,
      headIndex: head.index,
      headHash: head.hash,
      timestamp: new Date().toISOString(),
    };
    if (!privateKeyPem) return base;
    const signature = signRsaPss(canonicalJson(base), privateKeyPem);
    const keyFingerprint = publicKeyPem ? getPublicKeyFingerprint(publicKeyPem) : undefined;
    return {
      ...base,
      ...(keyFingerprint ? { keyFingerprint } : {}),
      signature,
    };
  }

  /**
   * Verify local ledger integrity AND ensure it still includes a previously anchored off-box checkpoint.
   * Detects truncation and full-chain recomputation even if the attacker had local disk write access.
   */
  verifyAgainstCheckpoint(checkpoint: AuditCheckpoint, publicKeyPem?: string): AuditVerifyResult {
    if (checkpoint.signature) {
      if (!publicKeyPem) {
        return { valid: false, totalEntries: 0, reason: 'Checkpoint is signed, but no RSA public key was supplied' };
      }
      const { signature, keyFingerprint: _fp, ...unsigned } = checkpoint;
      if (!verifyRsaPss(canonicalJson(unsigned), signature, publicKeyPem)) {
        return { valid: false, totalEntries: 0, reason: 'Checkpoint RSA-PSS signature invalid' };
      }
    }

    const baseVerify = this.verify();
    if (!baseVerify.valid) return baseVerify;

    if (checkpoint.headIndex < 0) {
      return baseVerify;
    }
    if (baseVerify.totalEntries <= checkpoint.headIndex) {
      return {
        valid: false,
        totalEntries: baseVerify.totalEntries,
        algo: baseVerify.algo,
        brokenAtIndex: checkpoint.headIndex,
        reason: 'Audit ledger truncated below anchored checkpoint',
      };
    }

    const lines = fs.readFileSync(this.filePath, 'utf8').trim().split('\n');
    const anchoredEntry = JSON.parse(lines[checkpoint.headIndex]) as AuditEntry;
    if (!timingSafeEqualStr(anchoredEntry.hash, checkpoint.headHash)) {
      return {
        valid: false,
        totalEntries: baseVerify.totalEntries,
        algo: baseVerify.algo,
        brokenAtIndex: checkpoint.headIndex,
        reason: 'Audit ledger diverged from anchored checkpoint (rewritten history)',
      };
    }
    return baseVerify;
  }

  verify(): AuditVerifyResult {
    if (!fs.existsSync(this.filePath)) {
      return { valid: true, totalEntries: 0, algo: 'sha512' };
    }
    const content = fs.readFileSync(this.filePath, 'utf8').trim();
    if (!content) {
      return { valid: true, totalEntries: 0, algo: 'sha512' };
    }
    const lines = content.split('\n');
    let firstVersion: 1 | 2 | null = null;
    let expectedPrevHash = GENESIS_SHA512;

    for (let i = 0; i < lines.length; i++) {
      let entry: AuditEntry;
      try {
        entry = JSON.parse(lines[i]) as AuditEntry;
      } catch {
        return { valid: false, totalEntries: lines.length, brokenAtIndex: i, reason: 'Invalid JSON line' };
      }
      const entryVersion: 1 | 2 = entry.version === 2 || entry.hash?.length === 128 ? 2 : 1;
      if (firstVersion === null) {
        firstVersion = entryVersion;
        expectedPrevHash = entryVersion === 2 ? GENESIS_SHA512 : GENESIS_SHA256;
      } else if (entryVersion !== firstVersion) {
        return {
          valid: false,
          totalEntries: lines.length,
          algo: firstVersion === 2 ? 'sha512' : 'sha256',
          brokenAtIndex: i,
          reason: 'Hash algorithm version downgrade/switch mid-chain',
        };
      }
      if (entry.index !== i) {
        return {
          valid: false,
          totalEntries: lines.length,
          algo: entryVersion === 2 ? 'sha512' : 'sha256',
          brokenAtIndex: i,
          reason: 'Sequence index mismatch',
        };
      }
      if (!timingSafeEqualStr(entry.prevHash, expectedPrevHash)) {
        return {
          valid: false,
          totalEntries: lines.length,
          algo: entryVersion === 2 ? 'sha512' : 'sha256',
          brokenAtIndex: i,
          reason: 'Broken prevHash link',
        };
      }
      const { hash, ...partial } = entry;
      const expectedHash = this.computeHash(partial, entryVersion);
      if (!timingSafeEqualStr(hash, expectedHash)) {
        return {
          valid: false,
          totalEntries: lines.length,
          algo: entryVersion === 2 ? 'sha512' : 'sha256',
          brokenAtIndex: i,
          reason: 'Entry hash mismatch (tampered)',
        };
      }
      expectedPrevHash = hash;
    }
    return {
      valid: true,
      totalEntries: lines.length,
      algo: firstVersion === 2 ? 'sha512' : 'sha256',
    };
  }
}
