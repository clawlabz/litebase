#!/usr/bin/env bash
# Runs on the server that keeps the backups. Can only add new encrypted files:
# whoever breaks into the sending server cannot read, replace or delete any.
# Put this in ~/.ssh/authorized_keys of a separate user, in front of its key:
#
#   restrict,command="/opt/litebase-backup/receive.sh /srv/litebase-backups" ssh-ed25519 AAAA...
#
#   receive.sh --check <directory> [hours]
#
# reports projects without a recent complete backup, and fails if there are any.
# Run that from a timer here, because a broken sender cannot report itself.
#
# Refuses new files when less than MIN_FREE_GB (2) are free.
# Keeps every backup for KEEP_ALL_DAYS (3), then one a day until KEEP_DAYS (30).
# Archives of files and configuration stay as long as a kept backup needs them.
set -euo pipefail
umask 077
export LC_ALL=C

if [[ "${1:-}" == --check ]]; then
  cd "${2:?usage: receive.sh --check <directory> [hours]}"
  hours=${3:-3} bad=0 sets=$(find . -maxdepth 1 -name '*.manifest.age' | sed -E 's/^\.\/[^.]+\.([^.]+)\..*/\1/' | sort -u)
  [[ -n "$sets" ]] || { echo "There are no backups in $2"; exit 1; }
  for set in $sets; do
    last=$(find . -maxdepth 1 -name "*.$set.manifest.age" -exec basename {} \; | sort | tail -1)
    if [[ -n "$(find "$last" -mmin "-$((hours * 60))")" ]]; then
      echo "$set: ${last%%.*}"
    else
      echo "$set: no complete backup for more than $hours hours (last: ${last%%.*})"
      bad=1
    fi
  done
  exit "$bad"
fi

cd "${1:?usage: receive.sh <directory>}"
# The sender asks before it lets a new backup refer to an older archive.
if [[ "${SSH_ORIGINAL_COMMAND:-}" =~ ^have\ ([0-9]{8}T[0-9]{6}Z\.[A-Za-z0-9_-]+\.(files-[A-Za-z0-9_-]+|config)\.tar\.age)$ ]]; then
  [[ -s "${BASH_REMATCH[1]}" ]] && echo yes
  exit
fi
pattern='^put (([0-9]{8})T([0-9]{2})([0-9]{2})([0-9]{2})Z\.([A-Za-z][A-Za-z0-9_-]*)\.(globals\.sql|db-[A-Za-z0-9_-]+\.dump|files-[A-Za-z0-9_-]+\.tar|config\.tar|manifest)\.age) ([0-9a-f]{64})$'
[[ "${SSH_ORIGINAL_COMMAND:-}" =~ $pattern ]] || { echo "refused" >&2; exit 1; }
name=${BASH_REMATCH[1]} set=${BASH_REMATCH[6]} want=${BASH_REMATCH[8]}
# A wrong time could push real backups out of the rules below.
sent=$(date -u -d "${BASH_REMATCH[2]} ${BASH_REMATCH[3]}:${BASH_REMATCH[4]}:${BASH_REMATCH[5]}" +%s 2>/dev/null) || { echo "bad time" >&2; exit 1; }
away=$(($(date +%s) - sent))
[[ ${away#-} -lt 14400 ]] || { echo "bad time" >&2; exit 1; }
[[ ! -e "$name" ]] || { echo "$name already exists" >&2; exit 1; }

# A stolen key must not fill the disk of a server that does other work too.
free=$(df -Pk . | awk 'NR == 2 {print int($4 / 1048576)}')
[[ "$free" -ge "${MIN_FREE_GB:-2}" ]] || { echo "less than ${MIN_FREE_GB:-2} GB free" >&2; exit 1; }
part=$(mktemp ".part.XXXXXX")
trap 'rm -f -- "$part"' EXIT
head -c "${MAX_BYTES:-21474836480}" >"$part"
[[ "$(head -c 21 "$part")" == age-encryption.org/v1 ]] || { echo "not encrypted" >&2; exit 1; }
got=$(sha256sum "$part" | cut -d' ' -f1)
[[ "$got" == "$want" ]] || { echo "incomplete upload" >&2; exit 1; }
mv -n -- "$part" "$name"
echo "$got"

# Only after a complete backup, and only this project's files.
[[ "$name" == *.manifest.age ]] || exit 0
names() { find . -maxdepth 1 -type f -name "*.$set.$1" -exec basename {} \; | grep -E '^[0-9]{8}T[0-9]{6}Z\.' | sort; }
all_after=$(date -u -d "-${KEEP_ALL_DAYS:-3} days" +%Y%m%dT%H%M%SZ)
some_after=$(date -u -d "-${KEEP_DAYS:-30} days" +%Y%m%dT%H%M%SZ)
day='' keep=' '
for manifest in $(names 'manifest.age'); do
  stamp=${manifest%%.*}
  if [[ "$stamp" > "$all_after" ]] || [[ "$stamp" > "$some_after" && "${stamp%%T*}" != "$day" ]]; then keep+="$stamp "; fi
  day=${stamp%%T*}
done
for file in $(names 'globals.sql.age') $(names 'db-*.dump.age') $(names 'manifest.age'); do
  stamp=${file%%.*}
  # Parts without a manifest may belong to a backup that is still being sent.
  [[ "$keep" == *" $stamp "* || "$stamp" > "$all_after" ]] || rm -f -- "$file"
done
# A backup uses the newest archive from before it. The receiver cannot read which
# one, so it also goes by arrival: a false archive that came later, with an earlier
# time in its name, must not take the place of the real one.
mapfile -t manifests < <(names 'manifest.age')
for group in $( { names 'files-*.tar.age'; names 'config.tar.age'; } | cut -d. -f3 | sort -u); do
  needed=' '
  mapfile -t archives < <(names "$group.tar.age" | sort -r)
  for manifest in "${manifests[@]}"; do
    [[ -f "$manifest" ]] || continue
    named=''
    for file in "${archives[@]}"; do
      [[ ! "${file%%.*}" > "${manifest%%.*}" ]] || continue
      [[ -n "$named" ]] || { named=$file; needed+="$file "; }
      [[ ! "$file" -nt "$manifest" ]] || continue
      needed+="$file "
      break
    done
  done
  for file in "${archives[@]}"; do
    [[ "$needed" == *" $file "* || "${file%%.*}" > "$all_after" ]] || rm -f -- "$file"
  done
done
