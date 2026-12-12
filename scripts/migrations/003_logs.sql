-- LiteBase metadata: the table behind each project's Logs page. Earlier versions
-- read it but never created it. Safe to run more than once. New installations
-- already have it from init-db.sql: keep both definitions the same.
--   psql -v ON_ERROR_STOP=1 -d litebase_meta -f scripts/migrations/003_logs.sql
BEGIN;

CREATE TABLE IF NOT EXISTS litebase.logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES litebase.projects(id) ON DELETE CASCADE,
  level TEXT NOT NULL DEFAULT 'info'
    CHECK (level IN ('debug', 'info', 'warn', 'error')),
  category TEXT NOT NULL
    CHECK (category IN ('auth', 'api', 'system')),
  message TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_logs_project ON litebase.logs(project_id, created_at DESC);

-- Auto-cleanup: keep last 10,000 per project
CREATE OR REPLACE FUNCTION litebase.cleanup_logs()
RETURNS TRIGGER AS $$
BEGIN
  DELETE FROM litebase.logs
  WHERE id IN (
      SELECT id FROM litebase.logs
      WHERE project_id = NEW.project_id
      ORDER BY created_at DESC
      OFFSET 10000
    );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_cleanup_logs ON litebase.logs;
CREATE TRIGGER trg_cleanup_logs
  AFTER INSERT ON litebase.logs
  FOR EACH ROW
  EXECUTE FUNCTION litebase.cleanup_logs();

CREATE TABLE IF NOT EXISTS litebase.schema_migrations(
  version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
INSERT INTO litebase.schema_migrations(version) VALUES('003_logs') ON CONFLICT DO NOTHING;
COMMIT;
