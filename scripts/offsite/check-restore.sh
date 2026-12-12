#!/usr/bin/env bash
# Proves that a backup can be restored. Restores it into a temporary PostgreSQL
# container without any network, then compares every table's number of rows, every
# permission, policy, function and account with the original, and every file with
# the database's own list.
#
#   AGE_IDENTITY=key.txt scripts/offsite/check-restore.sh <directory> <set> [time]
#
# <set> is an adopted project's name, or LITEBASE for LiteBase's own server.
# [time] is like 20261212T101500Z. Without it, the newest complete backup is used.
# Run it on a private computer with Docker: the key and the data are there. With
# KEEP=1 the container stays, so data can be copied out of it.
set -euo pipefail
umask 077
export LC_ALL=C
here=$(cd "$(dirname "$0")" && pwd)
dir=${1:?usage: check-restore.sh <directory> <set> [time]}
set=${2:?usage: check-restore.sh <directory> <set> [time]}
[[ "$set" =~ ^[A-Za-z][A-Za-z0-9_-]*$ ]] || { echo "Not a valid name: $set" >&2; exit 1; }
# Read once, so it can also come from a password manager: AGE_IDENTITY=<(command)
identity=$(cat "${AGE_IDENTITY:?Set AGE_IDENTITY to the age private key file}")
cd "$dir"
stamp=${3:-}
[[ -n "$stamp" ]] || stamp=$(find . -maxdepth 1 -name "*.$set.manifest.age" -exec basename {} \; | sort | tail -1 | cut -d. -f1)
[[ "$stamp" =~ ^[0-9]{8}T[0-9]{6}Z$ ]] || { echo "There is no complete backup of $set in $dir" >&2; exit 1; }
# The reader must read to the end ("cat" below). Otherwise age can fail while
# writing the padding after the last useful byte, and the check with it.
decrypt() { age -d -i <(printf '%s\n' "$identity") "$1"; }

work=$(mktemp -d "${TMPDIR:-/tmp}/litebase-check.XXXXXX")
container="litebase-check-$(basename "$work" | tr -cd 'A-Za-z0-9')"
cleanup() {
  if [[ "${KEEP:-0}" == 1 ]]; then echo "The restored copy is in the container $container. Remove it with: docker rm -fv $container"
  else docker rm -fv "$container" >/dev/null 2>&1 || true; fi
  case "$work" in */litebase-check.??????) rm -rf -- "$work" ;; esac
}
trap cleanup EXIT

decrypt "$stamp.$set.manifest.age" >"$work/manifest"
value() { sed -n "s/^$1 //p" "$work/manifest"; }
[[ "$(value format)" == 1 && "$(value set)" == "$set" ]] || { echo "The manifest does not belong to this backup" >&2; exit 1; }
admin=$(value admin) image=${POSTGRES_IMAGE:-$(value image)}
[[ "$admin" =~ ^[A-Za-z0-9_-]+$ ]] || { echo "Unsupported administrator name: $admin" >&2; exit 1; }
if command -v sha256sum >/dev/null; then sum=(sha256sum); else sum=(shasum -a 256); fi
while read -r name want; do
  [[ "$name" =~ ^[A-Za-z0-9._-]+$ && -f "$name" ]] || { echo "Missing: $name" >&2; exit 1; }
  [[ "$("${sum[@]}" "$name" | cut -d' ' -f1)" == "$want" ]] || { echo "Damaged: $name" >&2; exit 1; }
done < <(value piece)
echo "$stamp: all $(value piece | wc -l | tr -d ' ') parts are complete."

docker run -d --name "$container" --network none -e POSTGRES_USER="$admin" -e POSTGRES_DB=postgres -e POSTGRES_HOST_AUTH_METHOD=trust \
  "$image" -c fsync=off >/dev/null
# 127.0.0.1: the temporary server that runs during setup only uses a socket.
for _ in $(seq 1 60); do docker exec "$container" pg_isready -q -h 127.0.0.1 -U "$admin" && break; sleep 1; done
psql=(docker exec -i "$container" psql -XAtq -v ON_ERROR_STOP=1 -U "$admin")

