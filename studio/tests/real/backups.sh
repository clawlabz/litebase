#!/usr/bin/env bash
# Run by checks.mjs on the host. Prints "ok" or "FAIL", a tab, and what was checked.
set -uo pipefail
check() { if [[ "$2" == "$3" ]]; then printf 'ok\t%s\n' "$1"; else printf 'FAIL\t%s\n' "$1"; echo "$1: expected $2, got $3" >&2; fi; }
age-keygen -o /key 2>/dev/null
age-keygen -o /other 2>/dev/null
mkdir -p /store /etc/shop
echo 'SECRET=made-up' >/etc/shop/.env
settings() { # destination
  cat >/conf <<S
META_CONTAINER=lbreal-pg
AGE_RECIPIENT=$(age-keygen -y /key)
DESTINATION=dir:$1
ALERT_COMMAND=/alert
CONFIG_PATHS[lbreal-shop]="/etc/shop/.env"
S
}
printf '#!/bin/sh\necho "$1" >>/alerts\n' >/alert
chmod +x /alert
: >/alerts
send() { /offsite/send.sh /conf >&2; echo $?; }
restore() { AGE_IDENTITY=${KEY:-/key} /offsite/check-restore.sh "$@" >/last 2>&1; local code=$?; cat /last >&2; echo $code; }
count() { find /store -name "$1" | wc -l; }

settings /store
check "every project is saved" 0 "$(send)"
check "nothing readable is stored" 0 "$(find /store -type f -exec sh -c 'head -c 21 "$1" | grep -q "^age-encryption.org/v1" || echo "$1"' _ {} \; | wc -l)"
check "an adopted project restores exactly, though it was being written to" 0 "$(restore /store lbreal-shop)"
check "with its files" 1 "$(grep -c '1 files expected, 0 missing' /last)"
check "LiteBase's own server restores exactly, with a paused project" 0 "$(restore /store LITEBASE)"
check "with that project's files" 1 "$(grep -c '2 files expected, 0 missing' /last)"
check "no temporary container is left" 0 "$(docker ps -aq --filter name=litebase-check- | wc -l)"
check "another key cannot read it" 1 "$(KEY=/other restore /store lbreal-shop)"

sleep 1
check "a second backup is saved" 0 "$(send)"
check "unchanged files and settings are not sent again" "1 1" "$(count '*.files-lbreal-shop.*') $(count '*.config.*')"
check "and it still restores" 0 "$(restore /store lbreal-shop)"

# A check that cannot fail proves nothing.
cp -r /store /bad
manifest=$(find /bad -name '*.lbreal-shop.manifest.age' | sort | tail -1)
age -d -i /key "$manifest" | sed 's/^is shop rows public.orders 250$/is shop rows public.orders 251/' >/m
age -r "$(age-keygen -y /key)" -o "$manifest" /m
check "one missing row is noticed" 1 "$(restore /bad lbreal-shop)"
age -d -i /key "$(find /store -name '*.LITEBASE.manifest.age' | sort | tail -1)" | grep -v ' policy ' >/m
manifest=$(find /bad -name '*.LITEBASE.manifest.age' | sort | tail -1)
age -r "$(age-keygen -y /key)" -o "$manifest" /m
check "a different access policy is noticed" 1 "$(restore /bad LITEBASE)"
dump=$(find /bad -name '*.db-shop.dump.age' | sort | tail -1)
printf x | dd of="$dump" bs=1 seek=30000 conv=notrunc 2>/dev/null
check "a damaged file is noticed" 1 "$(restore /bad lbreal-shop)"

