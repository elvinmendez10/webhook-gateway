#!/usr/bin/env bash
# Build and (re)start the production stack from the checkout this script lives in. Run as root after server-setup.sh:
#   sudo bash infra/deploy/deploy-on-server.sh <version>
# Order: data services → runtime roles → migrations → grants → API and worker → Caddy → readiness.
set -euo pipefail
VERSION="${1:?usage: deploy-on-server.sh <version>}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ETC=/etc/gateway
GC="$ROOT/infra/deploy/gw-compose.sh"
[ "$(id -u)" -eq 0 ] || { echo "run as root (sudo)" >&2; exit 1; }
[ -f "$ETC/api.env" ] || { echo "run server-setup.sh first" >&2; exit 1; }

IMAGE="webhook-gateway:$VERSION"
echo "==> build $IMAGE"
docker build -q -t "$IMAGE" "$ROOT" >/dev/null
export GATEWAY_IMAGE="$IMAGE"

echo "==> postgres and redis"
"$GC" up -d --wait --wait-timeout 120 postgres redis

echo "==> runtime roles"
# shellcheck disable=SC1091
. "$ETC/.roles"
# Passwords travel on stdin (never argv) and are hex, so they need no escaping.
"$GC" exec -T postgres psql -q -U gateway_owner -d gateway -v ON_ERROR_STOP=1 >/dev/null <<SQL
DO \$\$BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'gateway_api') THEN CREATE ROLE gateway_api; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'gateway_worker') THEN CREATE ROLE gateway_worker; END IF;
END\$\$;
ALTER ROLE gateway_api WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION PASSWORD '$GATEWAY_API_PASSWORD';
ALTER ROLE gateway_worker WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION PASSWORD '$GATEWAY_WORKER_PASSWORD';
SQL

echo "==> migrations"
"$GC" run --rm migrate

echo "==> runtime grants"
"$GC" exec -T postgres psql -q -U gateway_owner -d gateway -v ON_ERROR_STOP=1 >/dev/null <"$ROOT/infra/runtime-grants.sql"

echo "==> api, worker and caddy"
"$GC" up -d --wait --wait-timeout 180 api worker caddy
echo "$IMAGE" >"$ETC/image"

echo "==> readiness"
curl -fsS http://127.0.0.1:3000/health/ready && echo
"$GC" ps --format 'table {{.Service}}\t{{.Status}}'
docker image prune -f --filter "until=168h" >/dev/null || true
echo "==> deployed $IMAGE at https://$(cat "$ETC/domain")"
