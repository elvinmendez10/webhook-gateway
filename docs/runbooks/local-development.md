# Local development

## Prerequisites

- Bun 1.4.5 (`bun --version`).
- OrbStack, which provides Docker and Compose; Docker Desktop is not needed. Check that it is active:

```sh
docker context ls                   # "orbstack" should be present (and current)
docker --context orbstack info >/dev/null && echo ok
```

## First run

```sh
cp .env.example .env                # then set a random POSTGRES_PASSWORD and the same value in DATABASE_URL
bun install --frozen-lockfile
bun run infra:up                    # Postgres 17 + Redis 7.4 on 127.0.0.1, persistent named volumes
bun run check                       # format, lint, typecheck, unit tests
bun run test:integration            # needs infra:up (Redis queue contract suite)
```

To generate a password: `openssl rand -hex 24`. `.env` is git-ignored; never commit it.

## Checks

```sh
docker --context orbstack compose -f infra/compose.yaml exec postgres psql -U gateway -d gateway -c "SELECT 1"
docker --context orbstack compose -f infra/compose.yaml exec redis redis-cli ping
bun run infra:status
```

Redis runs with AOF (`appendonly yes`) and `maxmemory-policy noeviction`, so queue keys are never silently evicted. Both ports bind to `127.0.0.1` only.

## Stop and start

```sh
bun run infra:stop                  # routine shutdown; data stays in the named volumes
bun run infra:up
```

**Never run `docker compose down -v` for routine shutdown.** It deletes the `pgdata` and `redisdata` volumes. Only do it to deliberately reset local data.

## Upstash (production Redis) checks

The queue contract suite runs against any Redis URL. Use an isolated Upstash database, never production, and pass the URL through the environment, never through a file in the repo:

```sh
REDIS_URL='rediss://default:<password>@<db>.upstash.io:6379' bun run --cwd packages/queue test:integration
```

Findings and cost measurements: [docs/spikes/wg-020-persisted-queue-findings.md](../spikes/wg-020-persisted-queue-findings.md).
