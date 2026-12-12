// Access control. The database is replaced by one that records queries, so a
// refused request can also be shown to have read nothing.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, test, vi } from "vitest";

const db = vi.hoisted(() => ({
  queries: [] as string[],
  project: null as Record<string, unknown> | null,
}));

vi.mock("@/lib/db", () => {
  const run = async (sql: string, values: unknown[] = []) => {
    db.queries.push(sql);
    const wanted = values[0];
    const match =
      db.project && (!wanted || wanted === db.project.id || wanted === db.project.name) &&
      (!sql.includes("AND name = $2") || values[1] === db.project.name);
    const rows = match ? [db.project] : [];
    return { rows, rowCount: rows.length };
  };
  const pool = () => ({ query: async () => ({ rows: [{ cnt: 0, size: "0" }] }), end: async () => {} });
  return {
    query: run,
    queryOne: async (sql: string, values?: unknown[]) => (await run(sql, values)).rows[0] ?? null,
    queryProjectDb: async (_db: unknown, sql: string) => {
      db.queries.push(sql);
      return { rows: [], rowCount: 0 };
    },
    createProjectPool: vi.fn(pool),
    createLocalPool: vi.fn(pool),
    metaPool: { query: run },
    withTransaction: async () => { throw new Error("unexpected transaction"); },
  };
});
vi.mock("@/lib/docker", async (original) => ({
  ...(await original<object>()),
  getContainerStatus: async () => "running",
}));

process.env.STUDIO_PASSWORD = "correct horse battery staple";

const { encodeSession, readSession, SESSION_COOKIE, SESSION_MAX_AGE } = await import("@/lib/session");
const { currentRole } = await import("@/lib/access");
const { createLoginLimiter } = await import("@/lib/login-limit");
const { proxy } = await import("@/proxy");

const DEMO = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const SECRETS = {
  jwt_secret: "SECRET-jwt", service_role_key: "SECRET-service-role-key", anon_key: "SECRET-anon",
  smtp_pass: "SECRET-smtp", db_owner_password: "SECRET-owner", db_auth_password: "SECRET-auth",
  db_rest_password: "SECRET-rest", db_storage_password: "SECRET-storage",
  db_admin_password: "SECRET-admin", auth_sms_hook: { enabled: true, url: "https://a.example", secret: "SECRET-sms" }, auth_providers: { google: { secret: "SECRET-google" } },
  some_future_secret: "SECRET-future",
};

const request = (cookie?: string, init: RequestInit = {}) =>
  new Request("http://studio.test/api", {
    ...init,
    headers: { ...(cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {}), ...init.headers },
  });
const context = (id = DEMO) =>
  ({ params: Promise.resolve({ id, tableName: "t", userId: "u", type: "recovery", queryId: "q" }) });

const apiRoot = path.resolve(__dirname, "../src/app/api");
const routeFiles = (readdirSync(apiRoot, { recursive: true }) as string[])
  .filter((f) => f.endsWith("route.ts")).map((f) => f.split(path.sep).join("/")).sort();
// Every route that may be used without signing in, with the reason.
const PUBLIC = new Set([
  "auth/login/route.ts", // signs people in
  "auth/logout/route.ts", // only clears the caller's own cookie
  "public/email-templates/[id]/[type]/route.ts", // read by GoTrue, contains no secrets
]);

beforeEach(() => {
  db.queries.length = 0;
  db.project = {
    management: "litebase", public_url: null, gateway_port: null,
    id: DEMO, name: "demo-app", display_name: "Demo", database_name: "litebase_demo_app",
    gotrue_port: 9900, postgrest_port: 3100, gotrue_url: null, postgrest_url: null,
    gotrue_container_id: "a", postgrest_container_id: "b", status: "active",
    created_at: "", updated_at: "", ...SECRETS,
  };
  delete process.env.LITEBASE_API_TOKEN;
});

