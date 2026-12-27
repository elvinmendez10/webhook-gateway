# Deploy on Vercel (Supabase + Upstash)

Production runs on the Vercel team **AI Robotix** (project `webhook-gateway`, region `iad1`):

| Piece                 | Where                                      | Notes                                                                |
| --------------------- | ------------------------------------------ | -------------------------------------------------------------------- |
| API (public listener) | Vercel Function, Bun runtime (`server.ts`) | Serves `/hooks/*`, `/v1/*` and health. Management is never deployed. |
| Worker                | Vercel Daemon `worker` (`vercel.json`)     | 1 instance, 1 GiB, always on. Uses the `gateway_worker` role.        |
| PostgreSQL            | Supabase Free, session pooler, `us-east-1` | `sslmode=verify-full` with `infra/vercel/supabase-ca.crt`.           |
| Redis                 | Upstash (`rediss://`)                      | Upstash Free intervals (`QUEUE_POLL_MS=120000` …).                   |

Production URL: `https://webhook-gateway-rho.vercel.app`.

## How it differs from a single host

- **No shared disk.** The function and the daemon run on different machines, so `PAYLOAD_STORE=postgres` keeps large encrypted payloads (ElevenLabs audio, protected delivery bodies) in `payload_blobs`. Same envelope and opaque refs as the file store; the worker sweeps unreferenced rows after 24 hours.
- **Private database CA.** Supabase signs its pooler certificate with its own CA. `DATABASE_CA_CERT` adds that CA to the API and worker pools only; verification stays `verify-full`. Local scripts use `NODE_EXTRA_CA_CERTS=infra/vercel/supabase-ca.crt`. The file was checked against the chain the pooler serves (same SHA-256 fingerprint `80:70:25:AD:…:CA:FA`).
- **Two roles, one set of variables.** Vercel gives the function and the daemon the same variables. `DATABASE_URL` is the API role; the daemon's `command` exports `WORKER_DATABASE_URL` as `DATABASE_URL` and a larger pool.
- **Supabase Data API.** Supabase exposes `public` tables to its `anon` and `authenticated` roles by default. Provisioning revokes all of their privileges, now and for future tables, and fails if any remain. Also turn off the Data API in Supabase (Project Settings → Data API) since the gateway never uses it.
- **Body size.** Vercel Functions accept 4.5 MB request bodies. Resend and ElevenLabs transcripts fit; ElevenLabs call audio may not. Pro teams can raise it to 20 MiB (Performance memory plus `VERCEL_SUPPORT_LARGE_REQUEST_BODY=1`).

## First deployment

Run from the repository root. Secrets live only in git-ignored files under `.local/` (mode 0600) and in Vercel as sensitive variables.

1. **Supabase:** create a Free project in East US. Save the session pooler URI with the password, port 5432 and `sslmode=verify-full`, to `.local/supabase-owner-url`.
2. **Provision** roles, migrations, grants and Data API lockdown. This also generates the gateway secrets into `.local/vercel-production.env`:

   ```sh
   NODE_EXTRA_CA_CERTS=infra/vercel/supabase-ca.crt SUPABASE_OWNER_URL_FILE=.local/supabase-owner-url \
     bun packages/db/scripts/vercel-provision.ts
   ```

3. **Redis:** add `REDIS_URL=rediss://default:…@….upstash.io:6379` to `.local/vercel-production.env`. Use the Redis URL, not the REST URL, and copy it with the copy button so the password is not masked.
4. **Deploy from a clean export.** Never deploy the working tree: it holds `.env` and `.local/`. `.vercelignore` excludes them too, as a second guard.

   ```sh
   rm -rf /tmp/wg-vercel-src && mkdir /tmp/wg-vercel-src && git archive HEAD | tar -x -C /tmp/wg-vercel-src
   cd /tmp/wg-vercel-src
   vercel link --yes --project webhook-gateway --scope ai-robotix
   bun infra/vercel/push-env.ts --scope ai-robotix --project webhook-gateway \
     --public-base-url https://webhook-gateway-rho.vercel.app --state "$OLDPWD/.local/vercel-production.env"
   vercel deploy --prod --yes --scope ai-robotix
   ```

   Variables only take effect on the next deployment, so redeploy after changing any of them.

5. **Check:**
   - `curl https://webhook-gateway-rho.vercel.app/health/ready` reports `database`, `payloadStore` and `redis` up.
   - `vercel daemons ls --scope ai-robotix` shows `worker` ready.
   - `vercel logs --scope ai-robotix --since 10m` shows `worker started`.

## Sources, projects and keys

Run the gateway CLIs locally against production as the owner. The wrapper sets `NODE_ENV=production`, the CA and `DATABASE_URL` from `.local/supabase-owner-url`:

