#!/usr/bin/env bash
# Runs send.sh every hour with systemd. Run as root on the server with Docker:
#
#   scripts/offsite/install.sh /etc/litebase-backup.conf
#
# Copies the scripts, so later changes in this folder have no effect until this
# runs again. Remove with: systemctl disable --now litebase-backup.timer
set -euo pipefail
config=$(realpath "${1:?usage: install.sh <settings file>}")
name=${2:-litebase-backup}
[[ "$name" =~ ^[a-z][a-z0-9-]*$ ]] || { echo "Not a valid name: $name" >&2; exit 1; }
# It holds the place and key of the backups, and root runs it.
[[ "$(stat -c '%U %a' "$config")" =~ ^root\ [0-7]00$ ]] || { echo "Only root may access $config: chown root and chmod 600 it" >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
target="/usr/local/lib/$name"
install -d -m 755 "$target"
install -m 755 "$here/send.sh" "$here/receive.sh" "$target/"
install -m 644 "$here/fingerprint.sql" "$target/"
cat >"/etc/systemd/system/$name.service" <<S
[Unit]
Description=Encrypted off-server backup of LiteBase projects
After=docker.service network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$target/send.sh $config
Nice=10
IOSchedulingClass=idle
TimeoutStartSec=3h
S
cat >"/etc/systemd/system/$name.timer" <<S
[Unit]
Description=Hourly off-server backup of LiteBase projects

[Timer]
OnCalendar=${SCHEDULE:-hourly}
RandomizedDelaySec=300
Persistent=true

[Install]
WantedBy=timers.target
S
systemctl daemon-reload
systemctl enable --now "$name.timer"
systemctl list-timers "$name.timer" --no-pager
