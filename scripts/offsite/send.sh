#!/usr/bin/env bash
# Sends encrypted backups of every LiteBase project to another server: databases,
# accounts, files and chosen configuration. Adopted projects are included.
#
#   scripts/offsite/send.sh /etc/litebase-backup.conf
#
# Run it as root on the server that runs Docker, from a timer. install.sh does
# that. See docs/BACKUPS.md for the settings. Every database is dumped by the
# PostgreSQL programs in its own container, so versions always match. Only the
# public key is here: this server cannot read its own backups.
set -uo pipefail
umask 077
export LC_ALL=C
here=$(cd "$(dirname "$0")" && pwd)
config=${1:?usage: send.sh <settings file>}

FILES_EVERY_HOURS=24 STATE_DIR=/var/lib/litebase-backup ONLY='' SKIP='' SSH_KEY='' SSH_KNOWN_HOSTS='' ALERT_COMMAND='' NAME=LiteBase
declare -A CONFIG_PATHS=()
# shellcheck source=/dev/null
. "$config" || exit 1
: "${META_CONTAINER:?Set META_CONTAINER}" "${AGE_RECIPIENT:?Set AGE_RECIPIENT}" "${DESTINATION:?Set DESTINATION}"
for program in docker age flock sha256sum; do
  command -v "$program" >/dev/null || { echo "$program is not installed" >&2; exit 1; }
done
# Another destination has none of the older archives, so it needs its own notes.
STATE_DIR="$STATE_DIR/$(sha256sum <<<"$DESTINATION" | cut -c1-12)"
mkdir -p "$STATE_DIR"
exec 9>"$STATE_DIR/lock"
flock -n 9 || { echo "Another backup is still running."; exit 0; }
work=$(mktemp -d "$STATE_DIR/work.XXXXXX")
trap 'case "$work" in */work.??????) rm -rf -- "$work" ;; esac' EXIT

receiver() { # command
  case "$DESTINATION" in
    dir:*) SSH_ORIGINAL_COMMAND="$1" "$here/receive.sh" "${DESTINATION#dir:}" ;;
    ssh:*) ssh ${SSH_KEY:+-i "$SSH_KEY"} ${SSH_KNOWN_HOSTS:+-o UserKnownHostsFile="$SSH_KNOWN_HOSTS"} -o BatchMode=yes \
      -o StrictHostKeyChecking=yes -o ConnectTimeout=20 -o ServerAliveInterval=20 "${DESTINATION#ssh:}" "$1" ;;
    *) echo "DESTINATION must start with ssh: or dir:" >&2; return 1 ;;
  esac
}
# One uploaded file. The answer must be the checksum of what arrived.
upload() { # name
  local want got
  want=$(sha256sum "$work/piece" | cut -d' ' -f1)
  got=$(receiver "put $1 $want" <"$work/piece") || return 1
  [[ "$got" == "$want" ]] || { echo "$1 arrived damaged" >&2; return 1; }
  echo "piece $1 $want" >>"$work/manifest"
}
# An older archive can only be used again while the other server still has it.
kept() { [[ -n "$1" && "$(receiver "have $1" </dev/null 2>/dev/null)" == yes ]]; }
# Encrypts standard input. Nothing is ever written to disk unencrypted except
# the manifest, which has no data in it.
piece() { age -r "$AGE_RECIPIENT" -o "$work/piece" && upload "$1"; }

# A database at one moment: the description and the dump use the same snapshot,
# so a restored copy must match the description exactly, even on a busy server.
database() { # set container user database
  local set=$1 container=$2 user=$3 db=$4 snapshot line status=0
  [[ "$db" =~ ^[A-Za-z0-9_-]+$ ]] || { echo "Unsupported database name: $db" >&2; return 1; }
  coproc SESSION { docker exec -i "$container" psql -XAtq -v ON_ERROR_STOP=1 -U "$user" -d "$db" 2>"$work/session.log"; }
  local out=${SESSION[0]} in=${SESSION[1]} pid=$SESSION_PID
  # Give up soon when someone changes a table right now. Otherwise that change waits
  # for this session, the dump waits for the change, and the app waits for both.
  echo "SET lock_timeout = '5s'; BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SELECT pg_export_snapshot();" >&"$in"
  if ! read -r -t 60 snapshot <&"$out" || [[ ! "$snapshot" =~ ^[0-9A-Fa-f-]+$ ]]; then
    cat "$work/session.log" >&2
    kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
    return 1
  fi
  { cat "$here/fingerprint.sql"; echo '\echo END'; } >&"$in"
  echo "database $db" >>"$work/manifest"
  line=''
  while IFS= read -r -t 600 line <&"$out" && [[ "$line" != END ]]; do echo "is $db $line"; done >>"$work/manifest"
  [[ "$line" == END ]] || { cat "$work/session.log" >&2; echo "Could not describe $db" >&2; status=1; }
  if [[ $status = 0 ]]; then
    docker exec "$container" pg_dump -U "$user" -d "$db" -Fc --create --lock-wait-timeout=5s --snapshot="$snapshot" | age -r "$AGE_RECIPIENT" -o "$work/piece" || status=1
  fi
  echo 'COMMIT; \q' >&"$in" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
  # Only now, so that a slow connection never keeps the tables locked.
  [[ $status != 0 ]] || upload "$stamp.$set.db-$db.dump.age" || status=1
  return $status
}