decrypt "$stamp.$set.globals.sql.age" | grep -vxF -e "CREATE ROLE $admin;" -e "CREATE ROLE \"$admin\";" | "${psql[@]}" -d postgres >/dev/null
echo "Accounts are restored."
bad=0
for db in $(value database); do
  # Every new server has an empty database with this name. It is in the way.
  [[ "$db" != postgres ]] || "${psql[@]}" -d template1 -c 'DROP DATABASE postgres' >/dev/null
  decrypt "$stamp.$set.db-$db.dump.age" | docker exec -i "$container" sh -c 'pg_restore --exit-on-error --create -U "$1" -d template1 && cat >/dev/null' _ "$admin"
  sed -n "s/^is $db //p" "$work/manifest" >"$work/want"
  "${psql[@]}" -d "$db" <"$here/fingerprint.sql" >"$work/got"
  if [[ -s "$work/want" ]] && cmp -s "$work/want" "$work/got"; then
    echo "  $db: identical ($(grep -c '^rows ' "$work/got") tables, $(awk '/^rows /{n+=$NF} END{print n+0}' "$work/got") rows, $(wc -l <"$work/got" | tr -d ' ') properties)"
  else
    echo "  $db: DIFFERENT" >&2
    diff "$work/want" "$work/got" | head -20 >&2 || true
    bad=1
  fi
  # A list of files without the files is not a backup of them.
  [[ -n "$("${psql[@]}" -d "$db" -c "SELECT to_regclass('storage.objects')")" ]] || continue
  listed=$("${psql[@]}" -d "$db" -c 'SELECT count(*) FROM storage.objects')
  project=$set
  [[ "$set" != LITEBASE ]] || project=$("${psql[@]}" -d "$(value database | sed -n 1p)" -v db="$db" <<<"SELECT name FROM litebase.projects WHERE database_name = :'db' AND management = 'litebase'")
  if [[ "$listed" != 0 ]] && ! grep -qF -e ".files-$project.tar.age " -e "note $project keeps its files outside" "$work/manifest"; then
    echo "  $db: lists $listed files, but they are not in this backup" >&2
    bad=1
  fi
done

# Files. An archive can be older than the database, so newer files are expected to
# be missing from it. They are counted, not hidden.
for name in $(value piece | cut -d' ' -f1 | grep -E '\.files-[^.]+\.tar\.age$' || true); do
  project=${name#*.files-}
  project=${project%.tar.age}
  db=$(value database | sed -n 1p)
  # In LiteBase's own server, the first database lists the projects.
  [[ "$set" != LITEBASE ]] || db=$("${psql[@]}" -d "$db" -v name="$project" <<<"SELECT database_name FROM litebase.projects WHERE name = :'name'")
  at=${name%%.*}
  at="${at:0:4}-${at:4:2}-${at:6:2} ${at:9:2}:${at:11:2}:${at:13:2}+00"
  # Stored as <tenant>/<tenant>/<bucket>/<name>/<version>.
  decrypt "$name" | docker exec -i "$container" sh -c '
    option=; if tar --help 2>&1 | grep -q quoting-style; then option=--quoting-style=literal; fi
    tar $option -tf - && cat >/dev/null' |
    sed '/\/$/d;s/^\.\///' | cut -d/ -f3- | sort >"$work/have"
  objects() {
    "${psql[@]}" -d "$db" <<<"SELECT concat_ws('/', bucket_id, name, version) FROM storage.objects WHERE COALESCE(updated_at, created_at) $1 '$at'" | sort
  }
  objects '<' >"$work/want"
  newer=$(objects '>=' | comm -23 - "$work/have" | grep -c . || true)
  comm -23 "$work/want" "$work/have" | grep . >"$work/missing" || true
  echo "  $project: $(wc -l <"$work/want" | tr -d ' ') files expected, $(wc -l <"$work/missing" | tr -d ' ') missing, $newer added after the archive of ${name%%.*}"
  [[ ! -s "$work/missing" ]] || { head -5 "$work/missing" >&2; bad=1; }
done
value note | sed 's/^/  Note: /'
[[ "$bad" == 0 ]] || { echo "RESTORE CHECK FAILED" >&2; exit 1; }
echo "RESTORE CHECK PASSED"
