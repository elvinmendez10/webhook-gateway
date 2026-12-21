# WG-020 (AIR-1841): Effect PersistedQueue on Bun and Redis — findings

Date: 2026-12-21 · Author: Elvin Mendez · Status: **contract suite PASSED on local Redis and on Upstash (native TLS). Open: forced TLS reconnect on Upstash, final tuning, billing confirmation**

## Pinned versions

| Component              | Version                                                                                     | Notes                                                                                                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bun                    | 1.4.5                                                                                       | runtime + package manager + test runner                                                                                                                                    |
| `effect`               | **4.2.1** (npm `latest`, 2026-12-06)                                                        | `effect/persistence/PersistedQueue` and `effect/persistence/Redis`. The module is no longer under an `unstable/` import path, but is still annotated `@stability unstable` |
| `@effect/platform-bun` | **4.2.1**                                                                                   | `BunRedis.layer({ url, tls: true })` wraps Bun's built-in `RedisClient` (no ioredis/node-redis dependency)                                                                 |
| `typescript`           | 7.1.2                                                                                       | team uses TS 7 (qalitycs 7.0.2)                                                                                                                                            |
| Redis (local)          | 7.4.12 (`redis:7.4-alpine`, OrbStack 2.2.5)                                                 | AOF on, loopback-only port                                                                                                                                                 |
| Upstash                | reports `redis_version:8.4.0`; isolated free DB `wg020-spike`, native TLS `rediss://…:6379` | Credentials kept out of the repo                                                                                                                                           |

Composition (`src/queue.ts`):
`PersistedQueue.layer ← layerStoreRedis({ prefix, pollInterval, lockRefreshInterval, lockExpiration }) ← BunRedis.layer({ url })`, then `PersistedQueue.make({ name, schema: Struct{ workId, dispatchVersion }, maxAttempts, retrySchedule })`.

**The same application queue code passes against both targets. The acceptance criterion is met.**

## Compatibility matrix

| Contract check                                                                                   | Local Redis 7.4                                                      | Upstash (`rediss://`, native TLS)                                                                 |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| offer → scoped take → complete                                                                   | ✅                                                                   | ✅                                                                                                |
| failing handler → retry (attempts 1-based)                                                       | ✅                                                                   | ✅                                                                                                |
| maxAttempts exhausted → dead-letter list, no further delivery                                    | ✅                                                                   | ✅                                                                                                |
| repeated custom ids deduplicated (before and after completion)                                   | ✅                                                                   | ✅                                                                                                |
| `cleanup` releases completed ids                                                                 | ✅                                                                   | ✅                                                                                                |
| delayed offer not delivered early                                                                | ✅                                                                   | ✅                                                                                                |
| 2 competing workers, 40 items → each exactly once                                                | ✅ 20/20                                                             | ✅ 21/19                                                                                          |
| slow handler: lock refresh prevents stealing                                                     | ✅                                                                   | ✅                                                                                                |
| `SIGKILL` mid-handler → recovered by other worker (attempt 2), lockExpiration 1s / refresh 300ms | ✅ ~1.25s                                                            | ✅ 1.19–1.65s                                                                                     |
| same-process offer wakes waiting taker (pollInterval 10s)                                        | ✅ 3ms                                                               | ✅ 244–458ms                                                                                      |
| cross-process offer bounded by pollInterval (2s)                                                 | ✅ 1.7s                                                              | ✅ 2.3–2.4s                                                                                       |
| Lua: `SCRIPT LOAD` / `EVALSHA`, `cjson`, keys not declared in `KEYS`                             | ✅                                                                   | ✅ accepted                                                                                       |
| connection loss under a waiting worker                                                           | ✅ container restart: 1 WARN log, auto-reconnect, next item in 141ms | ⚠️ not forced: Upstash rejects `CLIENT KILL`. Normal operation after the attempt: pickup in 865ms |

- **Runs:** local 11/11 on 4 consecutive runs; Upstash 11/11 on 3 consecutive runs (about 33s each, network-bound).
- **Upstash connection:** first `PING` about 490ms including the TLS handshake.

```sh
REDIS_URL='rediss://default:<token>@<db>.upstash.io:6379' bun test
REDIS_URL='rediss://…' bun run scripts/measure-upstash.ts 60
```

Note on copying the URL from the Upstash console: the "redis-cli" snippet is `redis-cli --tls -u redis://…`. The client needs `rediss://` (TLS); the plain `redis://` form from that snippet is not enough.

## Redis command inventory (store implementation, effect 4.2.1)

- **Client → server:** `SCRIPT LOAD`, `EVALSHA`, `RPUSH` and `ZADD` (auto-id offers), `SCAN` and `ZREMRANGEBYSCORE` (cleanup), plus `HELLO`.
- **Inside 10 Lua scripts** (offer, offerDelayed, take, complete, retry, requeue, failed, resetQueue, expireAll, trimFailed):
  `ZRANGEBYSCORE ZREM LRANGE LTRIM RPUSH ZADD(NX/XX) ZSCORE SET(PX) DEL EXISTS HSET HGET HGETALL HDEL HINCRBY LINDEX LPOP`, plus Lua `cjson.decode`, `unpack`, `string.format`.
