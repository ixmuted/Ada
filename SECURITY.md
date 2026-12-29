# Security Policy

## Cryptographic Primitives

- **AES-256-GCM** (`src/security/aes.ts`): Authenticated encryption with random 96-bit IV, 128-bit GCM auth tag, `scrypt` KDF (`N=16384, r=8, p=1`), optional Additional Authenticated Data (AAD), and versioned envelope format (`v1:<salt>:<iv>:<tag>:<ciphertext>`). Used by `SecretVault` (`data/vault.enc`, mode `0600`).
- **RSA-OAEP / RSA-PSS + Hybrid Envelopes** (`src/security/rsa.ts`): 2048/3072/4096-bit SPKI/PKCS8 PEM keys (`0600` private key mode), SHA-256 OAEP key wrapping for hybrid AES-256-GCM envelopes, and SHA-256 RSA-PSS detached signing/verification.
- **SHA-256 / SHA-512 / HMAC-SHA256** (`src/security/hash.ts`): Canonical JSON digests, optional `X-Ada-Signature-256` webhook signing, and constant-time comparison via `crypto.timingSafeEqual`.
- **Tamper-Evident Audit Chain** (`src/security/audit.ts`): Append-only JSONL ledger chaining `SHA-256(prevHash + canonicalJson(entry))`. Verify anytime with `ada verify-audit`.
- **Secret Redaction** (`src/core/logger.ts`): Scrubs Discord webhook URLs, bearer tokens, and `ada_*` tokens before printing or writing logs.

## Operational Best Practices

- Never commit `config/config.yaml`, `.env`, `keys/*.pem`, `data/vault.enc`, `logs/`, or personal screenshots/IPs.
- Prefer `enc:<key>` vault references for Discord webhook URLs and HMAC secrets.
- Always run Ada only on Minecraft servers you own or where automated companion bots are explicitly authorized.
- For Bedrock/Microsoft authentication, Ada uses official `prismarine-auth` device-code flow (`onMsaCode`) rather than asking for raw passwords.

## Reporting Vulnerabilities

Open a private security advisory on GitHub or contact the repository maintainer directly before disclosing publicly.
