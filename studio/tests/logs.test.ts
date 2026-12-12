// The Logs page's API on a real PostgreSQL server, with the metadata database
// of a new installation and of one from before the logs table existed.
import { readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

const port = Number(process.env.TEST_PG_PORT ?? 0);
const root = { user: process.env.TEST_PG_USER ?? "", password: process.env.TEST_PG_PASSWORD ?? "" };
const stranger = { user: "lblogs_stranger", password: "stranger-pw" };
const TOKEN = "t".repeat(40);
const PROJECT = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const META = { fresh: "litebase_meta_logs_fresh", upgraded: "litebase_meta_logs_upgraded" };
const read = (file: string) => readFileSync(path.resolve(__dirname, "../../scripts", file), "utf8");

async function sql(database: string, text: string, account = root): Promise<Record<string, unknown>[]> {
  const client = new Client({ host: "127.0.0.1", port, database, ...account });
  await client.connect();
  try {
    return (await client.query(text)).rows as Record<string, unknown>[];
  } finally {
    await client.end();
  }
}

/** Columns, constraints, indexes, triggers and cleanup function of the table. */
const definition = (database: string) => sql(database, `
  SELECT 'column' AS kind, column_name || ' ' || data_type || ' ' || is_nullable || ' ' || COALESCE(column_default, '') AS def
    FROM information_schema.columns WHERE table_schema = 'litebase' AND table_name = 'logs'
  UNION ALL SELECT 'constraint', conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint
    WHERE conrelid = 'litebase.logs'::regclass AND contype <> 'n'
  UNION ALL SELECT 'index', indexdef FROM pg_indexes WHERE schemaname = 'litebase' AND tablename = 'logs'
  UNION ALL SELECT 'trigger', pg_get_triggerdef(oid) FROM pg_trigger
    WHERE tgrelid = 'litebase.logs'::regclass AND NOT tgisinternal
  UNION ALL SELECT 'function', pg_get_functiondef('litebase.cleanup_logs'::regproc)
  ORDER BY 1, 2`);

describe.skipIf(!port)("logs", () => {
  beforeAll(async () => {
    await sql("postgres", `CREATE ROLE ${stranger.user} LOGIN PASSWORD '${stranger.password}'`);
    for (const [kind, database] of Object.entries(META)) {
      await sql("postgres", `CREATE DATABASE ${database}`);
      await sql(database, read("init-db.sql"));
      if (kind === "upgraded") await sql(database, "DROP TABLE litebase.logs; DROP FUNCTION litebase.cleanup_logs");
      await sql(database, read("migrations/001_project_isolation.sql"));
      await sql(database, read("migrations/002_services_and_adoption.sql"));
      await sql(database, `INSERT INTO litebase.projects (id, name, display_name, database_name, jwt_secret, anon_key, service_role_key)
        VALUES ('${PROJECT}','one','One','one','x','x','x'), ('${OTHER}','two','Two','two','x','x','x')`);
    }
  });

  afterAll(async () => {
    for (const database of Object.values(META)) await sql("postgres", `DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await sql("postgres", `DROP ROLE IF EXISTS ${stranger.user}`);
  });

  describe.each(Object.entries(META))("%s metadata database", (kind, database) => {
    let logs: typeof import("@/app/api/studio/projects/[id]/logs/route");
    let stats: typeof import("@/app/api/studio/projects/[id]/logs/stats/route");
    let pool: import("pg").Pool;

    const request = (url = "", body?: unknown) => new Request(`http://studio.test/logs${url}`, {
      headers: { authorization: `Bearer ${TOKEN}` },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    const context = (id = PROJECT) => ({ params: Promise.resolve({ id }) });
    const list = async (query = "", id = PROJECT) => {
      const response = await logs.GET(request(query), context(id));
      const body = await response.json();
      expect(response.status, body.error).toBe(200);
      return body.data as { totalCount: number; logs: { message: string; metadata: unknown }[] };
    };
    const count = async () => {
      const response = await stats.GET(request(), context());
      const body = await response.json();
      expect(response.status, body.error).toBe(200);
      return body.data;
    };

    beforeAll(async () => {
      Object.assign(process.env, {
        PG_HOST: "127.0.0.1", PG_PORT: String(port), PG_USER: root.user, PG_PASSWORD: root.password,
        POSTGRES_DB: database, LITEBASE_API_TOKEN: TOKEN,
      });
      vi.resetModules();
      logs = await import("@/app/api/studio/projects/[id]/logs/route");
      stats = await import("@/app/api/studio/projects/[id]/logs/stats/route");
      pool = (await import("@/lib/db")).metaPool;
      if (kind === "upgraded") {
        // What the Logs page ran into before the migration.
        expect((await logs.GET(request(), context())).status).toBe(500);
      }
      await sql(database, read("migrations/003_logs.sql"));
      await sql(database, read("migrations/003_logs.sql")); // safe to repeat
      await sql(database, read("close-meta.sql"));
    });

    afterAll(async () => {
      await pool.end();
      delete process.env.LITEBASE_API_TOKEN;
    });

    test("the page's requests work without any entries", async () => {
      expect(await list()).toEqual({ logs: [], totalCount: 0 });
      expect(await count()).toMatchObject({ total: 0, recentErrors: 0 });
    });

    test("a saved entry is listed, filtered and counted, for its own project only", async () => {
      for (const body of [
        { level: "error", category: "auth", message: "Sign-in failed", metadata: { status: 401 } },
        { level: "info", category: "api", message: "Request served" },
      ]) expect((await logs.POST(request("", body), context())).status).toBe(201);
      await vi.waitFor(async () => expect((await list()).totalCount).toBe(2)); // saved in the background

      expect((await list("?level=error&category=auth&search=sign-in")).logs)
        .toEqual([expect.objectContaining({ message: "Sign-in failed", metadata: { status: 401 } })]);
      expect(await count()).toMatchObject({ total: 2, recentErrors: 1, byLevel: { error: 1, info: 1 }, byCategory: { auth: 1, api: 1 } });
      expect((await list("", OTHER)).totalCount).toBe(0);
    });

    test("only the newest 10,000 entries of a project are kept", async () => {
      await sql(database, `
        ALTER TABLE litebase.logs DISABLE TRIGGER USER;
        INSERT INTO litebase.logs (project_id, category, message, created_at)
          SELECT '${PROJECT}', 'system', 'old ' || n, now() - interval '1 day' - n * interval '1 second' FROM generate_series(1, 10000) n;
        INSERT INTO litebase.logs (project_id, category, message, created_at) VALUES ('${OTHER}', 'system', 'other', '2020-01-01');
        ALTER TABLE litebase.logs ENABLE TRIGGER USER;
        INSERT INTO litebase.logs (project_id, category, message) VALUES ('${PROJECT}', 'system', 'newest')`);
      expect((await list()).totalCount).toBe(10000);
      expect((await list("?pageSize=1")).logs[0]!.message).toBe("newest");
      expect((await list("?search=old 10000")).totalCount).toBe(0);
      expect((await list("", OTHER)).totalCount).toBe(1);
    });

    test("project accounts and API roles cannot read it", async () => {
      await expect(sql(database, "SELECT 1", stranger)).rejects.toThrow(/permission denied for database/);
      for (const role of ["anon", "authenticated", "service_role", stranger.user]) {
        const [access] = await sql(database, `SELECT has_table_privilege('${role}', 'litebase.logs', 'SELECT, INSERT, UPDATE, DELETE')
          OR has_schema_privilege('${role}', 'litebase', 'USAGE') AS any`);
        expect(access!.any, role).toBe(false);
      }
    });

    test("deleting a project deletes its entries", async () => {
      await sql(database, `DELETE FROM litebase.projects WHERE id = '${OTHER}'`);
      expect(await sql(database, "SELECT DISTINCT project_id FROM litebase.logs")).toEqual([{ project_id: PROJECT }]);
    });
  });

  test("the migration creates the same table as a new installation", async () => {
    const fresh = await definition(META.fresh);
    expect(fresh.length).toBeGreaterThan(10);
    expect(await definition(META.upgraded)).toEqual(fresh);
  });
});