- **Keys:** `{prefix}{queue}`, plus `:pending :failed :delayed :attempts :ids :owners`, plus per-claim lock keys `{prefix}lock:{uuid}:{n}`. Lock keys are created inside scripts without being declared in `KEYS`; Upstash accepts this.
- **Not available on Upstash:** `CLIENT KILL`, `INFO commandstats` (returns empty), `CONFIG RESETSTAT`. The store uses none of them.

## Idle cost (1 worker, 1 queue, waiting on an empty queue, 60s windows)

| pollInterval | Local: client cmds/s | Local: inner script cmds/s | **Upstash: processed cmds/s** | Upstash per 30 days | ≈ PAYG $/month* |
| ------------ | -------------------- | -------------------------- | ----------------------------- | ------------------- | --------------- |
| 1s (default) | 1.08                 | 2.03                       | **2.80**                      | 7.26M               | **≈ $14.50**    |
| 5s           | 0.28                 | 0.43                       | **0.65**                      | 1.68M               | **≈ $3.40**     |
| 15s          | 0.15                 | 0.17                       | (est. ≈ 0.3)                  | ≈ 0.8M              | ≈ $1.60         |

\*$0.20 per 100K commands; the free tier is 500K/month; the fixed 250MB plan is $10/month with no command billing.

**Upstash's `total_commands_processed` includes commands run inside Lua scripts.** Three suite runs moved it by about 4.9K, matching the local total including inner commands. If billing follows this counter, each `EVALSHA` costs 1 + its inner commands.

- To confirm, check _Console → database → Usage_ after a known workload.
- Cost multiplies by workers × queues: 2 workers × 3 queues at the 1s default is about $87/month PAYG.
- **Recommendation:** pollInterval 5–15s (finding 1 keeps relay latency near zero), plus the fixed $10 plan if there will be more than about 3 worker-queue pairs.

## Findings that affect later tasks

| #   | Finding                                                                                                                                                                                                                                                                                                                                                                                    | Impacts           |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------- |
| 1   | **Same-process offers skip polling** (the store nudges its own poller): about 3ms locally and about 0.3s on Upstash, even with a 10s `pollInterval`. If the outbox relay lives in the worker process, as the spec's `apps/worker` layout has it, a 5–15s `pollInterval` costs no latency for relay-originated work. Only cross-process offers and retries/delays wait for a poll           | WG-021, WG-024    |
| 2   | **Crash recovery time ≈ lockExpiration + up to lockRefreshInterval.** Defaults are 90s + 30s, so up to about 2 min. A shorter lock means more refresh traffic (`expireAll` per worker and `resetQueue` per queue, each per refresh interval). Suggest about 30s/10s                                                                                                                        | WG-024, WG-028    |
| 3   | **A crash consumes an attempt; an interrupt does not** (released and requeued). Graceful shutdown must interrupt handlers, not kill the process                                                                                                                                                                                                                                            | WG-024            |
| 4   | **Completed ids stay reserved for 30 days** (`layerCleanup` default `timeToLive`); failed ids are kept forever unless `failedTimeToLive` is set. If the recovery sweep re-offers the same `workId:dispatchVersion` for work that PG still says is pending, Redis ignores it while that id is retained. **Redispatch must bump `dispatchVersion`.** Run `layerCleanup` in one instance only | WG-021, WG-023    |
| 5   | **Dead-letter records persist `Cause.pretty(cause)` in Redis.** Handler errors must be mapped to payload-free typed errors before failing (spec invariant 10)                                                                                                                                                                                                                              | WG-025, WG-027    |
| 6   | **Delayed offers use the offering process's clock** and are released by the worker's clock. Avoid delayed offers from the API process, or rely on NTP                                                                                                                                                                                                                                      | WG-021, WG-027    |
| 7   | **Lock format is not compatible across `effect` upgrades.** Stop all old workers and let their locks expire before starting upgraded ones; never flush Redis                                                                                                                                                                                                                               | WG-038 runbook    |
| 8   | **Avoid Redis pub/sub on Bun:** Bun subscribers don't reconnect. The store doesn't use pub/sub                                                                                                                                                                                                                                                                                             | WG-024            |
| 9   | **Library-level retries:** `PersistedQueue` retries handler failures with its own `retrySchedule`. The spec requires that domain HTTP retries are not duplicated by the queue library, so delivery handlers should settle successfully after recording the attempt in PG and schedule the next attempt themselves                                                                          | WG-027 acceptance |
| 10  | **Upstash round trips are about 100–300ms from this machine.** Lock settings need margin: a 1s `lockExpiration` worked in tests but is too tight for production. Deploy workers in, or close to, the Upstash region                                                                                                                                                                        | WG-024, WG-038    |

## Remaining to close WG-020

- [x] An isolated Upstash database (`wg020-spike`, free tier) with credentials kept outside the repo.
- [x] Run the contract suite against Upstash: 11/11 passing, 3/3 runs.
- [x] Lua compatibility on Upstash (undeclared keys, `cjson`, `EVALSHA`).
- [ ] Confirm the billing model from the Upstash Usage tab (the processed counter suggests inner script commands count).
- [ ] Forced TLS reconnect on Upstash. `CLIENT KILL` is unavailable, so this needs a network-level test (e.g. a toxiproxy or `pfctl` drop) or a reboot-like event.
- [ ] Pick final `pollInterval`, `lockExpiration` and `lockRefreshInterval` with Angel, based on the cost table.
- [ ] Port `src/queue.ts` into `packages/queue` once WG-001 to WG-005 land.
