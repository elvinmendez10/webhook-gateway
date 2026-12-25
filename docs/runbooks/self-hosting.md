# Deploy a single-host gateway

To deploy everything on one VM, including PostgreSQL, Redis and HTTPS, follow [deploy to one Linux host](deploy-single-host.md). That page has scripts for Oracle Cloud Always Free. This page describes the general layout.

Run the API and worker on one Docker host behind an HTTPS reverse proxy. Use a dedicated PostgreSQL database and a Redis service with native TLS and no eviction. A named volume stores encrypted files for this database. Never share it with another database. This layout has one failure domain. Restore the database, volume and matching encryption keys together before declaring a restored instance ready.

## Prepare credentials

Create three protected environment files outside the checkout, mode 0600. Keep production credentials in the deployment secret manager. Compose injects each file into its own service. Anyone with Docker administration access can read those values.

| File           | Contents                                                                                                                                                                                                                                                                               |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| All three      | Set `PUBLIC_BASE_URL` to the external HTTPS origin, `QUEUE_PREFIX` to a unique name ending in `-prod` and `DATABASE_URL` to the same database with role-specific credentials and `?sslmode=verify-full`.                                                                               |
| Migration      | Use the schema owner here only. No webhook, Redis or payload secrets are needed.                                                                                                                                                                                                       |
| API            | Use login `gateway_api`. Set `REDIS_URL` to the authenticated `rediss://` URL, `SECRET_MANAGEMENT_API_TOKEN` to a random 32-byte hex value, source verification keys and any sending API keys.                                                                                         |
| Worker         | Use login `gateway_worker`. Set the same Redis URL and one unique outbound signing key per subscription.                                                                                                                                                                               |
| API and worker | Share `SECRET_GATEWAY_CORRELATION_KEY` and `SECRET_PAYLOADS_ENCRYPTION_KEYS`. Generate independent values with `openssl rand -base64 32`. Prefix only the payload key with `k1:`. Keep old payload keys until all retained files, events, retries and backups using them have expired. |

Create the two runtime logins without schema ownership, role inheritance from the owner, superuser or database creation rights. Use unique passwords. Supply a trusted CA for both services. Production rejects plaintext Redis, missing database TLS verification, loopback databases, example passwords, file secrets and development queue prefixes. Separate credentials still matter because a validator cannot identify a real development password by its value.

## Build and start

From the repository root, set the three absolute paths below. Use the same Compose project name across upgrades so the volume stays attached. The public port defaults to loopback 3000. The management port stays on container loopback.

```sh
export GATEWAY_IMAGE="webhook-gateway:$(git rev-parse --short=12 HEAD)"
export GATEWAY_MIGRATE_ENV=/etc/gateway/migrate.env
export GATEWAY_API_ENV=/etc/gateway/api.env
export GATEWAY_WORKER_ENV=/etc/gateway/worker.env
docker build -t "$GATEWAY_IMAGE" .
docker compose -p gateway-prod -f infra/compose.runtime.yaml config --quiet
docker compose -p gateway-prod -f infra/compose.runtime.yaml run --rm migrate
```

Use a protected PostgreSQL service definition for the database owner. Apply the runtime grants after migrations. Check existing role memberships separately because these grants do not revoke inherited privileges.

```sh
psql service=gateway-owner -v ON_ERROR_STOP=1 -f infra/runtime-grants.sql
docker compose -p gateway-prod -f infra/compose.runtime.yaml up -d --wait --wait-timeout 120
docker compose -p gateway-prod -f infra/compose.runtime.yaml ps
curl -fsS http://127.0.0.1:3000/health/ready
```

The migration job is idempotent and exits after success. The runtime containers run as UID 1000 with read-only roots and a writable payload volume. The API requires a current schema and writable payload storage. Redis downtime degrades delivery while durable intake stays available. The worker heartbeat checks recent relay progress. It cannot prove downstream delivery. Verify an authorized synthetic event and its signed receipt before switching traffic.

Forward only the intended webhook paths through the reverse proxy. Restrict app API paths to approved clients. Keep management, Postgres and Redis private. Preserve headers and bytes, disable body logging and set upload deadlines and provider-specific size limits. Each API process reserves up to 128 MiB of raw request capacity per provider using the configured maximum request size. With default limits that allows 64 email requests and two recordings concurrently. Budget additional memory for parsing, serialization, encryption and delivery.

