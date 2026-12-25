#!/usr/bin/env bash
# Deploy the committed HEAD from a workstation to the production host over SSH.
#   infra/deploy/deploy.sh <public-ip> [ssh-user] [ssh-key]
# Ships `git archive HEAD` (never the working tree, .env or .local), runs server-setup.sh (idempotent),
# then deploy-on-server.sh, and finally checks HTTPS from outside.
set -euo pipefail
HOST="${1:?usage: deploy.sh <public-ip> [ssh-user] [ssh-key]}"
USER_NAME="${2:-ubuntu}"
KEY="${3:-$HOME/.ssh/webhook_gateway_oracle}"
DOMAIN="${GATEWAY_DOMAIN:-${HOST//./-}.sslip.io}"
VERSION="$(git rev-parse --short=12 HEAD)"
SSH=(ssh -i "$KEY" -o StrictHostKeyChecking=accept-new -o ServerAliveInterval=30 "$USER_NAME@$HOST")

[ -z "$(git status --porcelain --untracked-files=no)" ] || echo "warning: uncommitted changes are NOT deployed (only HEAD $VERSION)" >&2

echo "==> ship $VERSION to $HOST"
git archive --format=tar HEAD | "${SSH[@]}" "rm -rf ~/gateway.next && mkdir ~/gateway.next && tar -x -C ~/gateway.next && rm -rf ~/gateway.prev && { [ ! -d ~/gateway ] || mv ~/gateway ~/gateway.prev; } && mv ~/gateway.next ~/gateway"

echo "==> server setup ($DOMAIN)"
"${SSH[@]}" "sudo bash ~/gateway/infra/deploy/server-setup.sh '$DOMAIN'"

echo "==> deploy"
"${SSH[@]}" "sudo bash ~/gateway/infra/deploy/deploy-on-server.sh '$VERSION'"

echo "==> external check"
for _ in $(seq 1 30); do
	code=$(curl -s -o /dev/null -w '%{http_code}' "https://$DOMAIN/hooks/resend/src_external_check" -X POST -d '{}' || true)
	[ "$code" != "000" ] && break
	sleep 5
done
echo "POST https://$DOMAIN/hooks/resend/<unknown source> → $code (expect 4xx from the gateway, never 000)"
echo "GET  https://$DOMAIN/health/ready → $(curl -s -o /dev/null -w '%{http_code}' "https://$DOMAIN/health/ready") (expect 404: health stays private)"
