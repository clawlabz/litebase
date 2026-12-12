#!/usr/bin/env bash
# Stops accounts from connecting to LiteBase databases they were not given
# access to. Shows the plan by default and changes nothing; --apply makes the change.
#
# PostgreSQL lets every account connect to every database by default. Before
# that is removed, every non-superuser account that can use a database today
# must be listed in KEEP, or it will lose access:
#   KEEP="claw replicator" scripts/harden-isolation.sh --apply
# Connects with the usual PGHOST, PGPORT, PGUSER and PGPASSWORD (an administrator).
set -euo pipefail
META=${LITEBASE_META_DB:-litebase_meta}
KEEP=${KEEP:-}
APPLY=0
case "${1:-}" in
  "") ;;
  --apply) APPLY=1 ;;
  *) echo "usage: [KEEP=\"role ...\"] $0 [--apply]" >&2; exit 2 ;;
esac
q() { psql -XAtq -v ON_ERROR_STOP=1 "$@"; }

dbs=$(q -d "$META" -c "SELECT d.datname FROM pg_database d
  WHERE d.datallowconn AND (d.datname=current_database() OR d.datname IN (SELECT database_name FROM litebase.projects p
      WHERE COALESCE(to_jsonb(p)->>'management','litebase')='litebase'))
    AND EXISTS(SELECT 1 FROM aclexplode(COALESCE(d.datacl,acldefault('d',d.datdba))) a
      WHERE a.grantee=0 AND a.privilege_type='CONNECT') ORDER BY 1")
if [[ -z "$dbs" ]]; then echo "All LiteBase databases are already closed to other accounts."; exit 0; fi

echo "Databases every account can connect to:"
sed 's/^/  /' <<<"$dbs"
echo "Accounts that can sign in and are not superusers:"
logins=$(q -d "$META" -c "SELECT rolname FROM pg_roles WHERE rolcanlogin AND NOT rolsuper ORDER BY 1")
sed 's/^/  /' <<<"$logins"
echo "Connected right now:"
q -d "$META" -c "SELECT '  '||usename||' -> '||datname||' ('||count(*)||')' FROM pg_stat_activity
  WHERE usename IS NOT NULL AND datname IS NOT NULL GROUP BY usename,datname ORDER BY 1"

for role in $KEEP; do
  grep -qxF -- "$role" <<<"$logins" || { echo "KEEP lists an unknown account: $role" >&2; exit 1; }
done
echo
echo "Will keep access to these databases: ${KEEP:-(none)}, plus owners and superusers."
if [[ $APPLY -eq 0 ]]; then
  echo "Nothing was changed. Check the list above, set KEEP, then run again with --apply."
  exit 0
fi

# One transaction, so access is never left half changed.
{
  echo "BEGIN;"
  while IFS= read -r db; do
    for role in $KEEP; do
      q -d "$META" -v db="$db" -v role="$role" <<<"SELECT format('GRANT CONNECT, TEMPORARY ON DATABASE %I TO %I;', :'db', :'role')"
    done
    q -d "$META" -v db="$db" <<<"SELECT format('REVOKE CONNECT, TEMPORARY ON DATABASE %I FROM PUBLIC;', :'db')"
  done <<<"$dbs"
  echo "COMMIT;"
} | q -d "$META"
echo "Done. To undo it for one database: GRANT CONNECT, TEMPORARY ON DATABASE <name> TO PUBLIC;"
