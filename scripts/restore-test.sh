#!/usr/bin/env bash
# Proves a backup can be restored, without touching any running database.
# Decrypts it into a temporary PostgreSQL server that only this user can reach
# and that has no network port, then removes that server.
#
#   AGE_IDENTITY=/path/to/key.txt scripts/restore-test.sh /backups/20261129T101500Z
#
# Needs the same or a newer PostgreSQL version than the backup. Set PGBIN if its
# programs are not on PATH. Run it somewhere private: the data is decrypted there.
set -euo pipefail
umask 077
export LC_ALL=C # PostgreSQL refuses to start on macOS without a valid locale.

backup=${1:?usage: AGE_IDENTITY=key.txt restore-test.sh <backup directory>}
: "${AGE_IDENTITY:?Set AGE_IDENTITY to the age private key file}"
bin=${PGBIN:+$PGBIN/}
backup=$(cd "$backup" && pwd)
[[ -f "$backup/manifest" && -f "$backup/SHA256SUMS" ]] || { echo "Not a complete backup: $backup" >&2; exit 1; }

if command -v sha256sum >/dev/null; then check=(sha256sum -c --quiet); else check=(shasum -a 256 -c --quiet); fi
(cd "$backup" && "${check[@]}" SHA256SUMS)
echo "Checksums match."

superuser=$(sed -n 's/^superuser=//p' "$backup/manifest")
meta=$(sed -n 's/^meta=//p' "$backup/manifest")
[[ "$superuser" =~ ^[A-Za-z0-9_-]+$ && "$meta" =~ ^[A-Za-z0-9_-]+$ ]] || { echo "The manifest is not valid." >&2; exit 1; }

# /tmp on purpose: socket paths have a short limit, and macOS's TMPDIR exceeds it.
work=$(mktemp -d /tmp/lbrestore.XXXXXX)
cleanup() {
  "${bin}pg_ctl" -D "$work/data" -m immediate stop >/dev/null 2>&1 || true
  # Only ever the directory mktemp made above.
  case "$work" in */lbrestore.??????) rm -rf -- "$work" ;; esac
}
trap cleanup EXIT

"${bin}initdb" -D "$work/data" -U "$superuser" --auth=trust -E UTF8 --locale=C >/dev/null
"${bin}pg_ctl" -D "$work/data" -w -l "$work/log" \
  -o "-p 5432 -c listen_addresses='' -c unix_socket_directories='$work' -c fsync=off" start >/dev/null
export PGHOST="$work" PGPORT=5432 PGUSER="$superuser"
unset PGPASSWORD PGSERVICE PGDATABASE PGSSLMODE
psql=("${bin}psql" -XAtq -v ON_ERROR_STOP=1)

# The administrator already exists in the temporary server; everything else must succeed.
age -d -i "$AGE_IDENTITY" "$backup/globals.sql.age" |
  grep -vxF -e "CREATE ROLE $superuser;" -e "CREATE ROLE \"$superuser\";" |
  "${psql[@]}" -d postgres >/dev/null
echo "Accounts restored."

count=0
for file in "$backup"/*.dump.age; do
  db=$(basename "$file" .dump.age)
  [[ "$db" =~ ^[A-Za-z0-9_-]+$ ]] || { echo "Unexpected file: $file" >&2; exit 1; }
  age -d -i "$AGE_IDENTITY" "$file" >"$work/current.dump"
  # First the database itself, with its owner and who may connect. Locale names
  # differ between systems (en_US.utf8 does not exist on macOS), so this
  # temporary copy uses C. That only changes sorting, not the data.
  "${bin}pg_restore" --create -l "$work/current.dump" | grep -E '^[0-9]+; [0-9]+ [0-9]+ ((ACL|COMMENT) - DATABASE|DATABASE( PROPERTIES)?) ' >"$work/current.list"
  "${bin}pg_restore" --create -L "$work/current.list" -f - "$work/current.dump" |
    sed -E "s/^(CREATE DATABASE .* ENCODING = '[^']+').*;\$/\1 LOCALE_PROVIDER = libc LOCALE = 'C';/" |
    "${psql[@]}" -d postgres >/dev/null
  # Then everything inside it.
  "${bin}pg_restore" --exit-on-error -d "$db" "$work/current.dump"
  rm -f -- "$work/current.dump" "$work/current.list"
  tables=$("${psql[@]}" -d "$db" -c "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE c.relkind IN('r','p') AND n.nspname NOT IN('pg_catalog','information_schema')")
  expected=$(sed -n "s/^tables:$db=//p" "$backup/manifest")
  [[ -n "$expected" && "$tables" == "$expected" ]] || { echo "$db: expected $expected tables, found $tables" >&2; exit 1; }
  echo "  $db: $tables tables"
  count=$((count + 1))
done

missing=$("${psql[@]}" -d "$meta" -c "SELECT string_agg(p.database_name, ', ') FROM litebase.projects p
  WHERE COALESCE(to_jsonb(p)->>'management','litebase')='litebase' AND p.status IN('active','paused') AND NOT EXISTS(SELECT 1 FROM pg_database d WHERE d.datname=p.database_name)")
[[ -z "$missing" ]] || { echo "Missing from the backup: $missing" >&2; exit 1; }

echo "Restore test passed: $count databases. The temporary server will now be removed."
