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
cp .env.example .env                # set a random POSTGRES_PASSWORD (same value in DATABASE_URL) and SECRET_MANAGEMENT_API_TOKEN
bun install --frozen-lockfile
bun run local:up                    # infra:up (Postgres 17 + Redis 7.4 on 127.0.0.1) + db:migrate
bun run check                       # format, lint, typecheck, unit tests
bun run test:integration            # PostgreSQL schema tests + Redis queue contract suite
bun run dev                         # API (public :3000, management :3001) + fixture receiver (:4010), with --watch
```

To generate secrets: `openssl rand -hex 24`. `.env` and `.local/` are git-ignored; never commit them.

## Register a source (WG-008)

```sh
bun run gw:bootstrap --org "AI Robotix" --env development --app agt-engine \
  --provider resend --account resend-dev --secret-ref resend/dev/webhook
```

It creates or reuses the organization, application and provider account, creates a source with a random public id, and prints:

- the **ingress URL** to register at the provider (`<PUBLIC_BASE_URL>/hooks/resend/src_…`);
- the **environment variable** for the provider's signing secret (e.g. `SECRET_RESEND_DEV_WEBHOOK`).

Secrets are never printed or stored in the database.

- **Rotation:** list the new value first and the old one second, space-separated, until the provider has switched.
- **Emergency revocation:** point the source at a new secret ref, or disable it.

## Required secrets

| Variable                          | Purpose                                                                                                                                    |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `SECRET_PAYLOADS_ENCRYPTION_KEYS` | `k1:<base64 32 bytes>` (`echo "k1:$(openssl rand -base64 32)"`); new key first during rotation. The API refuses to start without it        |
| `SECRET_MANAGEMENT_API_TOKEN`     | Bearer token for the management listener                                                                                                   |
| `SECRET_<REF>`                    | One per source signing secret, as printed by `gw:bootstrap`                                                                                |
| `SECRET_GATEWAY_CORRELATION_KEY`  | base64 of 32 random bytes (`openssl rand -base64 32`): HMAC key for send-intent correlation tokens; the worker refuses to start without it |
| `SECRET_<SUBSCRIPTION REF>`       | Outbound signing secret per subscription (`whsec_…`)                                                                                       |

## Database migrations

```sh
bun run db:migrate                  # applies pending migrations under an advisory lock; safe to run concurrently
bun run --cwd packages/db generate  # after changing packages/db/src/schema.ts: writes a new SQL migration (commit it)
```

The API never migrates on startup. `GET /health/ready` reports `database: "down"` until every migration is applied.

## Listeners

| Listener                                            | Default          | Routes                                                                                |
| --------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------- |
| Public (providers, through a tunnel in development) | `127.0.0.1:3000` | `POST /hooks/:provider/:sourceId`, `GET /health/live`, `GET /health/ready`            |
| Management (private, never tunnelled)               | `127.0.0.1:3001` | `/rpc/*` (oRPC, `Authorization: Bearer <SECRET_MANAGEMENT_API_TOKEN>`), health routes |

```sh
curl -s localhost:3000/health/ready
curl -s -X POST -H "authorization: Bearer $SECRET_MANAGEMENT_API_TOKEN" -H 'content-type: application/json' -d '{}' localhost:3001/rpc/system/status
```

Public readiness needs PostgreSQL (with a current schema) and a writable payload directory. Redis being down is reported under `degraded` but does not make ingress unready: accepted work is durable in PostgreSQL.

## App API (WG-016)

Apps get a key once with `bun run gw:app-key --org <name> --env <env> --app <slug>`. Only its digest is stored.

| Endpoint (public listener, `Authorization: Bearer gwk_…`)                   | Purpose                                                                                                                                                  |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/send-intents` `{ provider: "resend", idempotencyKey, account? }`  | Returns `{ intentId, correlationToken, tag }`. Add the tag (`gw_ct`) to the email when sending through Resend directly                                   |
| `POST /v1/resend/emails` `{ idempotencyKey, account?, email }`              | The gateway sends via Resend and binds the email id to the app (trusted). Needs `--api-key-ref` on the provider account (`gw:bootstrap`) and that secret |
| `POST /v1/resend/emails/batch` `{ idempotencyKey, account?, emails[≤100] }` | One send, one intent and binding per email                                                                                                               |

The app, organization and environment come from the key, never from the body.

- **Caller tags:** tags starting with `gw_` are rejected.
- **Repeats:** a repeated request does not send again.
- **Uncertain outcomes (`502 send_uncertain`):** retry with the same `idempotencyKey` and the same email. Resend's `Idempotency-Key` makes this safe for 24h; after 23h the gateway answers `409 reconcile_required` instead of re-sending.

## Worker

`bun run --cwd apps/worker start` (or `bun run dev`) runs four loops against PostgreSQL and Redis:

| Loop     | What it does                                                                                                                                                                                               |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Relay    | Claims due work rows (`FOR UPDATE SKIP LOCKED`) and offers `{workId, dispatchVersion}` to Redis. Rows already published get a new dispatch version when re-offered, so lost Redis entries never block work |
| Routing  | Decrypts and re-normalizes the event, resolves ownership, writes grants, then deliveries plus one work row each, in one transaction. Unknown owners are retried for 15 minutes, then marked `unresolved`   |
| Delivery | Claims with a lease (committed before HTTP), signs (Standard Webhooks), sends, then records the outcome and schedules retries in PostgreSQL                                                                |
| Recovery | Expired leases become `uncertain` attempts, then retry or dead-letter. Logs a `stalled_work` alert when the oldest due work is older than 10 minutes                                                       |

SIGTERM stops taking work and lets in-flight requests commit, which is bounded by the HTTP timeout.

## Fixtures

```sh
FIXTURE_SIGNING_SECRET=whsec_… bun run --cwd apps/fixtures receiver          # verifies Standard Webhooks deliveries
RESEND_FIXTURE_SECRET=whsec_… bun run --cwd apps/fixtures send:resend <sourcePublicId> email.delivered
```

## Checks

```sh
docker --context orbstack compose -f infra/compose.yaml exec postgres psql -U gateway -d gateway -c "SELECT 1"
docker --context orbstack compose -f infra/compose.yaml exec redis redis-cli ping
bun run infra:status
```

Redis runs with AOF (`appendonly yes`) and `maxmemory-policy noeviction`, so queue keys are never silently evicted. Both ports bind to `127.0.0.1` only.

## Stop and start

```sh
bun run local:stop                  # routine shutdown; data stays in the named volumes
bun run local:up
```

**Never run `docker compose down -v` for routine shutdown.** It deletes the `pgdata` and `redisdata` volumes. Only do it to deliberately reset local data.

## Upstash (production Redis) checks

The queue contract suite runs against any Redis URL. Use an isolated Upstash database, never production, and pass the URL through the environment, never through a file in the repo:

```sh
REDIS_URL='rediss://default:<password>@<db>.upstash.io:6379' bun run --cwd packages/queue test:integration
```

Findings and cost measurements: [docs/spikes/wg-020-persisted-queue-findings.md](../spikes/wg-020-persisted-queue-findings.md).

See [provider onboarding](provider-onboarding.md) for the development-only tunnel listener and live acceptance checks.

## Operations dashboard (WG-041)

A read-only web view of the connected projects. With the API running (its management listener on `127.0.0.1:3001`):

```sh
bun run gw:dashboard        # http://127.0.0.1:3002 (reads SECRET_MANAGEMENT_API_TOKEN from .env)
```

**Pages:**

| Page       | What it shows                                                              |
| ---------- | -------------------------------------------------------------------------- |
| Overview   | Totals and the last 24 hours of activity                                   |
| Projects   | Each app with its subscriptions, destination health and ownership bindings |
| Sources    | One row per provider endpoint                                              |
| Events     | Filterable by routing state or provider                                    |
| Deliveries | With each attempt's timeline                                               |
| Audit      | The audit log                                                              |

Every page refreshes every 10 seconds.

**Look:**

- **Design:** it follows the "Webhook-Gateway" Jav Design file, which uses the Arc kit with the blue accent.
- **Themes:** light and dark. The dashboard follows the system setting until you use the sun or moon button in the top bar, and it remembers that choice in this browser.
- **Assets:** fonts (Inter, Geist and Geist Mono, Latin subset) and icons (lucide) are bundled, so the page makes no external requests.
- **Production badge:** the environment badge is amber in production.
- **Restarting:** the server bundles the page when it starts, so restart `gw:dashboard` to see UI changes. Hot reload (`DASHBOARD_DEV=1`) breaks TanStack Router.

**Security:**

- **Network:** the dashboard binds to loopback only. Reach it through SSH or a private network, never a public tunnel.
- **Token:** the server adds the management token itself, so the browser never sees it.
- **Allowed calls:** only the read-only `dashboard.*` and `system.status` procedures are forwarded. Cross-origin calls are refused.
- **Data:** responses carry metadata only (ids, states, counts, times and error codes), never payloads, delivery bodies or secrets.
- **Settings:** `DASHBOARD_PORT` (default 3002) and `MANAGEMENT_URL` (default `http://127.0.0.1:3001`).

### Connect a project from the dashboard

**+ Connect project** (`/connect`) is the `gw:subscribe` command as a form:

1. Pick the shared provider source.
2. Name the project. A new name creates it; an existing name adds a subscription.
3. Enter its HTTPS URL. The approved host is taken from it.
4. Tick the events, and add an ownership binding for ElevenLabs or GitHub if needed.
5. Confirm.

**Alongside the form:**

- the equivalent CLI command;
- whether the signing secret is already configured in the gateway;
- a button that generates a new secret in the browser. The secret is never sent to the gateway.

**What it shares with the CLI:**

- **Code:** it runs the same function as `gw:subscribe` (`packages/db/src/connect.ts`), with the same validation.
- **Audit:** the action is recorded as `dashboard:<your name>`.
- **Safety:** it is the only action the dashboard can perform. The dashboard server forwards it only as a same-origin POST carrying the dashboard header.
- **Secrets:** the form stores only a reference. Put the value in the gateway's secret store, restart the worker, and give the same value to the project. Deliveries wait until the secret exists.
