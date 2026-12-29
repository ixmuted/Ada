# Ada — Technical Architecture & Research Notes

## 1. Key Findings from PrismarineJS Internals (Dec 2026)

During development, the installed `mineflayer@4.39.1`, `prismarine-physics`, `minecraft-data`, and `bedrock-protocol@3.62.0` packages were inspected directly:

1. **`prismarine-physics` lacks Spectator/Creative flight simulation**
   - `prismarine-physics/index.js` simulates walking, liquid, and elytra physics — it does **not** simulate `abilities.flying`. Leaving `bot.physicsEnabled = true` in Spectator mode applies survival gravity and wall collisions.
   - **Solution (`src/world/spectatorPhysics.ts`):** When `bot.game.gameMode === 'spectator'`, `JavaAdapter` disables `bot.physicsEnabled` (preventing survival gravity) while keeping Mineflayer's 20 Hz `updatePosition()` packet sender and `1.21.2+` `tick_end` writer running, and drives velocity integration directly from active control states using the exact yaw basis verified in `prismarine-physics/index.js`:
     - `look = (-sin(yaw) * cos(pitch), sin(pitch), -cos(yaw) * cos(pitch))`
     - `vx += strafe * cos(yaw) - forward * sin(yaw)`
     - `vz += -forward * cos(yaw) - strafe * sin(yaw)`
     - `strafe = (right - left) * 0.98`, `forward = (forward - back) * 0.98`
     - `vy += (jump - sneak) * flyingSpeed * 3.0` (no gravity)
     - Damping: `vx *= 0.91`, `vz *= 0.91`, `vy *= 0.6`

2. **Mineflayer `resource_pack.js` UUID double-packet bug**
   - In `mineflayer@4.39.1`, `denyResourcePack()` is missing an `else` branch, causing it to emit **two** `resource_pack_receive` packets on UUID-based `1.20.3+` servers (one with `uuid`, one without).
   - **Solution (`src/adapters/javaAdapter.ts`):** Writes the single version-appropriate `resource_pack_receive` packet directly.

3. **Legacy raw `player_info` listener incompatibility**
   - Minecraft `1.19.3+` replaced `player_info` with `player_info_update` (bitmask entry schema). Raw listeners expecting `packet.data[].gamemode` crash or fail silently.
   - **Solution:** Uses Mineflayer's native `game` plugin (`bot.game.gameMode` and `bot.players[name]?.gamemode`), which supports MC `1.8` – `26.1` including `1.20.5+` `worldState`.

4. **`bedrock-protocol` transport & `prismarine-xbox-services` override**
   - `bedrock-protocol` `3.60.0`–`3.62.0` depend on an unpublished Git commit of `prismarine-xbox-services` (`github:PrismarineJS/prismarine-xbox-services#052a9676f514c5470a723651b1dbb1adcf238944`), which npm 12 rejects under default `allow-git` policy (`EALLOWGIT`) and which fails without Git/SSH in Alpine containers.
   - **Solution:** Upgraded to `bedrock-protocol@^3.62.0` (native `1.26.70` support) with a `package.json` `overrides` entry resolving `prismarine-xbox-services` to its immutable GitHub HTTPS tarball (`codeload.github.com/.../tar.gz/052a9676f514c5470a723651b1dbb1adcf238944`) with `sha512` lockfile integrity, while keeping pure-JS `jsp-raknet` transport by default so no C++/Rust compiler is required.
   - Uses `player_auth_input` packets matching `bedrock_1.21.93` `InputFlag` bit names with `delta = nextPos - prevPos` and `mode: 'normal'` semantics (never teleport).

5. **Minecraft mouse sensitivity GCD & float32 yaw precision**
   - Vanilla mouse turns step in discrete increments: `f = sens * 0.6 + 0.2`, `stepDeg = f^3 * 8 * 0.15` (`0.15°` at default `0.50` sensitivity).
   - Unbounded monotonic yaw loses float32 precision above `2^22`. Ada wraps angles into `(-π, π]` using shortest-arc deltas.

6. **Server-side `/tick freeze` & idle timeouts**
   - Java `1.20.3+` `/tick freeze` / `/tick unfreeze` / `/tick query` require **operator permission level 3**. Bedrock does not support `/tick`.
   - `TickController` checks `adapter.supportsTickCommand`, detects permission errors from server messages without spamming, debounces empty-server freezes, and **unfreezes BEFORE `adapter.disconnect()`** while the socket is still writable.
   - Dedicated Java servers (`Vanilla`/`Paper`/`Fabric`/`Purpur`) manage idle kicks via `player-idle-timeout` in `server.properties` (`0` disables idle kick). Free third-party hosts such as Aternos shut down empty servers via their own server-side countdown and restrict automated bots in their terms of service; Ada is designed strictly for servers where bots are permitted.

