import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson, sha256 } from './hash.js';

export interface AuditEntry {
  index: number;
  timestamp: string;
  event: string;
  actor: string;
  details: Record<string, unknown>;
  prevHash: string;
  hash: string;
}

export interface AuditVerifyResult {
  valid: boolean;
  totalEntries: number;
  brokenAtIndex?: number;
  reason?: string;
}

const GENESIS_HASH = '0'.repeat(64);

/**
 * Append-only SHA-256 hash-chained audit ledger for tamper detection.
 * Every record commits to its predecessor hash plus canonical JSON content.
 */
export class AuditChain {
  private readonly filePath: string;
  private lastHash = GENESIS_HASH;
  private nextIndex = 0;

  constructor(filePath: string) {
    this.filePath = filePath;
    this.syncHead();
  }

  private computeHash(entry: Omit<AuditEntry, 'hash'>): string {
    return sha256(`${entry.prevHash}:${canonicalJson(entry)}`);
  }

  private syncHead(): void {
    if (!fs.existsSync(this.filePath)) {
      this.lastHash = GENESIS_HASH;
      this.nextIndex = 0;
      return;
    }
    const content = fs.readFileSync(this.filePath, 'utf8').trim();
    if (!content) {
      this.lastHash = GENESIS_HASH;
      this.nextIndex = 0;
      return;
    }
    const lines = content.split('\n');
    const tail = JSON.parse(lines[lines.length - 1]) as AuditEntry;
    this.lastHash = tail.hash;
    this.nextIndex = tail.index + 1;
  }

  append(event: string, actor: string, details: Record<string, unknown> = {}): AuditEntry {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const partial: Omit<AuditEntry, 'hash'> = {
      index: this.nextIndex,
      timestamp: new Date().toISOString(),
      event,
      actor,
      details,
      prevHash: this.lastHash,
    };
    const entry: AuditEntry = {
      ...partial,
      hash: this.computeHash(partial),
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

  verify(): AuditVerifyResult {
    if (!fs.existsSync(this.filePath)) {
      return { valid: true, totalEntries: 0 };
    }
    const content = fs.readFileSync(this.filePath, 'utf8').trim();
    if (!content) {
      return { valid: true, totalEntries: 0 };
    }
    const lines = content.split('\n');
    let expectedPrevHash = GENESIS_HASH;
    for (let i = 0; i < lines.length; i++) {
      let entry: AuditEntry;
      try {
        entry = JSON.parse(lines[i]) as AuditEntry;
      } catch {
        return { valid: false, totalEntries: lines.length, brokenAtIndex: i, reason: 'Invalid JSON line' };
      }
      if (entry.index !== i) {
        return { valid: false, totalEntries: lines.length, brokenAtIndex: i, reason: 'Sequence index mismatch' };
      }
      if (entry.prevHash !== expectedPrevHash) {
        return { valid: false, totalEntries: lines.length, brokenAtIndex: i, reason: 'Broken prevHash link' };
      }
      const { hash, ...partial } = entry;
      const expectedHash = this.computeHash(partial);
      if (hash !== expectedHash) {
        return { valid: false, totalEntries: lines.length, brokenAtIndex: i, reason: 'Entry hash mismatch (tampered)' };
      }
      expectedPrevHash = hash;
    }
    return { valid: true, totalEntries: lines.length };
  }
}