# The receiving side.
put() { SSH_ORIGINAL_COMMAND="$1" /offsite/receive.sh /store 2>/dev/null </piece >/dev/null; echo $?; }
echo hello | age -r "$(age-keygen -y /key)" -o /piece
sum=$(sha256sum /piece | cut -d' ' -f1)
now=$(date -u +%Y%m%dT%H%M%SZ)
check "the receiver takes a valid file" 0 "$(put "put $now.x.config.tar.age $sum")"
check "unless the disk is nearly full" 1 "$(MIN_FREE_GB=9999999 put "put $now.z.config.tar.age $sum")"
check "but never replaces one" 1 "$(put "put $now.x.config.tar.age $sum")"
check "or takes an incomplete one" 1 "$(put "put $now.y.config.tar.age ${sum//[0-9]/0}")"
check "or one with a false time" 1 "$(put "put 20200101T000000Z.y.config.tar.age $sum")"
check "or runs another command" "1 1 1" "$(put "cat /etc/passwd") $(put "put ../$now.y.config.tar.age $sum") $(put "put $now.y.config.tar.age $sum; id")"
echo plain >/piece
check "or anything unencrypted" 1 "$(put "put $now.y.config.tar.age $(sha256sum /piece | cut -d' ' -f1)")"

# Old backups: one an hour for 40 days.
mkdir -p /old
for hour in $(seq 1 960); do
  at=$(date -u -d "-$hour hours" +%Y%m%dT%H%M%SZ)
  for part in globals.sql db-app.dump manifest; do touch -d "-$hour hours" "/old/$at.app.$part.age"; done
  [[ $((hour % 24)) != 1 ]] || touch -d "-$hour hours" "/old/$at.app.files-app.tar.age"
  : >"/old/$at.app2.manifest.age"
done
echo x | age -r "$(age-keygen -y /key)" -o /piece
# A stolen key sends false archives, some with an earlier time, to push out the real ones.
find /old -name '*.files-app.*' -newermt '-29 days' | sort >/real
for minute in $(seq 1 20); do
  at=$(date -u -d "-$((minute * 11)) minutes" +%Y%m%dT%H%M%SZ)
  SSH_ORIGINAL_COMMAND="put $at.app.files-app.tar.age $(sha256sum /piece | cut -d' ' -f1)" /offsite/receive.sh /old </piece >/dev/null
done
SSH_ORIGINAL_COMMAND="put $now.app.manifest.age $(sha256sum /piece | cut -d' ' -f1)" /offsite/receive.sh /old </piece >/dev/null
kept=$(find /old -name '*.app.manifest.age' | wc -l)
check "old backups thin out to one a day" 1 "$((kept >= 72 + 25 && kept <= 72 + 30))"
check "whole backups are kept, not parts" "$((kept - 1))" "$(find /old -name '*.app.db-app.dump.age' | wc -l)"
check "the oldest is at most 30 days old" 0 "$(find /old -name '*.app.*' ! -name '*.files-*' -printf '%f\n' | awk -v t="$(date -u -d '-30 days -1 minute' +%Y%m%dT%H%M%SZ)" '$0 < t' | wc -l)"
check "false archives push out no real one" 0 "$(while read -r file; do [[ -e "$file" ]] || echo gone; done </real | wc -l)"
check "archives that no backup needs are removed" 1 "$(($(find /old -name '*.files-app.*' ! -newermt '-1 day' | wc -l) <= 31))"
alone=0
for file in $(find /old -name '*.app.manifest.age' -newermt '-29 days' -printf '%f\n'); do
  ls /old/*.app.files-app.tar.age | sed 's/.*\///' | awk -v m="${file%%.*}" 'substr($0,1,16) <= m {f=1} END {exit !f}' || alone=$((alone + 1))
done
check "every backup that is kept still has its files" 0 "$alone"
check "other projects are left alone" 960 "$(find /old -name '*.app2.*' | wc -l)"

/offsite/receive.sh --check /store 1 >&2
check "recent backups pass the age check" 0 $?
find /store -name '*.lbreal-shop.manifest.age' -exec touch -d '-5 hours' {} +
/offsite/receive.sh --check /store 1 >&2
check "an old one fails it" 1 $?

# Failures.
settings /missing
for _ in 1 2; do send >/dev/null; done
check "short problems raise no alert" 0 "$(wc -l </alerts)"
send >/dev/null
check "three failures raise one alert for each" 2 "$(grep -c 'failed 3 times' /alerts)"
send >/dev/null
check "and then stay quiet" 2 "$(wc -l </alerts)"
mkdir /missing
check "once fixed, everything is sent to the new place" "0 1" "$(send) $(find /missing -name '*.files-lbreal-shop.*' | wc -l)"
check "and one message says so" 2 "$(grep -c 'work again' /alerts)"
check "that copy restores by itself" 0 "$(restore /missing lbreal-shop)"

# The other server lost an archive that did not change since.
find /missing -name '*.files-*' -delete; find /missing -name '*.config.*' -delete; sleep 1
check "a lost archive is sent again" "0 1 1" "$(send) $(find /missing -name '*.files-lbreal-shop.*' | wc -l) $(find /missing -name '*.config.*' | wc -l)"
check "and the backup restores" 0 "$(restore /missing lbreal-shop)"

# Settings that would save nothing.
echo 'ONLY="lbreal-shop"' >>/conf; sleep 1
check "one project can be chosen" "0 0" "$(before=$(find /missing -name '*.LITEBASE.manifest.age' | wc -l); echo "$(send) $(($(find /missing -name '*.LITEBASE.manifest.age' | wc -l) - before))")"
echo 'META_DB=nothing' >>/conf
check "a project list that cannot be read is a failure" 1 "$(send)"
settings /missing; echo 'ONLY="lbreal-shopp"' >>/conf
check "so is a name that does not exist" 1 "$(send)"

# A table is being changed while the backup runs: it must give up, not hold up the app.
settings /missing; echo 'ONLY="lbreal-shop"' >>/conf; sleep 1
shop() { docker exec lbreal-shop-db psql -XAtq -U shopadmin -d shop -c "$1"; }
shop 'BEGIN; LOCK TABLE orders IN ACCESS EXCLUSIVE MODE; SELECT pg_sleep(40); COMMIT' >/dev/null &
sleep 2; from=$SECONDS
check "a backup gives up when a table is being changed" "1 1" "$(send) $((SECONDS - from < 20))"
wait
# The change comes after the description, but before the dump.
mkdir -p /slow; cat >/slow/docker <<'D'
#!/bin/bash
case "$*" in *pg_dump\ *) touch /slow/now; sleep 3 ;; esac
exec "$(PATH=${PATH#/slow:} command -v docker)" "$@"
D
chmod +x /slow/docker
( until [[ -e /slow/now ]]; do sleep 0.1; done; from=$SECONDS; shop 'ALTER TABLE orders ADD COLUMN later int'; shop 'ALTER TABLE orders DROP COLUMN later'; echo $((SECONDS - from)) >/waited ) &
check "also between its two steps" 1 "$(PATH=/slow:$PATH send)"
wait
check "and the change goes through within seconds" 1 "$(($(cat /waited) < 15))"
sleep 1
check "the next backup works again" 0 "$(send)"

# The record changes only here: files that are not backed up, and a database called postgres.
change() { docker exec lbreal-pg psql -XAtq -U litebase -d litebase_meta -c "BEGIN; SET LOCAL session_replication_role = replica; UPDATE litebase.projects SET $1 WHERE name = 'lbreal-shop'; COMMIT" >/dev/null; }
files=$(docker exec lbreal-pg psql -XAtq -U litebase -d litebase_meta -c "SELECT storage_container_id FROM litebase.projects WHERE name = 'lbreal-shop'")
mkdir /partly /named; settings /partly; change "storage_container_id = NULL"
check "a backup without the files is saved" 0 "$(send)"
check "but its restore check fails" "1 1" "$(restore /partly lbreal-shop) $(grep -c 'not in this backup' /last)"
settings /named; change "database_name = 'postgres'"
check "a database called postgres is saved" 0 "$(send)"
check "and restores exactly" 0 "$(restore /named lbreal-shop)"
change "database_name = 'shop', storage_container_id = '$files'"

# Over SSH, with a key that can only add backups. ssh:// takes a port as well.
ssh-keygen -qt ed25519 -N '' -f /sender && ssh-keygen -qt ed25519 -N '' -f /hostkey
mkdir -p /remote /root/.ssh
echo "restrict,command=\"/offsite/receive.sh /remote\" $(cat /sender.pub)" >/root/.ssh/authorized_keys
chmod 700 /root /root/.ssh && chmod 600 /root/.ssh/authorized_keys
passwd -u root >/dev/null 2>&1 || sed -i 's/^root:[^:]*:/root:*:/' /etc/shadow
"$(command -v sshd)" -p 22022 -h /hostkey -o ListenAddress=127.0.0.1 -o StrictModes=no
echo "[127.0.0.1]:22022 $(cut -d' ' -f1,2 /hostkey.pub)" >/known
settings /store
{ echo 'DESTINATION=ssh:ssh://root@127.0.0.1:22022'; echo 'SSH_KEY=/sender'; echo 'SSH_KNOWN_HOSTS=/known'; } >>/conf
check "backups go over SSH" 0 "$(send)"
check "and restore" 0 "$(restore /remote lbreal-shop)"
remote() { ssh -i /sender -o BatchMode=yes -o UserKnownHostsFile=/known ssh://root@127.0.0.1:22022 "$@" </dev/null 2>&1; }
check "the sending key cannot read or delete them" "refused refused" "$(remote "cat /remote/*") $(remote "rm -rf /remote")"
echo "[127.0.0.1]:22022 $(cut -d' ' -f1,2 /sender.pub)" >/known
check "nothing is sent to a server with another identity" 1 "$(send)"

docker exec lbreal-pg psql -XAtq -U litebase -d litebase_meta -c "UPDATE litebase.projects SET updated_at = now() WHERE name = 'lbreal-shop'" >/dev/null
ONLY_TEST=$(docker exec lbreal-pg psql -XAtq -U litebase -d litebase_meta -c "BEGIN; SET LOCAL session_replication_role = replica; UPDATE litebase.projects SET db_system_id = '1' WHERE name = 'lbreal-shop' RETURNING 1; COMMIT" | head -1)
before=$(count '*.lbreal-shop.manifest.age')
settings /store
send >/dev/null
check "a container that now holds another database is not saved" "1 $before" "$ONLY_TEST $(count '*.lbreal-shop.manifest.age')"
check "while the others still are" 3 "$(count '*.LITEBASE.manifest.age')"
exit 0
