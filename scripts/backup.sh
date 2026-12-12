#!/usr/bin/env bash
# Encrypted backup of every LiteBase database, with its accounts and permissions.
#
#   AGE_RECIPIENT=age1... scripts/backup.sh /backups
#
# Connects with the usual PGHOST, PGPORT, PGUSER and PGPASSWORD. The account must
# be a superuser: without password hashes, a restored service could not sign in.
# Works with any PostgreSQL server, in a container or not. Only the public key is
# needed here. Keep the private key on another machine, copy backups off this
# server, and check them regularly with scripts/restore-test.sh.
set -euo pipefail
umask 077

dir=${1:?usage: AGE_RECIPIENT=age1... backup.sh <backup directory>}
: "${AGE_RECIPIENT:?Set AGE_RECIPIENT to an age public key}"
meta=${LITEBASE_META_DB:-litebase_meta}
keep=${LITEBASE_BACKUPS_TO_KEEP:-7}
[[ "$keep" =~ ^[1-9][0-9]*$ ]] || { echo "LITEBASE_BACKUPS_TO_KEEP must be 1 or more" >&2; exit 1; }
bin=${PGBIN:+$PGBIN/}
command -v age >/dev/null || { echo "age is not installed" >&2; exit 1; }
psql=("${bin}psql" -XAtq -v ON_ERROR_STOP=1)

mkdir -p "$dir"
dir=$(cd "$dir" && pwd)
stamp=$(date -u +%Y%m%dT%H%M%SZ)
final="$dir/$stamp"
partial=$(mktemp -d "$dir/.partial.XXXXXX")
cleanup() {
  # Only ever the directory mktemp made above. Gone already after success.
  case "$partial" in */.partial.??????) rm -rf -- "$partial" ;; esac
}
trap cleanup EXIT
[[ ! -e "$final" ]] || { echo "$final already exists" >&2; exit 1; }

superuser=$("${psql[@]}" -d "$meta" -c "SELECT current_user WHERE (SELECT rolsuper FROM pg_roles WHERE rolname=current_user)")
[[ -n "$superuser" ]] || { echo "The backup account must be a superuser" >&2; exit 1; }
# The account PostgreSQL was set up with owns the built-in objects.
bootstrap=$("${psql[@]}" -d "$meta" -c "SELECT rolname FROM pg_roles WHERE oid=10")
[[ "$bootstrap" =~ ^[A-Za-z0-9_-]+$ ]] || { echo "Unsupported administrator name: $bootstrap" >&2; exit 1; }
{ echo "superuser=$bootstrap"; echo "meta=$meta"; } >"$partial/manifest"

"${bin}pg_dumpall" --globals-only | age -r "$AGE_RECIPIENT" -o "$partial/globals.sql.age"

# Adopted projects have their own servers: scripts/offsite/send.sh saves those.
# to_jsonb, because a database that is not upgraded yet has no such column.
# Every project that has a database, whatever its status. A running project
# whose database is missing is an error, not something to skip.
list=$("${psql[@]}" -d "$meta" -c "SELECT current_database() UNION SELECT p.database_name FROM litebase.projects p
  WHERE COALESCE(to_jsonb(p)->>'management','litebase')='litebase'
    AND (p.status IN('active','paused') OR EXISTS(SELECT 1 FROM pg_database d WHERE d.datname=p.database_name)) ORDER BY 1")
while IFS= read -r db; do
  [[ "$db" =~ ^[A-Za-z0-9_-]+$ ]] || { echo "Unsupported database name: $db" >&2; exit 1; }
  # --create records the owner and who may connect.
  "${bin}pg_dump" -Fc --create -d "$db" | age -r "$AGE_RECIPIENT" -o "$partial/$db.dump.age"
  tables=$("${psql[@]}" -d "$db" -c "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE c.relkind IN('r','p') AND n.nspname NOT IN('pg_catalog','information_schema')")
  echo "tables:$db=$tables" >>"$partial/manifest"
  echo "  $db: $tables tables"
done <<<"$list"

if command -v sha256sum >/dev/null; then sum=(sha256sum); else sum=(shasum -a 256); fi
(cd "$partial" && "${sum[@]}" manifest ./*.age >SHA256SUMS)

# A backup only gets its final name once it is complete.
mv "$partial" "$final"
echo "Backup complete: $final"

# Remove the oldest complete backups. Anything with another name is left alone.
complete=()
while IFS= read -r name; do
  complete+=("$name")
done < <(find "$dir" -mindepth 1 -maxdepth 1 -type d -exec basename {} \; | grep -E '^[0-9]{8}T[0-9]{6}Z$' | sort)
for ((i = 0; i < ${#complete[@]} - keep; i++)); do
  old="$dir/${complete[$i]}"
  [[ -f "$old/SHA256SUMS" ]] || continue
  rm -rf -- "$old"
  echo "Removed old backup: $old"
done
