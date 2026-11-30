-- New installations only: nobody but the administrator can connect to the
-- metadata database, which holds every project's keys. For an existing
-- installation use scripts/harden-isolation.sh, which shows the plan first.
DO $$
BEGIN
  EXECUTE format('REVOKE CONNECT, TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
END
$$;
