#!/usr/bin/env bash
# Runs all tests against a new, temporary PostgreSQL server, then removes it.
# Set PGBIN if the PostgreSQL programs are not on PATH.
set -euo pipefail
umask 077
export LC_ALL=C
cd "$(dirname "$0")/.."
bin=${PGBIN:+$PGBIN/}
port=${TEST_PG_PORT:-55440}

work=$(mktemp -d /tmp/lbtest.XXXXXX)
cleanup() {
  "${bin}pg_ctl" -D "$work/data" -m immediate stop >/dev/null 2>&1 || true
  # Only ever the directory mktemp made above.
  case "$work" in /tmp/lbtest.??????) rm -rf -- "$work" ;; esac
}
trap cleanup EXIT

password=$(node -e 'console.log(require("node:crypto").randomBytes(16).toString("hex"))')
printf '%s' "$password" >"$work/password"
"${bin}initdb" -D "$work/data" -U lbadmin --auth=scram-sha-256 --pwfile="$work/password" -E UTF8 --locale=C >/dev/null
"${bin}pg_ctl" -D "$work/data" -w -l "$work/log" \
  -o "-p $port -c listen_addresses=127.0.0.1 -c unix_socket_directories=$work -c log_statement=all" start >/dev/null

status=0
TEST_PG_PORT=$port TEST_PG_USER=lbadmin TEST_PG_PASSWORD=$password TEST_PG_LOG="$work/log" \
  npx vitest run "$@" || status=$?
exit "$status"
