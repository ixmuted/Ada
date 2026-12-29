# Ada

> **Lean, modular, cryptographically secured Minecraft Java & Bedrock spectator companion bot.**  
> Zero database · Zero web dashboard · Physics-only movement (zero teleports) · 124 smooth choreography actions.

Ada is built for **private, authorized Minecraft servers** (Vanilla, Paper, Fabric, Purpur, Bedrock Dedicated Server, or GeyserMC) where automated spectator companions are permitted.

---

## Highlights

- **Cross-Edition PrismarineJS Adapters**
  - **Java Edition (`mineflayer` `4.39.1`):** Supports MC `1.8` – `26.1` (including `1.21.11` & `26.1`), native SRV DNS resolution, `microsoft` MSA or `offline` auth, version-aware `gameMode` tracking, and a fix for Mineflayer's `1.20.3+` UUID `resource_pack_receive` double-packet bug.
  - **Bedrock Edition (`bedrock-protocol` `3.59.0`):** Pure-JS `jsp-raknet` transport (no C++/Rust toolchain required), Xbox/MSA or `offline` auth, `player_auth_input` tick-paced movement (no teleport mode).
- **Real 20 Hz Spectator Flight Physics (Zero Teleports)**
  - Compensates for `prismarine-physics` missing `abilities.flying` simulation — no survival gravity drift, no wall snags, no `/tp` commands, and no position jumps.
  - Uses exact Mineflayer/Java yaw basis equations, velocity damping (`0.91` horizontal / `0.6` vertical), soft 3D geofence steering, and defensive delta clamping.
- **124-Action Choreography Engine (12 Categories)**
  - `118` spectator-ready + `6` surface-only (hard-gated off in spectator mode) actions.
  - Minimum-jerk (`10t³ - 15t⁴ + 6t⁵`) camera trajectories, Minecraft mouse sensitivity GCD quantization (`0.15°` at `0.50` sens), Ornstein-Uhlenbeck micro-breathing drift, shortest-arc yaw normalization, Markov energy phases (`active` ↔ `cruise` ↔ `observe` ↔ `rest`), and repeat-cooldown memory.
- **Strong Cryptography Built-In**
  - **AES-256-GCM** authenticated encryption (`scrypt` KDF, random 96-bit IV, AAD) for secrets vault (`data/vault.enc`, mode `0600`) and `enc:<key>` references in `config.yaml`.
  - **RSA-2048/3072/4096** (`RSA-OAEP-SHA256`, hybrid RSA+AES envelopes, `RSA-PSS-SHA256` file signing/verification).
  - **SHA-256 / SHA-512 / HMAC-SHA256** digests, constant-time comparisons, webhook payload signatures (`X-Ada-Signature-256`), and a **tamper-evident hash-chained audit ledger** (`logs/audit.jsonl`).
- **Smart Lifecycle & Server Automation**
  - Epoch-gated state machine preventing duplicate reconnect loops when `error` + `end` both fire.
  - Exponential backoff + jitter, spawn watchdog, terminal kick detection (banned/whitelist/version mismatch), and optional **UTC active schedule windows & periodic rest breaks**.
  - Permission-aware Java `1.20.3+` **`/tick freeze` / `/tick unfreeze` / `/tick query`** controller that always unfreezes **before** disconnecting.
- **Zero Bloat**
  - No MongoDB, no SQLite, no chat history archival, no Express/Socket.IO web server. Just a crisp TypeScript CLI with optional stateless Discord status webhooks.

---

## Quick Start

```bash
npm install
npm run build

# 1. Initialize config.yaml (git-ignored)
node dist/cli.js init

# 2. Validate configuration
node dist/cli.js validate

# 3. Generate RSA keypair (optional, 0600 private key)
node dist/cli.js keygen --bits 2048

# 4. Store secrets encrypted with AES-256-GCM (optional)
export ADA_VAULT_KEY="$(openssl rand -base64 32)"
node dist/cli.js vault set discord_status_webhook "https://discord.com/api/webhooks/..."

# 5. Inspect environment & run Ada
node dist/cli.js doctor
node dist/cli.js start
```

### CLI Commands

| Command | Description |
|---|---|
| `ada start [-c path]` | Start Ada with graceful `SIGINT`/`SIGTERM` shutdown & pre-disconnect `/tick unfreeze` |
| `ada init [-o path] [--force]` | Copy `config/config.example.yaml` to `config/config.yaml` |
| `ada validate [-c path]` | Validate YAML + env overrides with Zod 4 and print redacted summary |
| `ada catalog` | List all 124 choreography actions grouped across 12 categories |
| `ada keygen [-c path] [--bits N]` | Generate RSA-2048/3072/4096 keypair (`0600` private key) |
| `ada vault <set\|get\|list\|delete>` | Manage AES-256-GCM encrypted secrets vault (`ADA_VAULT_KEY`) |
| `ada encrypt <text>` / `decrypt <env>` | Encrypt or decrypt standalone AES-256-GCM envelopes |
| `ada sign <file>` / `verify <file> <sig>` | Sign or verify files with RSA-PSS SHA-256 |
| `ada verify-audit [-c path]` | Verify SHA-256 hash-chained audit ledger integrity |
| `ada doctor [-c path]` | Check Node version, config, keys, vault, and audit chain |

---

## Configuration

All settings live in `config/config.yaml` (copied from [config/config.example.yaml](config/config.example.yaml)) with Zod 4 validation and optional environment overrides (see [.env.example](.env.example)).

### Using Official Microsoft Authentication

Set `auth: "microsoft"` in `config/config.yaml`. On first run, Ada logs a Microsoft/Xbox device-code URL & code in your terminal via `prismarine-auth` and caches the token under `bot.authCacheDir` (git-ignored).

### Using Encrypted Vault References

Reference any vault entry directly inside `config/config.yaml` using `enc:<key>`:

```yaml
integrations:
  discord:
    enabled: true
    statusWebhook: "enc:discord_status_webhook"
    hmacSecret: "enc:discord_hmac_secret"
```

---

## Development

```bash
npm run typecheck   # Strict TypeScript 7 type-checking
npm run build       # Compile ESM output to dist/
npm test            # Run Vitest unit & integration suite
```

See [ARCHITECTURE.md](ARCHITECTURE.md) for deep protocol research notes (including `mineflayer` / `prismarine-physics` / `bedrock-protocol` findings) and [SECURITY.md](SECURITY.md) for cryptographic specifications.

## License

[MIT](LICENSE) — Note: Use Ada only on servers you own or where automated bots are explicitly permitted. Do not use Ada to bypass third-party hosting terms of service or anti-abuse controls.
