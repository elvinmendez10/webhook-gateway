# WG-020 spike: Effect PersistedQueue on Bun and Redis

The technical gate for [AIR-1841](https://linear.app/airobotix/issue/AIR-1841). See [FINDINGS.md](./FINDINGS.md) for results.

This is standalone until the monorepo (WG-001) exists; `src/queue.ts` will move to `packages/queue`.

```sh
bun install
bun run redis:up          # OrbStack/Docker: redis:7.4-alpine on 127.0.0.1:6379
bun run typecheck
bun test                  # contract suite against REDIS_URL (default local)
bun run measure 60        # command inventory + idle cost (local Redis only)

# Upstash (isolated DB only):
REDIS_URL='rediss://default:<token>@<db>.upstash.io:6379' bun test
```