describe("sessions", () => {
  test("only a signed, unexpired session has a role", () => {
    const now = 1_800_000_000;
    const admin = encodeSession("admin", now);
    expect(readSession(admin, now)).toBe("admin");
    expect(readSession(encodeSession("viewer", now), now)).toBe("viewer");
    expect(readSession(admin, now + SESSION_MAX_AGE)).toBeNull();

    const forged = Buffer.from(JSON.stringify({ role: "admin", exp: now + 999 })).toString("base64url");
    const signature = admin.split(".")[1];
    for (const bad of [undefined, "", "x", "x.y", forged, `${forged}.${signature}`, `${forged}.`, `${admin}.x`, `${admin}0`]) {
      expect(readSession(bad, now), String(bad)).toBeNull();
    }
  });

  test("without a Studio password, nothing is accepted", () => {
    const session = encodeSession("admin");
    const saved = process.env.STUDIO_PASSWORD;
    process.env.STUDIO_PASSWORD = "";
    try {
      expect(readSession(session)).toBeNull();
      expect(() => encodeSession("admin")).toThrow();
    } finally {
      process.env.STUDIO_PASSWORD = saved;
    }
  });

  test("API tokens must be long and exact, and a wrong one never falls back to the cookie", () => {
    const token = "t".repeat(40);
    const bearer = (value: string, cookie?: string) =>
      currentRole(request(cookie, { headers: { authorization: value } }));
    expect(bearer(`Bearer ${token}`)).toBeNull();
    process.env.LITEBASE_API_TOKEN = token;
    expect(bearer(`Bearer ${token}`)).toBe("admin");
    expect(bearer(`Bearer ${token}x`)).toBeNull();
    expect(bearer("Bearer ", encodeSession("admin"))).toBeNull();
    process.env.LITEBASE_API_TOKEN = "short";
    expect(bearer("Bearer short")).toBeNull();
  });

  test("password guessing is limited per client and in total", () => {
    const limiter = createLoginLimiter();
    for (let i = 0; i < 10; i++) expect(limiter.allow("a", 1)).toBe(true);
    expect(limiter.allow("a", 1)).toBe(false);
    expect(limiter.allow("b", 1)).toBe(true);
    expect(limiter.allow("a", 1 + 15 * 60 * 1000)).toBe(true);

    const many = createLoginLimiter();
    let allowed = 0;
    for (let i = 0; i < 500; i++) if (many.allow(`client-${i}`, 1)) allowed++;
    expect(allowed).toBe(100);
  });

  test("the page guard checks the signature, not just that a cookie exists", () => {
    const visit = (cookie: string) =>
      proxy(new NextRequest("http://studio.test/project/x", { headers: { cookie: `${SESSION_COOKIE}=${cookie}` } }));
    expect(visit("anything").headers.get("location")).toBe("http://studio.test/login");
    expect(visit(encodeSession("viewer")).headers.get("location")).toBeNull();
  });
});

describe("every API route", () => {
  test("there are routes to check, and the public list is current", () => {
    expect(routeFiles.length).toBeGreaterThan(30);
    for (const file of PUBLIC) expect(routeFiles).toContain(file);
  });

  for (const file of routeFiles.filter((f) => !PUBLIC.has(f))) {
    test(file, async () => {
      const source = readFileSync(path.join(apiRoot, file), "utf8");
      expect(source).not.toMatch(/export (async )?function (GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/);

      const route = (await import(path.join(apiRoot, file))) as Record<string, (r: Request, c: unknown) => Promise<Response>>;
      const methods = ["GET", "POST", "PUT", "PATCH", "DELETE"].filter((m) => route[m]);
      expect(methods.length).toBeGreaterThan(0);

      for (const method of methods) {
        db.queries.length = 0;
        const body = method === "GET" ? undefined : "{}";
        for (const cookie of [undefined, "forged", "forged.value"]) {
          const response = await route[method]!(request(cookie, { method, body }), context());
          expect(response.status, `${method} with cookie ${cookie}`).toBe(401);
        }
        expect(db.queries, `${method} read the database before checking access`).toEqual([]);

        if (method !== "GET") {
          const response = await route[method]!(request(encodeSession("viewer"), { method, body }), context());
          expect(response.status, `${method} as the demo account`).toBe(403);
          expect(db.queries).toEqual([]);
        } else if (file.includes("[id]")) {
          const response = await route.GET!(request(encodeSession("viewer")), context(OTHER));
          expect([403, 404], "GET another project as the demo account").toContain(response.status);
        }
      }
    });
  }

  test("no answer to the demo account contains a secret", async () => {
    let answered = 0;
    for (const file of routeFiles.filter((f) => !PUBLIC.has(f))) {
      const route = (await import(path.join(apiRoot, file))) as Record<string, (r: Request, c: unknown) => Promise<Response>>;
      if (!route.GET) continue;
      const response = await route.GET(request(encodeSession("viewer")), context());
      expect(await response.text(), file).not.toContain("SECRET");
      if (response.ok) answered++;
    }
    expect(answered).toBeGreaterThan(3);
  });

  test("project lists and details hide secrets from administrators too, and SQL is administrators only", async () => {
    const admin = encodeSession("admin");
    const list = await import("@/app/api/studio/projects/route");
    const detail = await import("@/app/api/studio/projects/[id]/route");
    for (const response of [await list.GET(request(admin)), await detail.GET(request(admin), context())]) {
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).toContain("Demo");
      expect(text).not.toContain("SECRET");
    }

    const { createProjectPool } = await import("@/lib/db");
    vi.mocked(createProjectPool).mockClear();
    const { POST } = await import("@/app/api/studio/projects/[id]/sql/route");
    for (const sql of ["SELECT 1; DELETE FROM t", "WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d", "EXPLAIN ANALYZE DELETE FROM t", "SELECT 1"]) {
      const body = JSON.stringify({ sql });
      expect((await POST(request(encodeSession("viewer"), { method: "POST", body }), context())).status).toBe(403);
    }
    expect(createProjectPool).not.toHaveBeenCalled();
    await POST(request(admin, { method: "POST", body: JSON.stringify({ sql: "SELECT 1" }) }), context());
    expect(createProjectPool).toHaveBeenCalledWith(expect.objectContaining({ database_name: "litebase_demo_app" }), {
      user: "lb_demo_app_owner", password: "SECRET-owner",
    });
  });
});
