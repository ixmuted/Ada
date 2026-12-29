import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { decryptAesGcmWithKey, encryptAesGcmWithKey, zeroBuffer } from './aes.js';

export interface RsaKeyPair {
  publicKeyPem: string;
  privateKeyPem: string;
  fingerprint: string;
}

export interface HybridEnvelope {
  version: 'v1-rsa-aes256gcm';
  encryptedKey: string;
  payload: string;
  aad?: string;
}

/**
 * Generate an RSA keypair (2048 or 4096 bits) formatted as SPKI/PKCS8 PEM strings.
 */
export function generateRsaKeyPair(modulusLength: 2048 | 3072 | 4096 = 2048): RsaKeyPair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return {
    publicKeyPem: publicKey,
    privateKeyPem: privateKey,
    fingerprint: getPublicKeyFingerprint(publicKey),
  };
}

/**
 * Persist an RSA keypair to disk with owner-only (`0600`) permissions on the private key.
 */
export function saveRsaKeyPair(pair: RsaKeyPair, privateKeyPath: string, publicKeyPath: string): void {
  fs.mkdirSync(path.dirname(privateKeyPath), { recursive: true });
  fs.mkdirSync(path.dirname(publicKeyPath), { recursive: true });
  fs.writeFileSync(privateKeyPath, pair.privateKeyPem, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(privateKeyPath, 0o600);
  fs.writeFileSync(publicKeyPath, pair.publicKeyPem, { encoding: 'utf8', mode: 0o644 });
}

/**
 * Load an RSA public key fingerprint (SHA-256 of DER-encoded SPKI bytes).
 */
export function getPublicKeyFingerprint(publicKeyPem: string): string {
  const keyObj = crypto.createPublicKey(publicKeyPem);
  const der = keyObj.export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(der).digest('hex');
}

/**
 * Encrypt small payloads (up to RSA-OAEP modulus limit) with RSA-OAEP-SHA256.
 */
export function encryptRsaOaep(data: string | Buffer, publicKeyPem: string): string {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  const encrypted = crypto.publicEncrypt(
    {
      key: publicKeyPem,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256',
    },
    buf,
  );
  return encrypted.toString('base64');
}

/**
 * Decrypt an RSA-OAEP-SHA256 base64 ciphertext using the matching private key.
 */
export function decryptRsaOaep(ciphertextBase64: string, privateKeyPem: string): Buffer {
  const buf = Buffer.from(ciphertextBase64, 'base64');
  return crypto.privateDecrypt(
    {
      key: privateKeyPem,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256',
    },
    buf,
  );
}

/**
 * Hybrid RSA-OAEP + AES-256-GCM envelope encryption for arbitrary-length payloads.
 */
export function encryptHybridEnvelope(
  plaintext: string,
  publicKeyPem: string,
  aad?: string,
): HybridEnvelope {
  const dek = crypto.randomBytes(32);
  try {
    const encryptedKey = encryptRsaOaep(dek, publicKeyPem);
    const payload = encryptAesGcmWithKey(plaintext, dek, aad);
    return aad !== undefined
      ? { version: 'v1-rsa-aes256gcm', encryptedKey, payload, aad }
      : { version: 'v1-rsa-aes256gcm', encryptedKey, payload };
  } finally {
    zeroBuffer(dek);
  }
}

/**
 * Decrypt a hybrid RSA-OAEP + AES-256-GCM envelope.
 */
export function decryptHybridEnvelope(envelope: HybridEnvelope, privateKeyPem: string): string {
  if (envelope.version !== 'v1-rsa-aes256gcm') {
    throw new Error(`Unsupported hybrid envelope version: ${String(envelope.version)}`);
  }
  const dek = decryptRsaOaep(envelope.encryptedKey, privateKeyPem);
  try {
    return decryptAesGcmWithKey(envelope.payload, dek, envelope.aad).toString('utf8');
  } finally {
    zeroBuffer(dek);
  }
}

/**
 * Sign arbitrary data using RSA-PSS with SHA-256.
 */
export function signRsaPss(data: string | Buffer, privateKeyPem: string): string {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  const signature = crypto.sign('sha256', buf, {
    key: privateKeyPem,
    padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
    saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
  });
  return signature.toString('base64');
}

/**
 * Verify an RSA-PSS SHA-256 signature against the provided public key.
 */
export function verifyRsaPss(
  data: string | Buffer,
  signatureBase64: string,
  publicKeyPem: string,
): boolean {
  try {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const sig = Buffer.from(signatureBase64, 'base64');
    return crypto.verify(
      'sha256',
      buf,
      {
        key: publicKeyPem,
        padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
        saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
      },
      sig,
    );
  } catch {
    return false;
  }
}
