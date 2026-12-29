import crypto from 'node:crypto';

const ENVELOPE_VERSION = 'v1';
const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12; // NIST SP 800-38D recommended nonce size for GCM
const SALT_BYTES = 16;
const TAG_BYTES = 16;
const SCRYPT_PARAMS: crypto.ScryptOptions = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

/**
 * Overwrite sensitive key material in memory once no longer needed.
 */
export function zeroBuffer(buf: Buffer): void {
  buf.fill(0);
}

/**
 * Derive a 256-bit key from a passphrase and salt using scrypt.
 */
export function deriveAesKey(passphrase: string, salt: Buffer): Buffer {
  if (!passphrase || passphrase.length < 1) {
    throw new Error('AES key derivation requires a non-empty passphrase');
  }
  return crypto.scryptSync(passphrase, salt, KEY_BYTES, SCRYPT_PARAMS);
}

/**
 * Encrypt UTF-8 plaintext or raw Buffer using AES-256-GCM with an explicit 256-bit key.
 * Returns a versioned authenticated envelope string: `v1:raw:<iv>:<tag>:<ciphertext>` (base64).
 */
export function encryptAesGcmWithKey(
  plaintext: string | Buffer,
  key: Buffer,
  aad?: string | Buffer,
): string {
  if (key.length !== KEY_BYTES) {
    throw new Error(`AES-256-GCM requires a ${KEY_BYTES}-byte key, got ${key.length}`);
  }
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
  if (aad !== undefined) {
    cipher.setAAD(Buffer.isBuffer(aad) ? aad : Buffer.from(aad, 'utf8'));
  }
  const input = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext, 'utf8');
  const ciphertext = Buffer.concat([cipher.update(input), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    ENVELOPE_VERSION,
    'raw',
    iv.toString('base64'),
    tag.toString('base64'),
    ciphertext.toString('base64'),
  ].join(':');
}

/**
 * Decrypt an envelope produced by {@link encryptAesGcmWithKey}.
 */
export function decryptAesGcmWithKey(
  envelope: string,
  key: Buffer,
  aad?: string | Buffer,
): Buffer {
  if (key.length !== KEY_BYTES) {
    throw new Error(`AES-256-GCM requires a ${KEY_BYTES}-byte key, got ${key.length}`);
  }
  const parts = envelope.split(':');
  if (parts.length !== 5 || parts[0] !== ENVELOPE_VERSION || parts[1] !== 'raw') {
    throw new Error('Invalid AES-256-GCM raw envelope format');
  }
  const iv = Buffer.from(parts[2], 'base64');
  const tag = Buffer.from(parts[3], 'base64');
  const ciphertext = Buffer.from(parts[4], 'base64');
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new Error('Malformed AES-256-GCM IV or authentication tag length');
  }
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
  if (aad !== undefined) {
    decipher.setAAD(Buffer.isBuffer(aad) ? aad : Buffer.from(aad, 'utf8'));
  }
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/**
 * Encrypt UTF-8 plaintext using a passphrase-derived AES-256-GCM key (`scrypt`).
 * Returns a self-contained envelope: `v1:<salt>:<iv>:<tag>:<ciphertext>` (base64).
 */
export function encryptAesGcm(plaintext: string, passphrase: string, aad?: string): string {
  const salt = crypto.randomBytes(SALT_BYTES);
  const key = deriveAesKey(passphrase, salt);
  try {
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
    if (aad !== undefined) {
      cipher.setAAD(Buffer.from(aad, 'utf8'));
    }
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [
      ENVELOPE_VERSION,
      salt.toString('base64'),
      iv.toString('base64'),
      tag.toString('base64'),
      ciphertext.toString('base64'),
    ].join(':');
  } finally {
    zeroBuffer(key);
  }
}

/**
 * Decrypt a passphrase-derived AES-256-GCM envelope produced by {@link encryptAesGcm}.
 */
export function decryptAesGcm(envelope: string, passphrase: string, aad?: string): string {
  const parts = envelope.split(':');
  if (parts.length !== 5 || parts[0] !== ENVELOPE_VERSION || parts[1] === 'raw') {
    throw new Error('Invalid AES-256-GCM passphrase envelope format');
  }
  const salt = Buffer.from(parts[1], 'base64');
  const iv = Buffer.from(parts[2], 'base64');
  const tag = Buffer.from(parts[3], 'base64');
  const ciphertext = Buffer.from(parts[4], 'base64');
  if (salt.length !== SALT_BYTES || iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new Error('Malformed AES-256-GCM envelope parameters');
  }
  const key = deriveAesKey(passphrase, salt);
  try {
    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
    if (aad !== undefined) {
      decipher.setAAD(Buffer.from(aad, 'utf8'));
    }
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } finally {
    zeroBuffer(key);
  }
}

/**
 * Check whether a string looks like an AES-256-GCM envelope generated by this module.
 */
export function isAesEnvelope(value: string): boolean {
  const parts = value.split(':');
  return parts.length === 5 && parts[0] === ENVELOPE_VERSION;
}
