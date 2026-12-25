#!/usr/bin/env bash
# One-time (idempotent) preparation of a single Ubuntu 24.04 host. Run as root:
#   sudo bash infra/deploy/server-setup.sh <public-host-name>
# Installs Docker, opens 80/443 in the host firewall, creates a private CA with TLS certificates for
# PostgreSQL and Redis, and generates every credential into /etc/gateway (root only, mode 0600).
# Existing files are kept, so re-running never rotates a credential. Nothing secret is printed.
set -euo pipefail

DOMAIN="${1:?usage: server-setup.sh <public-host-name>}"
ETC=/etc/gateway
[ "$(id -u)" -eq 0 ] || { echo "run as root (sudo)" >&2; exit 1; }

echo "==> packages"
if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1; then
	apt-get update -qq
	DEBIAN_FRONTEND=noninteractive apt-get install -y -qq docker.io docker-compose-v2 openssl curl >/dev/null
fi
systemctl enable --now docker >/dev/null

echo "==> firewall (80, 443)"
# Oracle's Ubuntu images end the INPUT chain with a REJECT rule, so the accept rules go first.
if command -v iptables >/dev/null; then
	for port in 80 443; do
		iptables -C INPUT -p tcp --dport "$port" -m conntrack --ctstate NEW -j ACCEPT 2>/dev/null ||
			iptables -I INPUT 1 -p tcp --dport "$port" -m conntrack --ctstate NEW -j ACCEPT
	done
	command -v netfilter-persistent >/dev/null && netfilter-persistent save >/dev/null 2>&1 || true
fi

umask 077
mkdir -p "$ETC"/tls/ca "$ETC"/tls/postgres "$ETC"/tls/redis "$ETC"/postgres "$ETC"/redis
echo "$DOMAIN" >"$ETC/domain"

echo "==> private CA and service certificates"
if [ ! -f "$ETC/tls/ca/ca.key" ]; then
	openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 \
		-subj "/CN=webhook-gateway internal CA" -keyout "$ETC/tls/ca/ca.key" -out "$ETC/tls/ca.crt" 2>/dev/null
fi
issue() { # name, owner uid
	local dir="$ETC/tls/$1"
	if [ ! -f "$dir/$1.crt" ]; then
		openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$1" \
			-keyout "$dir/$1.key" -out "$dir/$1.csr" 2>/dev/null
		printf 'subjectAltName=DNS:%s\nextendedKeyUsage=serverAuth\n' "$1" >"$dir/ext.cnf"
		openssl x509 -req -in "$dir/$1.csr" -CA "$ETC/tls/ca.crt" -CAkey "$ETC/tls/ca/ca.key" \
			-CAcreateserial -days 825 -extfile "$dir/ext.cnf" -out "$dir/$1.crt" 2>/dev/null
		rm -f "$dir/$1.csr" "$dir/ext.cnf"
	fi
	cp "$ETC/tls/ca.crt" "$dir/ca.crt"
	chown "$2" "$dir/$1.key" && chmod 600 "$dir/$1.key"
	chmod 755 "$dir" && chmod 644 "$dir/$1.crt" "$dir/ca.crt"
}
issue postgres 70  # postgres user in the alpine image
issue redis 999    # redis user in the alpine image
chmod 755 "$ETC" "$ETC/tls" && chmod 644 "$ETC/tls/ca.crt" && chmod 700 "$ETC/tls/ca"

hex() { openssl rand -hex "$1"; }
keep() { [ -s "$1" ] && grep -q "^$2=" "$1" && sed -n "s/^$2=//p" "$1" | head -1; }

