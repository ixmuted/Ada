import crypto from 'node:crypto';

/**
 * Compute a hex-encoded SHA-256 digest of a UTF-8 string or Buffer.
 */
export function sha256(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/**
 * Compute a hex-encoded SHA-512 digest of a UTF-8 string or Buffer.
 */
export function sha512(data: string | Buffer): string {
  return crypto.createHash('sha512').update(data).digest('hex');
}

/**
 * Compute an HMAC-SHA256 hex digest for webhook or request integrity signing.
 */
export function hmacSha256(secret: string | Buffer, payload: string | Buffer): string {
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

/**
 * Constant-time string comparison that handles mismatched lengths safely.
 */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    // Compare dummy buffers of equal length to avoid returning immediately on length mismatch
    const dummy = Buffer.alloc(bufA.length);
    crypto.timingSafeEqual(bufA, dummy);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Verify an HMAC-SHA256 hex signature in constant time.
 */
export function verifyHmacSha256(secret: string | Buffer, payload: string | Buffer, signatureHex: string): boolean {
  const expected = hmacSha256(secret, payload);
  return timingSafeEqualStr(expected, signatureHex.toLowerCase());
}

/**
 * Derive a fixed-length key using PBKDF2-HMAC-SHA512.
 */
export function deriveKeyPbkdf2(
  passphrase: string,
  salt: Buffer,
  keyLength = 32,
  iterations = 120_000,
): Buffer {
  return crypto.pbkdf2Sync(passphrase, salt, iterations, keyLength, 'sha512');
}

/**
 * Generate a URL-safe cryptographically random token.
 */
export function generateSecureToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

/**
 * Escape all regex metacharacters so user-supplied search strings never trigger ReDoS or regex injection.
 */
export function escapeRegex(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Deterministically serialize a JSON-compatible object with sorted keys for hashing and signing.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(',')}}`;
}
