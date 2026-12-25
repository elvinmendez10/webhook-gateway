#!/usr/bin/env bash
# docker compose for the production stack, with the env paths, image and domain filled in. Run as root:
#   sudo infra/deploy/gw-compose.sh ps
#   sudo infra/deploy/gw-compose.sh logs -f worker
#   sudo infra/deploy/gw-compose.sh run --rm migrate packages/db/scripts/bootstrap.ts ...   (database-owner tasks)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ETC=/etc/gateway
export GATEWAY_IMAGE="${GATEWAY_IMAGE:-$(cat "$ETC/image" 2>/dev/null || echo unset)}"
export GATEWAY_DOMAIN="${GATEWAY_DOMAIN:-$(cat "$ETC/domain")}"
export GATEWAY_MIGRATE_ENV="$ETC/migrate.env" GATEWAY_API_ENV="$ETC/api.env" GATEWAY_WORKER_ENV="$ETC/worker.env"
exec docker compose -p gateway-prod -f "$ROOT/infra/compose.runtime.yaml" -f "$ROOT/infra/compose.prod.yaml" "$@"
