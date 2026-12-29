# Ada

> **Lean, modular, cryptographically secured Minecraft Java & Bedrock spectator companion bot.**  
> Zero database · Zero web dashboard · Physics-only movement (zero teleports) · 124 smooth choreography actions.

Ada is built for **private, authorized Minecraft servers** (Vanilla, Paper, Fabric, Purpur, Bedrock Dedicated Server, or GeyserMC) where automated spectator companions are permitted.

---

## Highlights

- **Cross-Edition PrismarineJS Adapters**
  - **Java Edition (`mineflayer` `4.39.1`):** Supports MC `1.8` – `26.1` (including `1.21.11` & `26.1`), native SRV DNS resolution, `microsoft` MSA or `offline` auth, version-aware `gameMode` tracking, and a fix for Mineflayer's `1.20.3+` UUID `resource_pack_receive` double-packet bug.
  - **Bedrock Edition (`bedrock-protocol` `3.62.0`):** Pure-JS `jsp-raknet` transport (no C++/Rust toolchain required), Xbox/MSA or `offline` auth, `player_auth_input` tick-paced movement (no teleport mode).
- **Real 20 Hz Spectator Flight Physics (Zero Teleports)**
  - Compensates for `prismarine-physics` missing `abilities.flying` simulation — no survival gravity drift, no wall snags, no `/tp` commands, and no position jumps.
  - Uses exact Mineflayer/Java yaw basis equations, velocity damping (`0.91` horizontal / `0.6` vertical), soft 3D geofence steering, and defensive delta clamping.
- **124-Action Choreography Engine (12 Categories)**
  - `118` spectator-ready + `6` surface-only (hard-gated off in spectator mode) actions.
  - Minimum-jerk (`10t³ - 15t⁴ + 6t⁵`) camera trajectories, Minecraft mouse sensitivity GCD quantization (`0.15°` at `0.50` sens), Ornstein-Uhlenbeck micro-breathing drift, shortest-arc yaw normalization, Markov energy phases (`active` ↔ `cruise` ↔ `observe` ↔ `rest`), and repeat-cooldown memory.
- **Strong Cryptography Actually Wired at Runtime (`app/security/`)**
  - **OAuth Token Cache Encryption (`authCacheVault.ts`):** Seals Microsoft/Xbox tokens at rest (`<authCacheDir>.enc`, mode `0600`) with hybrid **RSA-2048/3072/4096-OAEP-SHA256 + AES-256-GCM** + optional outer **AES-256-GCM + scrypt** layer (`ADA_VAULT_KEY`) + **SHA-512** digest + **RSA-PSS** signature, decrypting into RAM-backed `/dev/shm` tmpfs and zero-wiping on disconnect.
  - **Config Integrity Manifest (`configIntegrity.ts`):** `ada sign-config` / `ada verify-config` sign all modular `config/*.yaml` files with **SHA-512 + RSA-PSS** (`requireSignedConfig: true` enforces on startup).
  - **AES-256-GCM Vault (`vault.ts`):** Protects `enc:<key>` references (`bot.host`, webhook URL, HMAC secret) with `scrypt` KDF, random 96-bit IV, and AAD.
  - **SHA-512 Audit Ledger + Off-Box Anchoring (`audit.ts`):** Defaults to **`version: 2` SHA-512** (backwards-compatible with legacy SHA-256 `v1`), with **RSA-PSS signed checkpoints** (`ada checkpoint-audit` / `auditAnchorToWebhook: true`) to catch local truncation or recomputation.
  - **Honest Webhook Signing (`discord.ts`):** Native `discord.com/api/webhooks/*` URLs ignore custom HMAC headers, so Ada only attaches `X-Ada-Timestamp`, `X-Ada-Body-SHA512`, and `X-Ada-Signature-256` for custom verifying relays (paired with `verifyWebhookSignature()`).
- **Smart Lifecycle & Server Automation**
  - Epoch-gated state machine preventing duplicate reconnect loops when `error` + `end` both fire.
  - Exponential backoff + jitter, spawn watchdog, terminal kick detection (banned/whitelist/version mismatch), and optional **UTC active schedule windows & periodic rest breaks**.
  - Permission-aware Java `1.20.3+` **`/tick freeze` / `/tick unfreeze` / `/tick query`** controller that always unfreezes **before** disconnecting.
