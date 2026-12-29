import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { canonicalJson, sha512, timingSafeEqualStr } from './hash.js';
import { getPublicKeyFingerprint, signRsaPss, verifyRsaPss } from './rsa.js';

export interface ConfigIntegrityManifest {
  version: 1;
  signedAt: string;
  keyFingerprint: string;
  manifestSha512: string;
  files: Record<string, string>;
  signature: string;
}

export interface ConfigVerifyResult {
  valid: boolean;
  reason?: string;
  filesChecked: number;
  keyFingerprint?: string;
}

/**
 * Resolve the config manifest and all included YAML/JSON part files inside the config directory.
 */
export function collectConfigFiles(configPath: string): Record<string, string> {
  const resolved = path.resolve(configPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Configuration file not found: ${resolved}`);
  }
  const baseDir = path.dirname(resolved);
  const digests: Record<string, string> = {};

  const recordFile = (target: string): void => {
    const rel = path.relative(baseDir, target).replace(/\\/g, '/');
    digests[rel] = sha512(fs.readFileSync(target));
  };

  recordFile(resolved);
  const raw = fs.readFileSync(resolved, 'utf8');
  const parsed = resolved.endsWith('.json') ? (JSON.parse(raw) as unknown) : (YAML.parse(raw) as unknown);
  const includes =
    parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).includes)
      ? ((parsed as Record<string, unknown>).includes as unknown[])
      : [];

  for (const rel of includes) {
    if (typeof rel !== 'string' || !rel.trim()) continue;
    const target = path.resolve(baseDir, rel);
    if (!target.startsWith(baseDir + path.sep) && target !== baseDir) {
      throw new Error(`Config include escapes config directory: ${rel}`);
    }
    if (!fs.existsSync(target)) {
      throw new Error(`Included config file not found: ${target}`);
    }
    recordFile(target);
  }

  return digests;
}

function computeManifestDigest(files: Record<string, string>): string {
  return sha512(canonicalJson(files));
}

/**
 * Compute SHA-512 digests of every modular config file and sign them with RSA-PSS.
 */
export function signConfigManifest(
  configPath: string,
  privateKeyPem: string,
  publicKeyPem: string,
  outputPath: string,
): ConfigIntegrityManifest {
  const files = collectConfigFiles(configPath);
  const manifestSha512 = computeManifestDigest(files);
  const signature = signRsaPss(manifestSha512, privateKeyPem);
  const manifest: ConfigIntegrityManifest = {
    version: 1,
    signedAt: new Date().toISOString(),
    keyFingerprint: getPublicKeyFingerprint(publicKeyPem),
    manifestSha512,
    files,
    signature,
  };
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, JSON.stringify(manifest, null, 2), { encoding: 'utf8', mode: 0o644 });
  return manifest;
}

/**
 * Verify a signed config integrity manifest (all file SHA-512 hashes + RSA-PSS signature).
 */
export function verifyConfigManifest(
  configPath: string,
  publicKeyPem: string,
  manifestPath: string,
): ConfigVerifyResult {
  if (!fs.existsSync(manifestPath)) {
    return { valid: false, filesChecked: 0, reason: `Integrity manifest not found: ${manifestPath}` };
  }
  let manifest: ConfigIntegrityManifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as ConfigIntegrityManifest;
  } catch {
    return { valid: false, filesChecked: 0, reason: 'Invalid JSON in integrity manifest' };
  }
  if (manifest.version !== 1 || !manifest.files || typeof manifest.signature !== 'string') {
    return { valid: false, filesChecked: 0, reason: 'Malformed integrity manifest' };
  }

  const expectedKeyFp = getPublicKeyFingerprint(publicKeyPem);
  if (manifest.keyFingerprint && !timingSafeEqualStr(manifest.keyFingerprint, expectedKeyFp)) {
    return {
      valid: false,
      filesChecked: 0,
      reason: 'Integrity manifest signed by a different RSA key',
      keyFingerprint: manifest.keyFingerprint,
    };
  }

  const recomputedManifestHash = computeManifestDigest(manifest.files);
  if (!timingSafeEqualStr(recomputedManifestHash, manifest.manifestSha512)) {
    return { valid: false, filesChecked: 0, reason: 'manifestSha512 mismatch (tampered manifest)' };
  }

  if (!verifyRsaPss(manifest.manifestSha512, manifest.signature, publicKeyPem)) {
    return { valid: false, filesChecked: 0, reason: 'RSA-PSS signature verification failed' };
  }

  let currentFiles: Record<string, string>;
  try {
    currentFiles = collectConfigFiles(configPath);
  } catch (err) {
    return { valid: false, filesChecked: 0, reason: (err as Error).message };
  }

  const expectedNames = Object.keys(manifest.files).sort();
  const actualNames = Object.keys(currentFiles).sort();
  if (expectedNames.join('|') !== actualNames.join('|')) {
    return {
      valid: false,
      filesChecked: actualNames.length,
      reason: 'Config file set changed (file added or removed since signing)',
    };
  }

  for (const name of expectedNames) {
    if (!timingSafeEqualStr(manifest.files[name], currentFiles[name])) {
      return {
        valid: false,
        filesChecked: expectedNames.length,
        reason: `Config file modified since signing: ${name}`,
      };
    }
  }

  return {
    valid: true,
    filesChecked: expectedNames.length,
    keyFingerprint: manifest.keyFingerprint,
  };
}
