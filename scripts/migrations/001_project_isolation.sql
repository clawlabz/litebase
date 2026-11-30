-- LiteBase metadata: separate database accounts per project, sign-in settings
-- and reliable project creation. Safe to run more than once.
--   psql -v ON_ERROR_STOP=1 -d litebase_meta -f scripts/migrations/001_project_isolation.sql
BEGIN;
CREATE TABLE IF NOT EXISTS litebase.schema_migrations(
  version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE IF NOT EXISTS litebase.global_config(
  key text PRIMARY KEY, value text, updated_at timestamptz NOT NULL DEFAULT now());

-- NULL passwords mark an older project that still uses the shared account.
ALTER TABLE litebase.projects
  ADD COLUMN IF NOT EXISTS gotrue_url text,
  ADD COLUMN IF NOT EXISTS postgrest_url text,
  ADD COLUMN IF NOT EXISTS db_owner_password text,
  ADD COLUMN IF NOT EXISTS db_auth_password text,
  ADD COLUMN IF NOT EXISTS db_rest_password text,
  ADD COLUMN IF NOT EXISTS site_url text,
  ADD COLUMN IF NOT EXISTS auth_providers jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS last_error text;

-- Older versions saved these settings but always started GoTrue with the values
-- below. Record what is really running, so that saving an unrelated setting
-- does not change how an existing product signs people in. Only runs once.
DO $$BEGIN
  IF NOT EXISTS(SELECT 1 FROM litebase.schema_migrations WHERE version='001_project_isolation') THEN
    UPDATE litebase.projects SET auth_autoconfirm=true, auth_enable_signup=true, auth_jwt_expiry=3600
      WHERE db_owner_password IS NULL;
    INSERT INTO litebase.schema_migrations(version) VALUES('001_project_isolation');
  END IF;
END$$;

-- Stops here if two projects already share a port: fix that first.
CREATE UNIQUE INDEX IF NOT EXISTS projects_gotrue_port_key ON litebase.projects(gotrue_port);
CREATE UNIQUE INDEX IF NOT EXISTS projects_postgrest_port_key ON litebase.projects(postgrest_port);
COMMIT;
