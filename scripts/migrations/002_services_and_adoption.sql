-- LiteBase metadata: file storage, a public gateway, the Send SMS hook, and
-- projects that LiteBase watches over but did not create ("adopted").
-- Safe to run more than once. Existing projects are not changed.
--   psql -v ON_ERROR_STOP=1 -d litebase_meta -f scripts/migrations/002_services_and_adoption.sql
BEGIN;

ALTER TABLE litebase.projects
  ADD COLUMN IF NOT EXISTS public_url text,
  ADD COLUMN IF NOT EXISTS gateway_port integer,
  ADD COLUMN IF NOT EXISTS gateway_container_id text,
  ADD COLUMN IF NOT EXISTS storage_container_id text,
  ADD COLUMN IF NOT EXISTS db_storage_password text,
  ADD COLUMN IF NOT EXISTS auth_sms_hook jsonb,
  -- Everything below is only set for adopted projects.
  ADD COLUMN IF NOT EXISTS management text NOT NULL DEFAULT 'litebase',
  ADD COLUMN IF NOT EXISTS db_container_id text,
  ADD COLUMN IF NOT EXISTS db_host text,
  ADD COLUMN IF NOT EXISTS db_admin_user text,
  ADD COLUMN IF NOT EXISTS db_admin_password text,
  ADD COLUMN IF NOT EXISTS db_owner_role text,
  -- PostgreSQL's own identifier. It changes if a container starts on another volume.
  ADD COLUMN IF NOT EXISTS db_system_id text;

ALTER TABLE litebase.projects DROP CONSTRAINT IF EXISTS projects_management_check;
ALTER TABLE litebase.projects ADD CONSTRAINT projects_management_check CHECK (
  (management = 'litebase' AND db_host IS NULL AND db_container_id IS NULL)
  OR (management = 'adopted' AND db_host IS NOT NULL AND db_container_id IS NOT NULL
      AND db_admin_user IS NOT NULL AND db_admin_password IS NOT NULL AND db_system_id IS NOT NULL));

CREATE UNIQUE INDEX IF NOT EXISTS projects_gateway_port_key ON litebase.projects(gateway_port);

-- Adopted projects have their own PostgreSQL servers, so two of them may use the
-- same database name.
ALTER TABLE litebase.projects DROP CONSTRAINT IF EXISTS projects_database_name_key;
CREATE UNIQUE INDEX IF NOT EXISTS projects_database_key
  ON litebase.projects(COALESCE(db_host, ''), database_name);

-- The second lock on adopted projects. Studio refuses to pause, delete or change
-- them, and so does this, including for an older Studio that does not know about
-- them. Only releasing a project sets litebase.release_project, for one transaction.
CREATE OR REPLACE FUNCTION litebase.protect_adopted_project() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  editable CONSTANT text[] := ARRAY['display_name', 'updated_at', 'db_size_bytes', 'table_count', 'user_count'];
BEGIN
  IF current_setting('litebase.release_project', true) = OLD.id::text THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_OP = 'UPDATE' AND to_jsonb(OLD) - editable = to_jsonb(NEW) - editable THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Project % was adopted: LiteBase does not pause, delete or change it', OLD.name;
END $$;

DROP TRIGGER IF EXISTS trg_protect_adopted_project ON litebase.projects;
CREATE TRIGGER trg_protect_adopted_project
  BEFORE UPDATE OR DELETE ON litebase.projects
  FOR EACH ROW WHEN (OLD.management = 'adopted')
  EXECUTE FUNCTION litebase.protect_adopted_project();

CREATE TABLE IF NOT EXISTS litebase.schema_migrations(
  version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
INSERT INTO litebase.schema_migrations(version) VALUES('002_services_and_adoption') ON CONFLICT DO NOTHING;
COMMIT;