# Files change less often than rows and can be large: only when something changed,
# and not more often than FILES_EVERY_HOURS. Works while a project is paused.
files() { # set project container
  local set=$1 project=$2 container=$3 env path image sum state now
  env=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$container") || return 1
  if [[ "$(sed -n 's/^STORAGE_BACKEND=//p' <<<"$env")" != file ]]; then
    echo "note $project keeps its files outside this server, so they are not in this backup" | tee -a "$work/manifest"
    return 0
  fi
  path=$(sed -n 's/^FILE_STORAGE_BACKEND_PATH=//p;s/^STORAGE_FILE_BACKEND_PATH=//p' <<<"$env" | sed -n 1p)
  image=$(docker inspect -f '{{.Image}}' "$container") || return 1
  local run=(docker run --rm --network none --user 0 --volumes-from "$container:ro" --entrypoint)
  sum=$("${run[@]}" find "$image" "$path" -type f -exec stat -c '%n %s %Y' {} + | sort | sha256sum | cut -d' ' -f1) || return 1
  state="$STATE_DIR/$set.files-$project"
  now=$(date +%s)
  local old_sum='' old_time=0 old_piece='' old_hash=''
  [[ ! -f "$state" ]] || read -r old_sum old_time old_piece old_hash <"$state"
  if [[ -n "$old_piece" && ( "$sum" == "$old_sum" || $((now - old_time)) -lt $((FILES_EVERY_HOURS * 3600 - 600)) ) ]] && kept "$old_piece"; then
    echo "piece $old_piece $old_hash" >>"$work/manifest"
  else
    "${run[@]}" tar "$image" -cf - -C "$path" . | piece "$stamp.$set.files-$project.tar.age" || return 1
    echo "$sum $now $stamp.$set.files-$project.tar.age $(sha256sum "$work/piece" | cut -d' ' -f1)" >"$state"
  fi
}

# The settings a database is useless without: .env, compose.yml and so on.
configuration() { # set
  local set=$1 sum state="$STATE_DIR/$1.config" paths old_sum='' old_piece='' old_hash=''
  [[ -n "${CONFIG_PATHS[$set]:-}" ]] || { echo "note no configuration paths are set for $set" >>"$work/manifest"; return 0; }
  read -ra paths <<<"${CONFIG_PATHS[$set]}"
  sum=$(tar --sort=name --mtime=@0 -cPf - "${paths[@]}" | sha256sum | cut -d' ' -f1) || return 1
  [[ ! -f "$state" ]] || read -r old_sum old_piece old_hash <"$state"
  if [[ "$sum" == "$old_sum" ]] && kept "$old_piece"; then
    echo "piece $old_piece $old_hash" >>"$work/manifest"
  else
    tar -cPf - "${paths[@]}" | piece "$stamp.$set.config.tar.age" || return 1
    echo "$sum $stamp.$set.config.tar.age $(sha256sum "$work/piece" | cut -d' ' -f1)" >"$state"
  fi
}

