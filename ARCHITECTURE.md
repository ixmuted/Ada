# Ada — Technical Architecture & Research Notes

## 1. Key Findings from PrismarineJS Internals (Dec 2026)

During development, the installed `mineflayer@4.39.1`, `prismarine-physics`, `minecraft-data`, and `bedrock-protocol@3.59.0` packages were inspected directly:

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

4. **`bedrock-protocol` transport & npm 12 `EALLOWGIT`**
   - `bedrock-protocol` `3.60.0`–`3.62.0` depend on an unpublished Git commit of `prismarine-xbox-services`, which npm 12 rejects under default `allow-git` policy (`EALLOWGIT`).
   - **Solution:** Pinned `bedrock-protocol` to `3.59.0` (registry-only, zero Git deps, supports up to `1.26.0` / `26.10`) using pure-JS `jsp-raknet` transport by default so no C++/Rust compiler is required.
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
src/
├── cli.ts                     # CLI commands: start, init, validate, catalog, keygen, vault, encrypt/decrypt, sign/verify, verify-audit, doctor
├── index.ts                   # AdaApplication lifecycle orchestrator
├── config/                    # Zod 4 schema + YAML loader + enc: vault resolver
├── security/                  # AES-256-GCM, RSA-OAEP/PSS, SHA-256/512, HMAC, SecretVault, AuditChain
├── core/                      # Typed errors, Winston redacting logger, EventBus, LifecycleStateMachine, SessionScheduler
├── adapters/                  # Unified PlatformAdapter + JavaAdapter (Mineflayer) + BedrockAdapter (bedrock-protocol)
├── world/                     # 20 Hz SpectatorFlightEngine, TickController, GeofenceManager
├── choreography/              # Kinematics math, 124-action catalog, smooth executors, Markov engine
└── integrations/              # Stateless rate-limited Discord status webhook notifier (HMAC-signed)
```

## 3. Physics-Only Movement Invariant

- Zero `/tp` commands anywhere in `src/`.
- Zero direct position jumps (`position.set(...)` or Bedrock `mode: 'teleport'`).
- Every motion flows exclusively through active control states, 20 Hz velocity integration, clamped deltas, soft geofence steering, and minimum-jerk GCD-quantized look curves.