```sh
infra/vercel/prod-ops.sh bun --no-env-file packages/db/scripts/bootstrap.ts --org "AI Robotix" --env production \
  --app <slug> --provider resend --account resend-prod --secret-ref resend/prod/webhook
infra/vercel/prod-ops.sh bun --no-env-file packages/db/scripts/subscribe.ts --org "AI Robotix" --env production --app <slug> ...
infra/vercel/prod-ops.sh bun --no-env-file packages/db/scripts/app-key.ts --org "AI Robotix" --env production --app <slug>
```

Put each new `SECRET_*` value (provider signing secret, subscription secret) in `.local/vercel-production.env`. Then run `push-env.ts` and redeploy.

## Launch evidence (2026-12-27)

- **Deployment:** readiness 200 with `database`, `payloadStore` and `redis` up. The daemon `worker` was ready (1/1) and logged `worker started`; the previous deployment's worker shut down on SIGTERM.
- **Isolation:**
  - Unknown sources return 404 and `/v1/*` without a key returns 401.
  - `/rpc/*` (management) returns 404, so it is not deployed.
  - Without the Supabase CA the connection is refused (`SELF_SIGNED_CERT_IN_CHAIN`).
  - `gateway_api` cannot read `audit_log` or create tables.
  - `anon` and `authenticated` have no grants on gateway tables.
- **End to end, production source `src_xGgAjuXV83Bja5XGQbVzdSLC`:**
  - A send intent was created through `/v1/send-intents` (201).
  - A Svix-signed `email.delivered` event carrying its `gw_ct` tag was accepted (200); the duplicate returned `duplicate` and the unsigned copy 401.
  - The event was `routed` to `simple-money`. The worker delivered it to the Convex receiver on the first attempt in 2.1 s, and the row was stored.
- **Not yet done:** the production source uses a synthetic signing secret until a real Resend endpoint points at it (see [provider cutover](provider-cutover.md)). Then replace `SECRET_RESEND_PROD_WEBHOOK` with Resend's secret and redeploy.

## Hosted dashboard

`https://webhook-gateway-dashboard.vercel.app` (Vercel project `webhook-gateway-dashboard`):

- **Who can open it:** Vercel Authentication protects every URL of the project (`ssoProtection.deploymentType = all`). Only AI Robotix team members, and people they grant access, get past the Vercel login. Anonymous requests are redirected to the login, and API calls get 401.
- **How it works:** the React app is served as static files. `server.js` runs the management API inside the same function (`apps/api/src/management-service.ts`), so management is still never reachable from the network. It keeps the same allow-list proxy as the local dashboard: read-only procedures plus the audited, same-origin "Connect project".
- **Database role:** `gateway_dashboard` (`infra/dashboard-grants.sql`). It can read operational metadata and connect projects. It cannot read event payloads, delivery bodies, payload blobs, app credentials or send intents, and it cannot delete or rewrite state (covered by `packages/db/test/integration/dashboard-role.test.ts`).
- **Secrets:** it holds no gateway secrets, so the connect form always reports a subscription secret as not configured. After connecting a project, add its `SECRET_SUBSCRIPTIONS_…` value to `.local/vercel-production.env`, run `push-env.ts` for the gateway and redeploy the gateway.
- **Deploy:**

  ```sh
  infra/vercel/build-dashboard.sh /tmp/wg-dash
  cd /tmp/wg-dash && vercel link --yes --project webhook-gateway-dashboard --scope ai-robotix
  bun "$OLDPWD/infra/vercel/push-env.ts" --scope ai-robotix --project webhook-gateway-dashboard --app dashboard \
    --public-base-url https://webhook-gateway-rho.vercel.app --state "$OLDPWD/.local/vercel-production.env"
  vercel deploy --prod --yes --scope ai-robotix
  ```

  Provisioning (`vercel-provision.ts`) creates the role and its credentials. Before the first deployment of a new dashboard project, turn on protection with `vercel api /v9/projects/<name> -X PATCH --input <(echo '{"ssoProtection":{"deploymentType":"all"}}')`.

## Operate

- **Logs:** `vercel logs --scope ai-robotix --since 1h`. Function lines carry `"listener":"public"`; daemon lines come from the worker.
- **Replay a dead letter:** the dashboard's Replay button copies the command. Replays need the delivery body, which the dashboard role cannot read, so they stay an audited operator command:
  `infra/vercel/prod-ops.sh bun --no-env-file packages/db/scripts/replay.ts --delivery <id> --reason "endpoint fixed" --actor <you>`. Locally, run `bun run gw:replay`.
- **Restart the worker:** redeploy, or scale it with `vercel daemons` (beta).
- **Rollback:** `vercel rollback --scope ai-robotix`. The daemon follows the production deployment. Migrations are forward-only, so roll back code only while the schema is compatible.
- **Local dashboard:** `infra/vercel/prod-dashboard.sh` opens http://127.0.0.1:3202 with production data as the database owner, for operators who need more than the hosted dashboard allows.