# One PostgreSQL server and everything that belongs to it. The manifest goes last:
# without one, a backup is not complete.
backup() { # set container user expected-system-id; databases and storage on stdin
  local set=$1 container=$2 user=$3 expected=$4 system image admin kind project value
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  : >"$work/manifest"
  system=$(docker exec "$container" psql -XAtq -U "$user" -d postgres -c 'SELECT system_identifier FROM pg_control_system()' </dev/null) || return 1
  [[ -z "$expected" || "$system" == "$expected" ]] || { echo "$container now holds a different database server. Nothing was saved." >&2; return 1; }
  # The account PostgreSQL was set up with. It owns the built-in objects.
  admin=$(docker exec "$container" psql -XAtq -U "$user" -d postgres -c 'SELECT rolname FROM pg_roles WHERE oid = 10' </dev/null) || return 1
  image=$(docker inspect -f '{{.Config.Image}}' "$container") || return 1
  printf 'format 1\nset %s\nimage %s\nadmin %s\n' "$set" "$image" "$admin" >>"$work/manifest"
  docker exec "$container" pg_dumpall -U "$user" --globals-only </dev/null | piece "$stamp.$set.globals.sql.age" || return 1
  while IFS='|' read -r -u 8 kind project value; do
    case "$kind" in
      database) database "$set" "$container" "$user" "$value" </dev/null || return 1 ;;
      storage) files "$set" "$project" "$value" </dev/null || return 1 ;;
    esac
  done 8<<<"$(cat)"
  configuration "$set" || return 1
  cp "$work/manifest" "$work/final"
  age -r "$AGE_RECIPIENT" -o "$work/piece" "$work/final" && upload "$stamp.$set.manifest.age"
}

alert() {
  echo "$1"
  [[ -z "$ALERT_COMMAND" ]] || "$ALERT_COMMAND" "$NAME: $1" || echo "The alert could not be sent." >&2
}

failed=0
seen=' '
wanted() { # set
  seen+="$1 "
  [[ ( -z "$ONLY" || " $ONLY " == *" $1 "* ) && " $SKIP " != *" $1 "* ]]
}
attempt() { # what command...
  local set=$1 count=0 state="$STATE_DIR/$1.failures"
  shift
  [[ ! -f "$state" ]] || count=$(<"$state")
  # A subshell, so one project's failure never stops the others.
  if ("$@"); then
    [[ "$1" != backup ]] || echo "$set: saved"
    echo 0 >"$state"
    [[ "$count" -lt 3 ]] || alert "Backups of $set work again."
  else
    failed=1
    count=$((count + 1))
    echo "$count" >"$state"
    echo "$set: FAILED ($count in a row)" >&2
    # Not on the first one: a short network problem fixes itself.
    if [[ "$count" -eq 3 ]] || [[ "$count" -gt 3 && $((count % 24)) -eq 0 ]]; then
      alert "Backups of $set have failed $count times in a row. The project still works, but new data is not protected."
    fi
  fi
}

meta_user=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$META_CONTAINER" | sed -n 's/^POSTGRES_USER=//p')
meta_user=${meta_user:-postgres}
meta() { docker exec "$META_CONTAINER" psql -XAtq -v ON_ERROR_STOP=1 -U "$meta_user" -d "${META_DB:-litebase_meta}" -c "$1" </dev/null; }

# LiteBase's own server: its records and every project it created.
read_projects() {
  meta "SELECT 'database||' || current_database() UNION ALL
    (SELECT 'database|' || name || '|' || database_name FROM litebase.projects p WHERE management = 'litebase'
      AND (status IN ('active', 'paused') OR EXISTS (SELECT 1 FROM pg_database d WHERE d.datname = p.database_name)) ORDER BY name) UNION ALL
    (SELECT 'storage|' || name || '|' || storage_container_id FROM litebase.projects
      WHERE management = 'litebase' AND storage_container_id IS NOT NULL AND status IN ('active', 'paused') ORDER BY name)" >"$work/own" &&
  meta "SELECT concat_ws('|', name, db_container_id, db_admin_user, db_system_id, database_name, storage_container_id)
    FROM litebase.projects WHERE management = 'adopted' ORDER BY name" >"$work/adopted"
}
unknown() { echo "There is no project named $1. Check ONLY." >&2; return 1; }

# Without the list nothing can be saved, whatever ONLY and SKIP say.
attempt PROJECT-LIST read_projects
[[ "$failed" = 0 ]] || exit 1
if wanted LITEBASE; then attempt LITEBASE backup LITEBASE "$META_CONTAINER" "$meta_user" "" <"$work/own"; fi
while IFS='|' read -r -u 7 name container user system db storage; do
  [[ -n "$name" ]] && wanted "$name" || continue
  { echo "database|$name|$db"; [[ -z "$storage" ]] || echo "storage|$name|$storage"; } >"$work/contents"
  attempt "$name" backup "$name" "$container" "$user" "$system" <"$work/contents"
done 7<"$work/adopted"
for name in $ONLY; do
  [[ "$seen" == *" $name "* ]] || attempt "$name" unknown "$name"
done
exit "$failed"
