# Backups

| Script | Use it for |
| --- | --- |
| `scripts/offsite/` | PostgreSQL in Docker. Saves every project, including adopted ones and files, to another server. Described here. |
| `scripts/backup.sh` | Any PostgreSQL server you can reach with `psql`. Databases of LiteBase's own server only, saved to a folder. See [DEPLOYMENT.md](DEPLOYMENT.md). |

`scripts/offsite/send.sh` runs every hour on the Docker server. For each project
it saves the database and accounts, the files, and the configuration files you
list. Everything is encrypted with [age](https://age-encryption.org) before it
leaves. The server only has the public key, so it cannot read its own backups.

## 1. The key

Create it on a private computer, and keep a second copy somewhere safe. **Without
it, the backups are useless.**

```bash
age-keygen -o litebase-backup-key.txt
```

## 2. The receiving server

Use another machine, ideally at another provider. It needs `bash` and GNU
coreutils. Create a separate user, copy `scripts/offsite/receive.sh` to a place that
only root can change, and allow the sending server's SSH key to do one thing:

```
restrict,command="/opt/litebase-backup/receive.sh /srv/litebase-backups" ssh-ed25519 AAAA...
```

That key can only add new, encrypted files. Someone who breaks into the sending
server cannot read, replace or delete a backup. They can still send a false one, dated
up to 4 hours back. It can become the one that is kept for that day, so after a break-in
copy the backups elsewhere within 3 days. New files are
refused when less than 2 GB are free (`MIN_FREE_GB`), so a stolen key can stop new
backups but not fill the disk.

Every backup is kept for 3 days, then one a day for 30 days, together with the
archives of files and configuration it needs. To change this, put `KEEP_ALL_DAYS`
or `KEEP_DAYS` in the command: `command="KEEP_DAYS=90 /opt/..."`.

A sender that is switched off cannot raise an alarm. So let this server check, from a
timer that tells you when the command fails:

```bash
/opt/litebase-backup/receive.sh --check /srv/litebase-backups 3
```

## 3. The sending server

Install `age`, then write `/etc/litebase-backup.conf`, owned by root with mode 600:

```bash
META_CONTAINER=litebase-postgres-1        # the container of LiteBase's own PostgreSQL
AGE_RECIPIENT=age1...                     # the public key
DESTINATION=ssh:litebase-backup@backup.example.com
SSH_KEY=/root/.ssh/litebase-backup
SSH_KNOWN_HOSTS=/root/.ssh/litebase-backup-hosts   # ssh-keyscan; compare it with the server's own key
ALERT_COMMAND=/usr/local/bin/send-alert   # gets the message as its argument

# What a restored database needs to work again. "LITEBASE" is LiteBase itself.
CONFIG_PATHS[LITEBASE]="/opt/litebase/.env /opt/litebase/docker-compose.yml"
CONFIG_PATHS[my-shop]="/opt/shop/.env /opt/shop/compose.yml"
```

Optional: `ONLY` and `SKIP` (names separated by spaces), `FILES_EVERY_HOURS` (24),
`META_DB` (`litebase_meta`), `STATE_DIR` and `NAME` (shown in alerts). Then run it
once, and turn on the timer:

```bash
sudo scripts/offsite/send.sh /etc/litebase-backup.conf
sudo scripts/offsite/install.sh /etc/litebase-backup.conf
```

One project's failure does not stop the others. After 3 failures in a row you get
an alert, then one a day, and one when it works again. If an adopted project's
container suddenly holds another database, it is not saved under the old name.

A backup never waits more than 5 seconds for a table that is being changed. It then
counts as failed, and the next one runs an hour later.

## 4. Check that backups restore

On a private computer with Docker, `age` and the private key, copy the backups over and run:

```bash
AGE_IDENTITY=litebase-backup-key.txt scripts/offsite/check-restore.sh ./backups my-shop
AGE_IDENTITY=litebase-backup-key.txt scripts/offsite/check-restore.sh ./backups LITEBASE
```

This restores into a temporary container without any network. It then compares the
number of rows in every table, and every permission, policy, function, trigger,
index and account, with what the original had at that moment. It also checks that
every file the database lists is in the archive. Do this after setting backups up, after
every upgrade, and at least once a month. `AGE_IDENTITY=<(command)` reads the key
from a password manager instead of a file.

## Restoring for real

`KEEP=1` leaves the checked copy running, so you can look at it or copy single
rows out of it. To replace a whole project, start an empty PostgreSQL server of the
same version, then restore `globals.sql`, each `db-*.dump` with
`pg_restore --create -d template1`, and the files into the storage container's folder, in that
order. `age -d -i key.txt <file>` decrypts each part. A database
called `postgres` already exists on a new server: drop the empty one first. Practise this before you need it.

## Limits

- Files are saved once a day, and only if something changed. Up to a day of new
  files can be lost, although the database already lists them. Use
  `FILES_EVERY_HOURS=1` to save them more often: each archive holds all files.
- Files that storage keeps in S3 are not included.
- There is no point-in-time recovery: up to an hour of data can be lost.
- Counting every row every hour takes time on very large tables.
