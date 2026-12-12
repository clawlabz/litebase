#!/usr/bin/env bash
# Tests LiteBase with the real services. The other tests simulate Docker, so run
# this after changing anything about containers or a service's version.
#
#   docker build -t litebase-studio:dev .
#   SUPABASE_JS=/path/to/node_modules/@supabase/supabase-js tests/real/run.sh
#
# Use a disposable Docker server, never one that runs anything you need. Set
# DOCKER_HOST for it; its 127.0.0.1 ports must be reachable from here.
# Everything is named lbreal-* or litebase-*-lbreal-*, and removed at the end.
# KEEP=1 leaves it running. OLD_STUDIO is an image from before adoption existed.
set -euo pipefail
cd "$(dirname "$0")/../.."
: "${SUPABASE_JS:?Set SUPABASE_JS to the folder of @supabase/supabase-js}"
export STUDIO_IMAGE=${STUDIO_IMAGE:-litebase-studio:dev} OLD_STUDIO=${OLD_STUDIO:-}
# Compose runs in a container, so this computer does not need it.
export COMPOSE="${TMPDIR:-/tmp}/lbreal-compose.sh"
cat >"$COMPOSE" <<'S'
exec docker run --rm -i -v /var/run/docker.sock:/var/run/docker.sock -e ADMIN_PW -e AUTH_PW -e REST_PW -e STOR_PW -e JWT_SECRET -e ANON -e SERVICE \
  docker:29-cli docker compose -f - "$@" <tests/real/adopted-compose.yml
S

remove() {
  local names
  names=$(docker ps -aq --filter name='^/lbreal-' --filter name='^/litebase-[a-z]+-lbreal-')
  [ -z "$names" ] || xargs docker rm -fv <<<"$names" >/dev/null
  names=$(docker volume ls -q | grep -E '^(lbreal-|litebase-storage-lbreal-)' || true)
  [ -z "$names" ] || xargs docker volume rm <<<"$names" >/dev/null
  names=$(docker network ls --format '{{.Name}}' | grep -E '^(lbreal(-|$)|litebase-admin-lbreal-)' || true)
  [ -z "$names" ] || xargs docker network rm <<<"$names" >/dev/null
}
others=$(docker ps --format '{{.Names}}' | grep -vE '^(lbreal-|litebase-[a-z]+-lbreal-)' || true)
[ -z "$others" ] || { echo "This server runs other containers, so it may not be disposable:" >&2; echo "$others" >&2; exit 1; }
remove
[ "${KEEP:-0}" = 1 ] || trap remove EXIT

