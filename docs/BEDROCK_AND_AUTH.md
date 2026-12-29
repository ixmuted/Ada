# Bedrock Mobile Accounts & Microsoft Authentication Research

Verified directly against installed `prismarine-auth@3.1.1`, `bedrock-protocol@3.59.0`, `mineflayer@4.39.1`, and `minecraft-data@3.120.0` alongside official Microsoft / Minecraft account rules.

## 1. Can Bedrock Mobile Accounts Be Used?

**Yes — for Bedrock Edition servers only**, using legitimate Microsoft / Xbox Live OAuth device-code sign-in.

Inside `node_modules/prismarine-auth/src/common/Titles.js` and `node_modules/bedrock-protocol/src/client/auth.js`, the following official client Title IDs and `deviceOS` mappings are supported:

| `bot.bedrockAuthPlatform` | Title ID | `deviceType` | `deviceOS` |
|---|---|---|---|
| `android` | `0000000048183522` | `Android` | `1` |
| `ios` | `000000004c17c01a` | `iOS` | `2` |
| `playstation` | `000000004827c78e` | `PlayStation` | `11` |
| `nintendo` *(default)* | `00000000441cc96b` | `Nintendo` | `12` |

`bedrock-protocol` checks that `deviceOS` agrees with the `authTitle` used to obtain the Xbox/XSTS/PlayFab chain. Ada exposes `bot.bedrockAuthPlatform` (and per-sister overrides in `sisters.roster[]`) so you can legitimately authenticate with your mobile Bedrock account's platform profile.

## 2. How Microsoft Login Works (`prismarine-auth`)

1. Ada calls `mineflayer` (`auth: 'microsoft'`) or `bedrock-protocol` (`offline: false`) with an isolated `authCacheDir` per bot (`./data/auth-cache/<name>`).
2. `prismarine-auth` starts the **OAuth2 Device Code flow** and emits `onMsaCode` (`verification_uri` + `user_code`) in the terminal — no raw password is ever asked for or stored.
3. The token manager chain exchanges the Microsoft Live token → **Xbox Live User Token** → **XSTS Token** → either:
   - **Java Edition (`Titles.MinecraftJava` / `00000000402b5328`):** `MinecraftJavaTokenManager` requests a Minecraft Services bearer token and checks Java Edition ownership entitlement + Java profile.
   - **Bedrock Edition (`MinecraftAndroid` / `MinecraftIOS` / `MinecraftNintendoSwitch` / `MinecraftPlaystation`):** `MinecraftBedrockTokenManager` + `PlayfabTokenManager` obtain the signed multiplayer certificate chain and Xbox profile (`displayName`, `XUID`, `identity`).
4. Cached refresh tokens stay in `authCacheDir` (git-ignored).

## 3. Java Edition vs. Bedrock Edition vs. Xbox Gamertags

| Capability | Bedrock-only mobile account (Google Play / App Store) | PC bundle (`Minecraft: Java & Bedrock Edition`) |
|---|---|---|
| Authenticate with Microsoft / Xbox Live | Yes | Yes |
| Has an Xbox Gamertag | Yes | Yes |
| Join **Bedrock** servers (BDS, Realms, GeyserMC Bedrock side) | **Yes** | **Yes** (if Bedrock PC owned) |
| Join online-mode **Java** servers | **No** (no Java entitlement → HTTP 403 / no profile) | **Yes** |
| Separate Java username vs. Xbox Gamertag | N/A (Gamertag only) | **Yes** (Java profile name and Xbox Gamertag are distinct identities on the same MSA) |
| Concurrent bots from 1 account on same server | **No** (1 session per account; duplicate login kicks prior session) | **No** (1 session per account per server) |

**Practical requirement for the Sisters system:**
- On **online-mode** servers, every bot that is online simultaneously needs its own **legitimate** licensed account (never fabricate accounts or credentials).
- On **private offline/LAN/authorized test** servers, `auth: "offline"` lets Ada, Eve, Natasha, Clara, and Alga connect with distinct usernames without separate licenses.
- Note on cross-play: Java and Bedrock players cannot directly `/msg` each other across unbridged vanilla servers; on **GeyserMC**, Bedrock clients connect as Bedrock identities (often prefixed with `.`), which Ada's whisper username sanitizer supports (`SAFE_USERNAME_RE` allows `.`).

