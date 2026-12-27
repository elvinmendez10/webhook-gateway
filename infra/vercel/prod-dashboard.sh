#!/usr/bin/env bash
# Opens the dashboard on this machine with PRODUCTION data (Supabase), without exposing anything publicly.
# Starts a local management API (loopback only) as the database owner plus the dashboard, then waits.
#   infra/vercel/prod-dashboard.sh        → http://127.0.0.1:3202   (Ctrl+C stops both)
# Needs .local/supabase-owner-url and .local/vercel-production.env (see docs/runbooks/deploy-vercel.md).
set -euo pipefail
cd "$(dirname "$0")/../.."

state=.local/vercel-production.env
[[ -f .local/supabase-owner-url && -f "$state" ]] || { echo "missing .local/supabase-owner-url or $state" >&2; exit 1; }

# Only the gateway secrets from the state file; never the development .env.
while IFS= read -r line; do
	[[ "$line" == SECRET_* ]] && export "${line?}"
done < "$state"
export NODE_ENV=production QUEUE_PREFIX=gateway-prod PUBLIC_BASE_URL=https://webhook-gateway-rho.vercel.app
export PAYLOAD_STORE=postgres SECRET_STORE=env DATABASE_POOL_MAX=3
export PUBLIC_HOST=127.0.0.1 PUBLIC_PORT=3200 MANAGEMENT_HOST=127.0.0.1 MANAGEMENT_PORT=3201
export NODE_EXTRA_CA_CERTS="$PWD/infra/vercel/supabase-ca.crt"
DATABASE_URL="$(cat .local/supabase-owner-url)"
export DATABASE_URL
unset REDIS_URL

bun --no-env-file apps/api/src/main.ts &
api=$!
trap 'kill $api $dash 2>/dev/null || true' EXIT INT TERM
for _ in $(seq 1 30); do
	curl -fsS -o /dev/null http://127.0.0.1:3201/health/live 2>/dev/null && break
	sleep 1
done

MANAGEMENT_URL=http://127.0.0.1:3201 DASHBOARD_PORT=3202 bun --no-env-file apps/dashboard/src/server.ts &
dash=$!
echo "Production dashboard: http://127.0.0.1:3202 (Ctrl+C to stop)"
wait