random() { od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'; }
export PG_PW STUDIO_TOKEN ADMIN_PW AUTH_PW REST_PW STOR_PW JWT_SECRET ANON SERVICE
PG_PW=$(random 16) STUDIO_TOKEN=$(random 24) ADMIN_PW=$(random 16) AUTH_PW=$(random 16) REST_PW=$(random 16) STOR_PW=$(random 16) JWT_SECRET=$(random 32)
key() { node -e 'const j=require("jsonwebtoken");console.log(j.sign({role:process.argv[1],iss:"shop"},process.env.JWT_SECRET,{expiresIn:"1d"}))' "$1"; }
ANON=$(key anon) SERVICE=$(key service_role)

docker network create lbreal >/dev/null
docker network create lbreal-proxy >/dev/null
docker run -d --name lbreal-mail --network lbreal -p 127.0.0.1:18025:8025 axllent/mailpit:latest >/dev/null
docker run -d --name lbreal-pg --network lbreal -e POSTGRES_USER=litebase -e POSTGRES_PASSWORD="$PG_PW" -e POSTGRES_DB=litebase_meta postgres:17-bookworm >/dev/null
ready() { for _ in $(seq 1 60); do docker exec "$1" pg_isready -q -h 127.0.0.1 && return; sleep 1; done; echo "$1 did not start" >&2; return 1; }
ready lbreal-pg
export STUDIO_GROUP
STUDIO_GROUP=$(docker run --rm -v /var/run/docker.sock:/s postgres:17-bookworm stat -c %g /s)
cat >"${TMPDIR:-/tmp}/lbreal-studio.sh" <<'S'
docker run -d --name "$1" --network lbreal --group-add "$STUDIO_GROUP" -v /var/run/docker.sock:/var/run/docker.sock:ro \
  -p "127.0.0.1:$3:3000" -e PG_HOST=lbreal-pg -e PG_USER=litebase -e PG_PASSWORD="$PG_PW" -e POSTGRES_DB=litebase_meta -e PG_SSL=disable \
  -e STUDIO_PASSWORD="$STUDIO_TOKEN" -e LITEBASE_API_TOKEN="$STUDIO_TOKEN" -e JWT_SECRET="$STUDIO_TOKEN" -e LITEBASE_NETWORK=lbreal \
  -e LITEBASE_GOTRUE_PORT_BASE=29900 -e LITEBASE_POSTGREST_PORT_BASE=23100 -e LITEBASE_GATEWAY_PORT_BASE=28800 -e LITEBASE_SERVICE_MEMORY_MB=256 \
  -e LITEBASE_PROXY_NETWORK=lbreal-proxy -e LITEBASE_PROXY_HTTP_ENTRYPOINT=web -e LITEBASE_PROXY_HTTPS_ENTRYPOINT=websecure \
  -e SMTP_HOST=lbreal-mail -e SMTP_PORT=1025 -e SMTP_FROM=test@example.com -e LITEBASE_TEMPLATE_BASE_URL="http://$1:3000" "$2" >/dev/null
S
apply() { for file in "$@"; do docker exec -i lbreal-pg psql -XAtq -v ON_ERROR_STOP=1 -U litebase -d litebase_meta <"../scripts/$file" 2>&1 | { grep -v "^NOTICE" || true; }; done; }
apply init-db.sql migrations/001_project_isolation.sql close-meta.sql
# Older installations had no logs table, so the migration has to create it.
docker exec lbreal-pg psql -XAtq -v ON_ERROR_STOP=1 -U litebase -d litebase_meta -c 'DROP TABLE litebase.logs; DROP FUNCTION litebase.cleanup_logs'
if [ -n "$OLD_STUDIO" ]; then
  # A project made before the upgrade, to check that it still works after it.
  bash "${TMPDIR:-/tmp}/lbreal-studio.sh" lbreal-old "$OLD_STUDIO" 23001
  for _ in $(seq 1 60); do curl -sf --noproxy '*' -o /dev/null http://127.0.0.1:23001/login && break; sleep 1; done
  curl -sf --noproxy '*' -o /dev/null -H "authorization: Bearer $STUDIO_TOKEN" -H 'content-type: application/json' \
    -d '{"name":"lbreal-older","displayName":"Older"}' http://127.0.0.1:23001/api/studio/projects || { echo "The old Studio could not create a project" >&2; exit 1; }
  docker rm -f lbreal-old >/dev/null
fi
# Twice: applying a migration again must be harmless.
apply migrations/002_services_and_adoption.sql migrations/002_services_and_adoption.sql
apply migrations/003_logs.sql migrations/003_logs.sql close-meta.sql
bash "${TMPDIR:-/tmp}/lbreal-studio.sh" lbreal-studio "$STUDIO_IMAGE" 23000
export START_STUDIO="${TMPDIR:-/tmp}/lbreal-studio.sh"

bash "$COMPOSE" --progress quiet up -d --wait db
docker exec -i lbreal-shop-db psql -XAtq -v ON_ERROR_STOP=1 -v rest="$REST_PW" -v auth="$AUTH_PW" -v storage="$STOR_PW" -U shopadmin -d shop <tests/real/adopted-init.sql
bash "$COMPOSE" --progress quiet up -d

# Stands in for the server's own system: the backup scripts run on the host.
docker run -d --name lbreal-host --network host -v /var/run/docker.sock:/var/run/docker.sock docker:29-cli sleep 1d >/dev/null
docker exec -e http_proxy="${BUILD_PROXY:-}" -e https_proxy="${BUILD_PROXY:-}" lbreal-host apk add -q bash age coreutils util-linux tar findutils diffutils grep sed gawk openssh
docker cp -q ../scripts/offsite lbreal-host:/offsite
docker cp -q tests/real/backups.sh lbreal-host:/backups.sh

node tests/real/checks.mjs