## 4. Spectator Mode & Protocol Notes

Verified in `minecraft-data@3.120.0`:
- **Java `1.21.11`:**
  - `packet_abilities` (clientbound): `flags`, `flyingSpeed`, `walkingSpeed`. Serverbound sends only `flags` (`i8`).
  - **Scroll-wheel flight speed** is purely **client-side** in vanilla Java (not sent to the server as a speed packet). Ada models this safely via a clamped local `speedMultiplier` (`[0.25, 2.0]`), keeping per-tick deltas well below vanilla spectator maximums (`2.178 b/tick` walk / `4.355 b/tick` sprint).
  - `packet_spectate` (serverbound): exists with `{ target: UUID }`, **but instructs the server to teleport the player directly to the entity**. Ada intentionally does **not** send `packet_spectate`, preserving the zero-teleport physics-only invariant by using smooth camera look curves and flight steering instead.
- **Bedrock `1.21.93`:**
  - `start_game` `GameMode` maps `3` (`survival_spectator`), `4` (`creative_spectator`), and `6` (`spectator`).
  - Movement uses `player_auth_input` with `InputFlag` bitflags (`ascend`, `descend`, `up`, `down`, `left`, `right`, `sprinting`, `want_up`, `want_down`).
  - Bedrock lacks Java's `/tick` command (`supportsTickCommand = false`).
- **Pathfinding:**
  - Non-spectator Java modes use `mineflayer-pathfinder@2.4.5` (`canDig = false`, `allow1by1towers = false`, `scafoldingBlocks = []`, configurable parkour/doors).
  - Spectator mode (Java & Bedrock) uses Ada's real 3D Voxel A* flight pathfinder (`app/world/pathfinder.ts`) with open-air cost preference, corner-cutting guards, line-of-sight string-pulling smoothing, and phase-through fallback when completely boxed inside terrain.

## 5. Latest Minecraft Versions & Package Verification (December 2026)

Mojang transitioned Minecraft to year-based versioning (`26.x`) in 2026:

| Edition | Latest Official Release (Dec 2026) | Latest Version Supported by Installed Packages | Package Pin |
|---|---|---|---|
| **Java Edition** | `26.4` (Dec 8, 2026) / `26.4.1` (Dec 17, 2026) | `1.21.11` & **`26.1`** (`26.2`–`26.4.1` lag upstream) | `mineflayer@4.39.1`, `minecraft-data@3.120.0` |
| **Bedrock Edition** | `26.70` (Dec 8, 2026) / `26.71` (Dec 15, 2026) | **`1.26.70`** (latest registry-safe build) | `bedrock-protocol@3.59.0`, `minecraft-data@3.120.0` |

### Intentional Dependency Pins
- **`bedrock-protocol@3.59.0` (not `3.62.0`):** `bedrock-protocol@3.62.0` introduced an unpublished Git dependency (`"prismarine-xbox-services": "github:PrismarineJS/prismarine-xbox-services#052a9676f514c5470a723651b1dbb1adcf238944"`), which npm 12 rejects under default policy (`EALLOWGIT`). Staying on `3.59.0` preserves pure-registry, reproducible installs via `npm ci`.
- **`@types/node@^22.19.0` (not `26.x`):** Both the runtime environment and `Dockerfile` target **Node.js 22** (`node:22-alpine`). Keeping `@types/node` on the `22.x` line prevents TypeScript from accepting APIs unavailable at runtime.
- **`mineflayer-pathfinder@2.4.5`:** Latest published npm release.
- **`prismarine-auth@3.1.1`:** Latest published npm release implementing real OAuth2 device-code → Xbox Live → XSTS → Minecraft Java / Bedrock + PlayFab flows.

### Known Upstream Auth Caveat
- **Java Edition HTTP 403 (`prismarine-auth` issue #182, Sep 2026):** Beyond accounts that do not own Java Edition, some users have reported upstream HTTP `403` errors when authenticating against `Titles.MinecraftJava` due to Mojang/Entra request-filtering changes. Ada surfaces auth failures honestly and classifies `auth_failed` as a moderation/access disconnect (never faking login or looping endlessly).
- No fake/mock authentication code exists anywhere in Ada.