## 2. Module Map

```text
app/
├── cli.ts                     # CLI commands: start, init, validate, catalog, sisters, phrases, keygen, vault, encrypt/decrypt, sign/verify, verify-audit, doctor
├── index.ts                   # AdaApplication lifecycle orchestrator
├── config/                    # Zod 4 schema + modular YAML loader (config/*.yaml includes) + enc: vault resolver
├── security/                  # AES-256-GCM, RSA-OAEP/PSS, SHA-256/512, HMAC, SecretVault, AuditChain
├── core/                      # Typed errors (moderation detection), BotHealthMonitor & OperationCircuitBreaker, Winston redacting logger, EventBus, LifecycleStateMachine, SessionScheduler
├── adapters/                  # Unified PlatformAdapter + JavaAdapter (Mineflayer + pathfinder) + BedrockAdapter (Android/iOS/Switch/PS authTitle + BDS move correction)
├── world/                     # 20 Hz SpectatorFlightEngine, 3D Voxel A* pathfinder, TickController (force pre-leave unfreeze), GeofenceManager
├── choreography/              # Kinematics math, 124-action catalog, seeded organic executors (no rigid step loops), Markov engine with per-bot matrices
├── sisters/                   # Modular Sisters orchestrator (Ada + Eve, Natasha, Clara, Alga), custom personality weights, formations, private chat, BotInstance
│   └── phrases/               # 244 common phrases + 5x80 unique per-bot phrases + random-words generator
└── integrations/              # Stateless rate-limited Discord status webhook notifier (HMAC-signed)
```

## 3. Movement Honesty & Physics-Only Invariant

- **Java non-spectator modes (`survival`/`creative`/`adventure`):** Control states + `mineflayer-pathfinder@2.4.5` run through Mineflayer's native `prismarine-physics` loop. Mineflayer itself sends standard client `position`/`position_look`/`tick_end` packets.
- **Java Spectator mode:** Verified in `node_modules/mineflayer/lib/plugins/physics.js` (lines 88–98) — when `bot.physicsEnabled = false` and `shouldUsePhysics = true`, Mineflayer skips survival gravity while keeping `updatePosition(now)` and `tick_end` active. Ada integrates velocity at 20 Hz from real WASD/Jump/Sneak/Sprint control states using vanilla flying drag (`0.91` horizontal / `0.6` vertical). Zero `/tp`, zero forged teleport packets, zero `packet_spectate` (which teleports server-side).
- **Bedrock Edition:** Verified via `docs.levimc.org/bedboo` — Bedrock movement is server-authoritative via 20 Hz `player_auth_input` packets required from every client. `BedrockAdapter` sends tick-paced `delta` steps computed from control states (never `mode: 'teleport'`) and honors `correct_player_move_prediction` packets.
- **Zero rigid step loops:** `orbit` and `path` executors use seeded continuous harmonic/phase modulation and randomized durations so Ada and her sisters never fly identical lockstep patterns.

## 4. Zero-False-Positive Health Monitoring (`app/core/health.ts`)

`BotHealthMonitor` refuses to report `status: 'healthy'` / `isActuallyWorking: true` merely because `isConnected()` is `true`. It flags `degraded` or `unhealthy` when:
- Entity position is missing or non-finite (`NaN`/`Infinity`).
- The 20 Hz physics/flight loop goes stale past grace period.
- The server produces zero packet/activity events inside the silence threshold (half-open TCP socket detection).
- `gameMode` is mismatched or `unknown` under `spectatorOnly: true`.
- Operation circuit breakers (`whisper`, `tick`, `navigation`) trip open, or repeated/critical errors occurred recently.

## 5. Sisters System & Authentication Notes

See [docs/BEDROCK_AND_AUTH.md](docs/BEDROCK_AND_AUTH.md) for verified details on Bedrock mobile accounts (`android` / `ios` / `playstation` / `nintendo`), Microsoft OAuth2 device-code authentication, Xbox Gamertags vs. Java licenses, spectator protocol limits, and `SIGTERM`/`SIGINT`/`SIGHUP`/`SIGQUIT` pre-disconnect `/tick unfreeze` shutdown.