echo "==> credentials"
PG_OWNER_PW=$(keep "$ETC/postgres.env" POSTGRES_PASSWORD || hex 24)
API_PW=$(keep "$ETC/.roles" GATEWAY_API_PASSWORD || hex 24)
WORKER_PW=$(keep "$ETC/.roles" GATEWAY_WORKER_PASSWORD || hex 24)
REDIS_PW=$(keep "$ETC/.roles" REDIS_PASSWORD || hex 32)
MGMT_TOKEN=$(keep "$ETC/api.env" SECRET_MANAGEMENT_API_TOKEN || hex 32)
CORRELATION=$(keep "$ETC/api.env" SECRET_GATEWAY_CORRELATION_KEY || openssl rand -base64 32)
PAYLOAD_KEYS=$(keep "$ETC/api.env" SECRET_PAYLOADS_ENCRYPTION_KEYS || echo "k1:$(openssl rand -base64 32)")

printf 'GATEWAY_API_PASSWORD=%s\nGATEWAY_WORKER_PASSWORD=%s\nREDIS_PASSWORD=%s\n' "$API_PW" "$WORKER_PW" "$REDIS_PW" >"$ETC/.roles"
printf 'POSTGRES_USER=gateway_owner\nPOSTGRES_DB=gateway\nPOSTGRES_PASSWORD=%s\n' "$PG_OWNER_PW" >"$ETC/postgres.env"

cat >"$ETC/postgres/pg_hba.conf" <<'EOF'
# Inside the container only (initdb, health checks).
local   all  all                trust
host    all  all  127.0.0.1/32  scram-sha-256
# Everything over the network must use TLS.
hostssl all  all  all           scram-sha-256
EOF
chmod 755 "$ETC/postgres" && chmod 644 "$ETC/postgres/pg_hba.conf"

cat >"$ETC/redis/redis.conf" <<EOF
port 0
tls-port 6379
tls-cert-file /tls/redis.crt
tls-key-file /tls/redis.key
tls-ca-cert-file /tls/ca.crt
tls-auth-clients no
requirepass $REDIS_PW
appendonly yes
maxmemory-policy noeviction
dir /data
EOF
chown 999 "$ETC/redis/redis.conf" && chmod 600 "$ETC/redis/redis.conf" && chmod 755 "$ETC/redis"

COMMON="NODE_ENV=production
QUEUE_PREFIX=gateway-prod
PUBLIC_BASE_URL=https://$DOMAIN"
DB="@postgres:5432/gateway?sslmode=verify-full"
REDIS_URL="rediss://:$REDIS_PW@redis:6379"
SHARED="SECRET_GATEWAY_CORRELATION_KEY=$CORRELATION
SECRET_PAYLOADS_ENCRYPTION_KEYS=$PAYLOAD_KEYS"

# Provider and subscription secrets (SECRET_<REF>=...) are appended to api.env / worker.env later and kept here.
extra() { [ -s "$1" ] && grep -E '^SECRET_' "$1" | grep -vE '^SECRET_(MANAGEMENT_API_TOKEN|GATEWAY_CORRELATION_KEY|PAYLOADS_ENCRYPTION_KEYS)=' || true; }
API_EXTRA=$(extra "$ETC/api.env")
WORKER_EXTRA=$(extra "$ETC/worker.env")

printf '%s\nDATABASE_URL=postgres://gateway_owner:%s%s\n' "$COMMON" "$PG_OWNER_PW" "$DB" >"$ETC/migrate.env"
printf '%s\nDATABASE_URL=postgres://gateway_api:%s%s\nREDIS_URL=%s\nSECRET_MANAGEMENT_API_TOKEN=%s\n%s\n%s\n' \
	"$COMMON" "$API_PW" "$DB" "$REDIS_URL" "$MGMT_TOKEN" "$SHARED" "$API_EXTRA" >"$ETC/api.env"
printf '%s\nDATABASE_URL=postgres://gateway_worker:%s%s\nREDIS_URL=%s\n%s\n%s\n' \
	"$COMMON" "$WORKER_PW" "$DB" "$REDIS_URL" "$SHARED" "$WORKER_EXTRA" >"$ETC/worker.env"
chmod 600 "$ETC"/*.env "$ETC/.roles"

echo "==> done. Domain: $DOMAIN. Credentials are in $ETC (root only)."
