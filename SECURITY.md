# Security Policy

## Cryptographic Architecture & Actual Runtime Wiring

All primitives use Node.js built-in `node:crypto` (zero custom crypto, zero stubs):

- **Encrypted Microsoft/Xbox OAuth Token Cache (`app/security/authCacheVault.ts`):**
  - Wired into both `JavaAdapter` and `BedrockAdapter`.
  - Seals `prismarine-auth` token JSON files at rest into `<authCacheDir>.enc` (`mode 0600`) using the strongest available mode:
    1. `hybrid_rsa_aes_passphrase` (**RSA-2048/3072/4096-OAEP-SHA256** key wrap + **AES-256-GCM** DEK encryption + outer **AES-256-GCM + scrypt** layer via `ADA_VAULT_KEY` + **SHA-512** digest + **RSA-PSS** signature).
    2. `hybrid_rsa_aes` (RSA keypair without `ADA_VAULT_KEY`).
    3. `aes_passphrase` (`ADA_VAULT_KEY` without RSA keypair).
    4. `plaintext_fallback` (warns loudly if neither key is configured — never fakes encryption).
  - Unseals into an ephemeral `0700` directory preferring Linux RAM-backed **`/dev/shm`** tmpfs, seals immediately on `spawn`, and **overwrites with zeros before deleting** on disconnect/shutdown.
  - Binds AAD to `edition:botLabel` so a sealed archive for one bot cannot be swapped onto another.
- **RSA-PSS + SHA-512 Config Integrity Manifest (`app/security/configIntegrity.ts`):**
  - Run `ada sign-config` to write `config/.integrity.json` containing SHA-512 digests of `config/config.yaml` and every included YAML file, signed with **RSA-PSS-SHA256**.
  - Verify anytime via `ada verify-config` / `ada doctor`, or enforce on boot with `security.requireSignedConfig: true`.
- **AES-256-GCM Secrets Vault (`app/security/aes.ts`, `app/security/vault.ts`):**
  - `scrypt` KDF (`N=16384, r=8, p=1`), random 96-bit IV, 128-bit GCM auth tag, AAD, atomic `0600` persistence. Resolves `enc:<key>` references for `bot.host`, Discord webhook URL, and HMAC secret.
- **SHA-512 Hash-Chained Audit Ledger & Off-Box Anchoring (`app/security/audit.ts`):**
  - New ledgers default to **`version: 2` (SHA-512, 128-hex digests)** with constant-time verification (`crypto.timingSafeEqual`). Legacy `version: 1` SHA-256 ledgers remain verifiable (algorithm downgrades mid-chain are rejected).
  - Supports **RSA-PSS signed checkpoints** (`ada checkpoint-audit` or `security.auditAnchorToWebhook: true`) anchored off-box and verified via `verifyAgainstCheckpoint()` to detect truncation or full-chain recomputation.
- **Webhook Signing Honesty (`app/integrations/discord.ts`):**
  - Standard `discord.com/api/webhooks/*` endpoints **ignore** custom HMAC headers. In `webhookMode: "auto"`, Ada omits custom HMAC headers for native Discord URLs and logs an informational notice.
  - When routing through a custom verifying relay URL (or `webhookMode: "relay"`), Ada sends `X-Ada-Timestamp`, `X-Ada-Body-SHA512`, and timestamp-bound `X-Ada-Signature-256`, paired with a real constant-time, replay-checked verifier: `verifyWebhookSignature()`.
- **Log Redaction (`app/core/logger.ts`):**
  - Scrubs webhook URLs, bearer tokens, `access_token`/`refresh_token`/`password`/`ADA_VAULT_KEY` (quoted or unquoted), and both raw-key and passphrase-derived `v1:` AES-256-GCM envelopes — while leaving interactive Microsoft device-code `user_code` values readable.

## Honest Threat Model Limitations

- **Same-host compromise:** If an attacker obtains shell/root access on the **same machine** storing `.env` (`ADA_VAULT_KEY`), `keys/ada_rsa_private.pem`, and the live Node.js process, no local-only encryption can prevent key extraction or memory dumping. Protect production bots by isolating the host, injecting `ADA_VAULT_KEY` / keys via Docker secrets or a KMS/HSM instead of plaintext `.env` files, and pushing audit checkpoints **off-box**.
- **Operational hygiene:** Never commit `.env`, `keys/*.pem`, `data/`, `logs/`, `config/*.local.yaml`, or personal IPs/screenshots.

## Reporting Vulnerabilities

Open a private security advisory on GitHub or contact the repository maintainer directly before disclosing publicly.