## Operate and roll back

- Alert on failed health checks, worker restarts, rising 503s, oldest due work, dead letters, circuit openings and free disk space. Docker reports unhealthy containers but does not restart a process solely for failing health checks.
- Monitor queued work with `SELECT kind, count(*), min(available_at) FROM outbox WHERE completed_at IS NULL GROUP BY kind`. Check destination availability before replaying a backlog.
- The worker checks for unreferenced ciphertext every six hours with a 24-hour grace period. Monitor retained payloads separately. Back up before any data retention operation.
- Keep the stop grace period longer than the configured delivery lease. The template provides 75 seconds for the default 60-second lease. For upgrades, take a restore-tested snapshot and verify schema compatibility with the previous image.
- If the previous image supports the current schema, restore its image tag and run the same Compose up command. Otherwise stop writes and restore the matched database and payload snapshot in isolation, reconcile subsequent provider events, and only then return traffic. Never remove the runtime volume during a restart.
- Use the [pilot procedure](provider-cutover.md) to pause a single subscription. Rehearse from a clean checkout with `bun run release:check` before changing live endpoints.

## Verify a paired restore

The disposable release check stops the API before the worker starts, dumps PostgreSQL and copies the encrypted files into an empty volume. It keeps the original database under another name and restores the dump into a fresh database. Both runtime services switch to the copied volume. The check requires the pending work count to survive, an earlier webhook to remain a duplicate and the signed email and audio deliveries to reach the authorized receiver.

For a target-host drill, use an isolated network with provider ingress and outbound delivery disabled. Stop all writers, including workers and cleanup jobs, or use a coordinated snapshot. Record the database backup, payload snapshot, image version and encryption key identifiers together. Keep key material separately in the secret store. Restore roles and grants as well as the database and files. Compare pending work and delivery counts with the snapshot before starting workers. Verify decryption with a synthetic recording and route test receipts only to a controlled receiver. Record restore duration and the last recovered event time. Reconcile events after the snapshot and downstream receipts before enabling live delivery.

The disposable check reuses the PostgreSQL cluster, roles and test keys. It does not verify off-host backup retrieval, secret recovery or production recovery times.

## Idle Redis cost (WG-038)

Upstash bills every command, including commands executed inside Lua scripts (WG-020).

**Measured on 2026-12-22:** one worker plus the API, local Redis 7.4, 60 seconds with no traffic.

- About **50 commands per minute**, roughly **2.2 million per month**.
- Breakdown: `PING` 12 (API readiness probes), `EVALSHA` 17, `HGETALL` 6, `ZRANGEBYSCORE` 8, `LRANGE` 8 (queue polling at the 15-second interval).

**Each additional worker replica** adds its polling share. Traffic adds about one queue offer and one take per routed event and per delivery attempt.

**To estimate the monthly bill:** multiply the measured count by the chosen plan's per-command rate, and compare it with any fixed-plan allowance. Measure again on the target host by comparing `INFO commandstats` before and after an idle minute. The WG-020 estimate of about $14.50 per month per worker per queue assumed a 1-second poll, before the 15-second interval was chosen.

### Fitting the Upstash Free plan

Upstash Free includes 500,000 commands per month. The defaults above use about 2.2 million, so three settings spread out the idle polling:

| Variable                   | Default | Upstash Free |
| -------------------------- | ------- | ------------ |
| `QUEUE_POLL_MS`            | 15000   | 120000       |
| `QUEUE_LOCK_REFRESH_MS`    | 20000   | 60000        |
| `QUEUE_LOCK_EXPIRATION_MS` | 60000   | 180000       |

These settings don't slow normal delivery. The outbox relay runs in the same worker process, so every offer wakes the worker at once; the poll only catches work offered by another process. A longer lock expiration means work held by a crashed worker returns to the queue after about 3 minutes instead of 1. The 10-minute recovery sweep still applies.

**Measured on 2026-12-25:** one idle worker against local Redis 7.4 used 39.5 commands per minute with the defaults and 8.2 with the Upstash Free values, about 356,000 per month. The API's readiness `PING` comes on top: each probe sends one command, so probe every 60 seconds or more.

Traffic adds commands for each event and delivery, so the free plan suits low volumes only. Watch the Upstash usage page, and move to pay-as-you-go ($0.20 per 100,000 commands) before the limit is reached.
