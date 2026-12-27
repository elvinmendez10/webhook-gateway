#!/usr/bin/env bash
# Runs a gateway CLI against the production database as the owner (local operator use only).
set -euo pipefail
cd "$(dirname "$0")/../.."
export NODE_ENV=production QUEUE_PREFIX=gateway-prod PUBLIC_BASE_URL=https://webhook-gateway-rho.vercel.app
export NODE_EXTRA_CA_CERTS="$PWD/infra/vercel/supabase-ca.crt"
export DATABASE_URL="$(cat .local/supabase-owner-url)"
export SECRET_STORE=env
exec env -u REDIS_URL "$@"