- **Sisters Multi-Bot System (`app/sisters/`)**
  - Coordinates **Ada** (24/7 primary with occasional organic breaks) alongside **Eve**, **Natasha**, **Clara**, and **Alga** — each with distinct category weights, Markov energy transition matrices, tempos, formation biases, and altitudes.
  - Enforces a hard cap of **at most 2 active sister bots**, varied seeded scenes (`ada_only`, `ada_plus_one`, `ada_plus_two`, `one_sister`, `two_sisters`), mixed-scale human session durations (**quick 8–35m check-ins**, **medium ~45–95m sessions**, and **long 2–3h hangouts** scaled per sister's `stayDurationMultiplier`), **seeded multi-day breaks** (up to 1 sister away 1–3.5 days while the others rotate), seeded pair-affinity co-play weights, and always keeps at least one bot online except rare **4–5 second** all-bots-leave gaps (with `/tick unfreeze` before leaving).
  - Replaces Ada with a sister on **non-moderation** unexpected disconnects, while suppressing replacement on bans, whitelists, auth failures, or operator/moderator kicks.
  - Spatial variety (`together`, `apart`, `rendezvous`) and **private-message-only** banter (`/msg`, `/tell`, `/w`) using **244** common player phrases + **80 unique personality phrases each** for Ada, Eve, Natasha, Clara, and Alga (**644 total**) plus unscripted random words via **`random-words`**, with **intent detection** (e.g., farewells, greetings, questions, lag, weather, meetup), **seeded conversation topics** (2–4 turns), **probabilistic human-like replies** (never 100%), echo suppression, and anti-loop cooldowns.
- **Zero-False-Positive Health & Error Handling (`app/core/health.ts`)**
  - Refuses to claim a bot is working just because `isConnected()` is `true` — verifies live 20 Hz physics ticks, server packet activity, finite coordinates, game mode match, recent errors, and per-operation circuit breakers (`whisper`, `tick`, `navigation`).
- **Real Pathfinding & Seeded Organic Flight**
  - Uses **`mineflayer-pathfinder` `2.4.5`** (no digging, no towering) in survival/creative/adventure modes on Java Edition.
  - Uses a **3D Voxel A* flight pathfinder** (`app/world/pathfinder.ts`) with open-air cost preference, 3D corner guards, and line-of-sight smoothing in Spectator mode, plus continuous seeded harmonic movement (zero rigid step loops).
- **Hardened Shutdown & `/tick unfreeze`**
  - Handles `SIGINT`, `SIGTERM`, `SIGHUP`, and `SIGQUIT` with duplicate-signal guard, deadline timeout, logger flush, and pre-disconnect `/tick unfreeze` (even if local frozen tracking drifted out of sync).
- **Zero Bloat**
  - No MongoDB, no SQLite, no chat history archival, no Express/Socket.IO web server. Just a crisp TypeScript CLI with optional stateless status webhooks.

---

## Quick Start

```bash
npm install
npm run build

# 1. Edit the ready-to-use modular YAML files directly under config/
#    (config/bot.yaml, config/sisters.yaml, config/world.yaml, etc.)
#    Optionally copy .env.example -> .env for environment overrides (auto-loaded)

# 2. Validate configuration
node dist/cli.js validate

# 3. Generate RSA keypair (0600 private key) — enables hybrid OAuth token cache sealing!
node dist/cli.js keygen --bits 2048

# 4. Optionally sign your config/*.yaml manifest with RSA-PSS + SHA-512
node dist/cli.js sign-config

# 5. Store secrets encrypted with AES-256-GCM (optional; also adds outer layer to OAuth tokens)
export ADA_VAULT_KEY="$(openssl rand -base64 32)"
node dist/cli.js vault set discord_status_webhook "https://discord.com/api/webhooks/..."

# 6. Inspect environment & run Ada + Sisters
node dist/cli.js doctor
node dist/cli.js start
```

### CLI Commands

| Command | Description |
|---|---|
| `ada start [-c path]` | Start Ada (and Sisters if enabled) with graceful `SIGINT`/`SIGTERM`/`SIGHUP`/`SIGQUIT` shutdown & pre-disconnect `/tick unfreeze` |
| `ada init [-o dir]` | Confirm the ready-to-edit modular `config/` directory |
| `ada validate [-c path]` | Validate modular YAML + env overrides with Zod 4 and print redacted summary |
| `ada catalog` | List all 124 choreography actions grouped across 12 categories |
| `ada sisters [-c path]` | Print Sisters roster, seed, presence rules, session bands, multi-day breaks, and private-chat settings |
| `ada phrases` | Show counts for the 244 common + 5×80 personal phrases + `random-words` generator |
| `ada keygen [-c path] [--bits N]` | Generate RSA-2048/3072/4096 keypair (`0600` private key) |
| `ada vault <set\|get\|list\|delete>` | Manage AES-256-GCM encrypted secrets vault (`ADA_VAULT_KEY`) |
| `ada encrypt <text>` / `decrypt <env>` | Encrypt or decrypt standalone AES-256-GCM envelopes |
| `ada sign <file>` / `verify <file> <sig>` | Sign or verify files with RSA-PSS SHA-256 |
| `ada sign-config` / `verify-config` | Sign or verify modular `config/*.yaml` manifest with RSA-PSS + SHA-512 |
| `ada checkpoint-audit [-c path]` | Emit an RSA-PSS signed SHA-512 audit ledger checkpoint for off-box anchoring |
| `ada verify-audit [-c path]` | Verify SHA-512 (or legacy SHA-256) hash-chained audit ledger integrity |
| `ada doctor [-c path]` | Check Node version, `.env`, config, auth-cache encryption, config manifest, keys, vault, audit chain, and webhook mode |

---

## Configuration

Ready-to-edit modular YAML files live directly in `config/` (no `.example.yaml` copy step needed):
- [config/config.yaml](config/config.yaml) — Root manifest loading all parts via `includes:`
- [config/bot.yaml](config/bot.yaml) — Server host/port (`enc:<key>` supported), edition, auth, Bedrock mobile platform
- [config/lifecycle.yaml](config/lifecycle.yaml) — Autorejoin exponential backoff + jitter, watchdog, optional UTC schedule
- [config/world.yaml](config/world.yaml) — `/tick freeze`/`unfreeze`, pathfinding, geofence, waypoints
- [config/choreography.yaml](config/choreography.yaml) — Flight tuning, mouse sensitivity GCD, pitch bounds
- [config/sisters.yaml](config/sisters.yaml) — Ada + Eve, Natasha, Clara, Alga roster, seed, 2–3h sessions, multi-day breaks, private chat
- [config/security.yaml](config/security.yaml) — Encrypted OAuth token cache, RSA keys, config signing, vault, SHA-512 audit ledger & off-box anchoring
- [config/integrations.yaml](config/integrations.yaml) — Optional webhook (`auto` / `discord` / `relay`, `enc:<key>`)
- [config/logging.yaml](config/logging.yaml) — Log level, file, console formatting

Private local overrides can be stored in `config/*.local.yaml` or `.env` (both git-ignored; copy from [.env.example](.env.example)).

### Using Official Microsoft Authentication

Set `auth: "microsoft"` in `config/bot.yaml` (or `ADA_BOT_AUTH=microsoft` in `.env`). On first run, Ada logs a Microsoft/Xbox device-code URL & code in your terminal via `prismarine-auth` and seals tokens at rest (`<authCacheDir>.enc`, mode `0600`, hybrid RSA-OAEP + AES-256-GCM + SHA-512 + RSA-PSS when keys exist). See [docs/BEDROCK_AND_AUTH.md](docs/BEDROCK_AND_AUTH.md) for Java (`26.1` max via `mineflayer@4.39.1` vs Dec 2026 official `26.4.1`), Bedrock (`1.26.70` max via `bedrock-protocol@3.62.0` vs official `26.71`), mobile platform Title IDs, and the upstream `prismarine-auth` #182 note.

### Using Encrypted Vault References

Reference any vault entry directly inside `config/*.yaml` using `enc:<key>`:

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
npm run lint        # Biome 2.6 lint & format check
npm run lint:fix    # Auto-fix Biome lint/format issues
npm run typecheck   # Strict TypeScript 7 type-checking
npm run build       # Compile ESM output to dist/
npm test            # Run Vitest suite (62 tests across 8 files)
```

See [ARCHITECTURE.md](ARCHITECTURE.md) for deep protocol research notes (including `mineflayer` / `prismarine-physics` / `bedrock-protocol` findings) and [SECURITY.md](SECURITY.md) for cryptographic specifications and the honest same-host threat model.

## License

[MIT](LICENSE) — Note: Use Ada only on servers you own or where automated bots are explicitly permitted. Do not use Ada to bypass third-party hosting terms of service or anti-abuse controls.
