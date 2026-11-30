// Projects on a real PostgreSQL server, with Docker replaced by an in-memory one.
// Uses a throwaway server only:
//   TEST_PG_PORT=55440 TEST_PG_USER=... TEST_PG_PASSWORD=... npx vitest run
import { readFileSync } from "node:fs";
import path from "node:path";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

const port = Number(process.env.TEST_PG_PORT ?? 0);
const root = { user: process.env.TEST_PG_USER ?? "", password: process.env.TEST_PG_PASSWORD ?? "" };
const META = "litebase_meta_test";

interface FakeContainer {
  id: string;
  name: string;
  spec: Record<string, unknown> & { Image: string; Env: string[]; HostConfig: Record<string, unknown>; Labels?: Record<string, string> };
  running: boolean;
  restarts: number;
  networks: Record<string, { Aliases?: string[] }>;
}

const docker = vi.hoisted(() => ({
  containers: new Map<string, unknown>(),
  nextId: 1,
  pulled: [] as string[],
  networks: ["litebase"],
  // Return true to make a container stop right after it starts.
  crashes: (_spec: unknown): boolean => false,
  failRemove: false,
  // What GoTrue does when it starts. Replaced below.
  migrate: async (_env: string[]): Promise<void> => {},
}));
const containers = docker.containers as Map<string, FakeContainer>;

vi.mock("dockerode", () => {
  const missing = () => Object.assign(new Error("no such container"), { statusCode: 404 });
  const find = (ref: string) => {
    const c = containers.get(ref) ?? [...containers.values()].find((x) => x.name === ref);
    if (!c) throw missing();
    return c;
  };
  const handle = (ref: string) => ({
    get id() { return ref; },
    async inspect() {
      const c = find(ref);
      return {
        Id: c.id, State: { Running: c.running }, RestartCount: c.restarts, Config: c.spec,
        HostConfig: c.spec.HostConfig, NetworkSettings: { Networks: c.networks },
      };
    },
    async start() {
      const c = find(ref);
      if (c.running) throw Object.assign(new Error("already started"), { statusCode: 304 });
      c.running = !docker.crashes(c.spec);
      if (c.running && c.spec.Image.startsWith("supabase/gotrue")) await docker.migrate(c.spec.Env);
    },
    async stop() {
      const c = find(ref);
      if (!c.running) throw Object.assign(new Error("already stopped"), { statusCode: 304 });
      c.running = false;
    },
    async rename({ name }: { name: string }) { find(ref).name = name; },
    async remove() {
      if (docker.failRemove) throw Object.assign(new Error("docker is unavailable"), { statusCode: 500 });
      containers.delete(find(ref).id);
    },
  });
  return {
    default: class {
      modem = { followProgress: (_s: unknown, done: (e: null) => void) => done(null) };
      getContainer(ref: string) { return handle(ref); }
      getImage(image: string) {
        return { inspect: async () => { if (!docker.pulled.includes(image)) throw missing(); } };
      }
      async pull(image: string) { docker.pulled.push(image); return {}; }
      async listNetworks() { return docker.networks.map((Name) => ({ Name })); }
      async createNetwork({ Name }: { Name: string }) { docker.networks.push(Name); }
      getNetwork(network: string) {
        return {
          connect: async (o: { Container: string; EndpointConfig?: { Aliases?: string[] } }) => {
            find(o.Container).networks[network] = { Aliases: o.EndpointConfig?.Aliases };
          },
        };
      }
      async createContainer({ name, ...spec }: FakeContainer["spec"] & { name: string }) {
        if ([...containers.values()].some((c) => c.name === name)) {
          throw Object.assign(new Error("name in use"), { statusCode: 409 });
        }
        const id = `id-${docker.nextId++}`;
        const main = String(spec.HostConfig.NetworkMode);
        containers.set(id, { id, name, spec: spec as FakeContainer["spec"], running: false, restarts: 0, networks: { [main]: {} } });
        return handle(id);
      }
    },
  };
});

const connect = async (database: string, account = root) => {
  const client = new Client({ host: "127.0.0.1", port, database, ...account });
  await client.connect();
  return client;
};
async function once(database: string, account: typeof root, sql: string): Promise<Record<string, unknown>[]> {
  const client = await connect(database, account);
  try {
    return (await client.query(sql)).rows as Record<string, unknown>[];
  } finally {
    await client.end();
  }
}
const read = (file: string) => readFileSync(path.resolve(__dirname, "../../scripts", file), "utf8");
/** Like GoTrue: uses its own account, from its own settings, to create what it needs. */
const gotrueMigrations = async (env: string[]) => {
  const url = new URL(env.find((l) => l.startsWith("GOTRUE_DB_DATABASE_URL="))!.split("=").slice(1).join("="));
  await once(url.pathname.slice(1), { user: url.username, password: decodeURIComponent(url.password) }, `
    CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY, email text);
    ALTER TABLE auth.users ENABLE ROW LEVEL SECURITY;
    GRANT SELECT ON auth.users TO postgres WITH GRANT OPTION;
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
      $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid $$`);
};
const named = (name: string) => [...containers.values()].find((c) => c.name === name);
const envOf = (name: string) =>
  Object.fromEntries(named(name)!.spec.Env.map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));

const ADMINS = {
  superuser: root,
  // A common setup: may create databases and accounts, but is not a superuser.
  "limited administrator": { user: "lb_limited_admin", password: "limited-pw" },
};

describe.skipIf(!port).each(Object.entries(ADMINS))("as a %s", (_label, admin) => {
  type Projects = typeof import("@/lib/projects");
  let projects: Projects;
  let settings: typeof import("@/lib/auth-settings");
  let meta: Pool;

  const input = (name: string) =>
    ({ name, displayName: name, gotrueUrl: "https://auth.example.com", postgrestUrl: null, siteUrl: "https://app.example.com" });
  const row = async (name: string) =>
    (await meta.query("SELECT * FROM litebase.projects WHERE name = $1", [name])).rows[0];
  const leftovers = async (name: string) => {
    const base = name.replace(/-/g, "_");
    return Number((await meta.query(
      "SELECT (SELECT count(*) FROM pg_database WHERE datname = $1) + (SELECT count(*) FROM pg_roles WHERE rolname LIKE $2) AS n",
      [`litebase_${base}`, `lb_${base}_%`],
    )).rows[0].n);
  };

  beforeAll(async () => {
    if (admin !== root) {
      await once("postgres", root, `
        DROP ROLE IF EXISTS anon, authenticated, service_role, supabase_auth_admin;
        CREATE ROLE ${admin.user} LOGIN CREATEDB CREATEROLE BYPASSRLS PASSWORD '${admin.password}'`);
    }
    await once("postgres", admin, `CREATE DATABASE ${META}`);
    const setup = await connect(META, admin);
    await setup.query(read("init-db.sql"));
    await setup.query(read("migrations/001_project_isolation.sql"));
    await setup.query(read("migrations/001_project_isolation.sql")); // safe to repeat
    await setup.query(read("close-meta.sql"));
    await setup.end();

    Object.assign(process.env, {
      PG_HOST: "127.0.0.1", PG_PORT: String(port), PG_USER: admin.user, PG_PASSWORD: admin.password,
      POSTGRES_DB: META, LITEBASE_START_CHECK_MS: "1",
      LITEBASE_GOTRUE_NETWORKS: "coolify", LITEBASE_TEMPLATE_BASE_URL: "http://studio:3000",
    });
    vi.resetModules();
    projects = await import("@/lib/projects");
    settings = await import("@/lib/auth-settings");
    meta = (await import("@/lib/db")).metaPool;
  });

  beforeEach(() => {
    docker.crashes = () => false;
    docker.failRemove = false;
    docker.migrate = gotrueMigrations;
  });

  afterAll(async () => {
    docker.failRemove = false;
    for (const p of (await meta.query("SELECT * FROM litebase.projects")).rows) await projects.deleteProject(p);
    containers.clear();
    await meta.end();
    await once("postgres", root, `DROP DATABASE ${META} WITH (FORCE)`);
  });

  test("a project's accounts work, and reach nothing outside the project", async () => {
    const [a, b] = [await projects.createProject(input("iso-a")), await projects.createProject(input("iso-b"))];
    expect([a.status, b.status]).toEqual(["active", "active"]);
    expect(new Set([a.gotrue_port, b.gotrue_port, a.postgrest_port, b.postgrest_port]).size).toBe(4);

    const owner = projects.ownerAccount(a)!;
    const auth = { user: "lb_iso_a_auth", password: a.db_auth_password! };
    const rest = { user: "lb_iso_a_rest", password: a.db_rest_password! };

    for (const account of [owner, auth, rest]) {
      await once(a.database_name, account, "SELECT 1");
      for (const other of [b.database_name, META]) {
        await expect(once(other, account, "SELECT 1"), `${account.user} -> ${other}`).rejects.toThrow(/permission denied for database/);
      }
      const [flags] = await once(a.database_name, account,
        "SELECT rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls OR rolreplication AS powerful FROM pg_roles WHERE rolname = current_user");
      expect(flags!.powerful).toBe(false);
      await expect(once(a.database_name, account, "CREATE ROLE intruder")).rejects.toThrow(/permission denied/);
      await expect(once(a.database_name, account, "CREATE DATABASE intruder")).rejects.toThrow(/permission denied/);
      await expect(once(a.database_name, account, "SELECT pg_read_file('/etc/hosts')")).rejects.toThrow(/permission denied/);
      await expect(once(a.database_name, account, "SET ROLE postgres")).rejects.toThrow(/permission denied/);
    }

    // The app can build its own schema and refer to users, but not read them.
    await once(a.database_name, owner, `
      CREATE TABLE public.notes (id int PRIMARY KEY, user_id uuid REFERENCES auth.users(id), body text);
      ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;
      CREATE POLICY mine ON public.notes USING (user_id = auth.uid());
      CREATE SCHEMA app; CREATE TABLE app.private (id int);
      INSERT INTO public.notes VALUES (1, NULL, 'x')`);
    await expect(once(a.database_name, owner, "SELECT email FROM auth.users")).rejects.toThrow(/permission denied/);
    await expect(once(a.database_name, owner, "SET ROLE service_role")).rejects.toThrow(/permission denied/);

    // GoTrue owns its tables, so it can update them, and cannot read the app's.
    await once(a.database_name, auth, `
      ALTER TABLE auth.users ADD COLUMN migration_check int;
      CREATE TABLE auth.new_table (id int);
      INSERT INTO auth.users (id, email) VALUES (gen_random_uuid(), 'a@example.com')`);
    await expect(once(a.database_name, auth, "SELECT * FROM public.notes")).rejects.toThrow(/permission denied/);

    // PostgREST does nothing until it switches role, and row-level security applies.
    await expect(once(a.database_name, rest, "SELECT * FROM public.notes")).rejects.toThrow(/permission denied/);
    const restClient = await connect(a.database_name, rest);
    await restClient.query("SET ROLE anon");
    expect((await restClient.query("SELECT * FROM public.notes")).rowCount).toBe(0);
    await restClient.query("RESET ROLE; SET ROLE service_role");
    expect((await restClient.query("SELECT * FROM public.notes")).rowCount).toBe(1);
    await expect(restClient.query("SELECT * FROM app.private")).rejects.toThrow(/permission denied/);
    await restClient.end();

    // Studio can still manage users and the app's tables.
    const { queryProjectDb } = await import("@/lib/db");
    expect((await queryProjectDb(a.database_name, "SELECT email FROM auth.users")).rows).toEqual([{ email: "a@example.com" }]);
    expect((await queryProjectDb(a.database_name, "SELECT * FROM public.notes")).rowCount).toBe(1);
  });

  test("services use their own accounts, stay private, and require email verification", async () => {
    const gotrue = named("litebase-gotrue-iso-a")!;
    const rest = named("litebase-postgrest-iso-a")!;
    expect(gotrue.networks).toHaveProperty("coolify");
    expect(rest.networks).not.toHaveProperty("coolify");
    for (const c of [gotrue, rest]) {
      const bindings = Object.values(c.spec.HostConfig.PortBindings as Record<string, { HostIp: string }[]>);
      expect(bindings.flat().map((x) => x.HostIp)).toEqual(["127.0.0.1"]);
      expect(c.spec.Image).not.toMatch(/latest$|^[^:]+$/);
      expect(c.spec.Env.join("\n")).not.toContain(admin.password);
      expect(docker.pulled).toContain(c.spec.Image);
    }
    expect(envOf("litebase-gotrue-iso-a")).toMatchObject({
      GOTRUE_MAILER_AUTOCONFIRM: "false", GOTRUE_DISABLE_SIGNUP: "false",
      GOTRUE_SITE_URL: "https://app.example.com", API_EXTERNAL_URL: "https://auth.example.com",
      GOTRUE_MAILER_OTP_LENGTH: "6",
    });
    const url = new URL(envOf("litebase-gotrue-iso-a").GOTRUE_DB_DATABASE_URL!);
    await once(url.pathname.slice(1), { user: url.username, password: url.password }, "SELECT count(*) FROM auth.users");
  });

  test("a failed start removes everything, and the same name works afterwards", async () => {
    for (const image of ["gotrue", "postgrest"]) {
      docker.crashes = (spec) => (spec as { Image: string }).Image.includes(image);
      await expect(projects.createProject(input("fragile-app"))).rejects.toThrow(/not created, and everything was removed/);
      expect(await row("fragile-app")).toBeUndefined();
      expect(await leftovers("fragile-app")).toBe(0);
      expect([...containers.values()].filter((c) => c.name.includes("fragile"))).toEqual([]);
    }
    docker.crashes = () => false;
    expect((await projects.createProject(input("fragile-app"))).status).toBe("active");
  });

  test("a project without GoTrue's tables is not created", async () => {
    docker.migrate = async () => {};
    await expect(projects.createProject(input("no-tables"))).rejects.toThrow(/did not create its tables/);
    expect(await leftovers("no-tables")).toBe(0);
    expect(named("litebase-gotrue-no-tables")).toBeUndefined();
    expect(await row("no-tables")).toBeUndefined();
  });

  test("a failed cleanup is shown as an error, and deleting can be tried again", async () => {
    docker.crashes = () => true;
    docker.failRemove = true;
    await expect(projects.createProject(input("stuck-app"))).rejects.toThrow(/could not be removed/);
    expect((await row("stuck-app")).status).toBe("error");
    expect((await row("stuck-app")).last_error).toMatch(/docker is unavailable/);
    await expect(projects.deleteProject(await row("stuck-app"))).rejects.toThrow(/not fully deleted/);
    expect(await leftovers("stuck-app")).toBe(4);

    docker.failRemove = false;
    await projects.deleteProject(await row("stuck-app"));
    expect(await row("stuck-app")).toBeUndefined();
    expect(await leftovers("stuck-app")).toBe(0);
  });

  test("nothing that already exists is reused or removed", async () => {
    await once("postgres", root, "CREATE ROLE lb_taken_app_owner");
    await expect(projects.createProject(input("taken-app"))).rejects.toThrow(/already exists/);
    expect(await leftovers("taken-app")).toBe(1);
    await once("postgres", root, "DROP ROLE lb_taken_app_owner");

    containers.set("foreign", { id: "foreign", name: "litebase-gotrue-other-app", spec: { Image: "x:1", Env: [], HostConfig: {} }, running: true, restarts: 0, networks: {} });
    await expect(projects.createProject(input("other-app"))).rejects.toThrow(/already exists/);
    expect(containers.has("foreign")).toBe(true);
    containers.delete("foreign");
  });

  test("a port is never given to two projects, even after a deletion or at the same time", async () => {
    await projects.deleteProject(await row("iso-a"));
    expect(await leftovers("iso-a")).toBe(0);
    const made = await Promise.all(["par-a", "par-b", "par-c"].map((n) => projects.createProject(input(n))));
    expect(made.every((p) => p.status === "active")).toBe(true);
    const all = (await meta.query("SELECT gotrue_port, postgrest_port FROM litebase.projects")).rows;
    expect(new Set(all.flatMap((p) => [p.gotrue_port, p.postgrest_port])).size).toBe(all.length * 2);

    const same = await Promise.allSettled([1, 2].map(() => projects.createProject(input("twice-app"))));
    expect(same.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await row("twice-app")).status).toBe("active");
  });

  test("a project is not created while other LiteBase databases are open to everyone", async () => {
    const { database_name: db } = await row("iso-b");
    await once(db, root, `GRANT CONNECT ON DATABASE ${db} TO PUBLIC`);
    await expect(projects.createProject(input("late-app"))).rejects.toThrow(new RegExp(`${db}.*harden-isolation`));
    expect(await leftovers("late-app")).toBe(0);
    await once(db, root, `REVOKE CONNECT ON DATABASE ${db} FROM PUBLIC`);
  });

  test("new settings replace only GoTrue and keep what was set by hand", async () => {
    const id = (await row("iso-b")).id as string;
    const name = "litebase-gotrue-iso-b";
    const before = named(name)!;
    before.spec.Env.push("GOTRUE_RATE_LIMIT_EMAIL_SENT=7", "GOTRUE_EXTERNAL_GOOGLE_SECRET=set-by-hand");
    before.spec.Image = "supabase/gotrue:pinned-by-hand";
    before.spec.Labels = { "traefik.enable": "true" };
    before.networks["by-hand"] = { Aliases: ["auth"] };
    const restId = named("litebase-postgrest-iso-b")!.id;
    const set = (sql: string) => async () => { await meta.query(`UPDATE litebase.projects SET ${sql} WHERE id = $1`, [id]); };

    expect(await settings.saveAndApply(id, set("auth_enable_signup = false"), set("auth_enable_signup = true"))).toBe(true);
    const after = named(name)!;
    expect(after.id).not.toBe(before.id);
    expect(after.running).toBe(true);
    expect((await row("iso-b")).gotrue_container_id).toBe(after.id);
    expect(envOf(name)).toMatchObject({
      GOTRUE_DISABLE_SIGNUP: "true", GOTRUE_RATE_LIMIT_EMAIL_SENT: "7", GOTRUE_EXTERNAL_GOOGLE_SECRET: "set-by-hand",
    });
    expect(after.spec.Env.filter((l) => l.startsWith("GOTRUE_DISABLE_SIGNUP="))).toHaveLength(1);
    expect(after.spec.Image).toBe("supabase/gotrue:pinned-by-hand");
    expect(after.spec.Labels).toEqual({ "traefik.enable": "true" });
    expect(after.networks["by-hand"]).toEqual({ Aliases: ["auth"] });
    expect(named("litebase-postgrest-iso-b")!.id).toBe(restId);
    expect(named(`${name}-previous`)).toBeUndefined();

    // Saving the same value changes nothing.
    expect(await settings.saveAndApply(id, set("auth_enable_signup = false"), async () => {})).toBe(false);

    // A setting GoTrue cannot start with is undone, and the old service keeps running.
    docker.crashes = (spec) => (spec as { Env: string[] }).Env.includes("GOTRUE_JWT_EXP=60");
    await expect(settings.saveAndApply(id, set("auth_jwt_expiry = 60"), set("auth_jwt_expiry = 3600"))).rejects.toThrow(/was undone/);
    expect(named(name)!.id).toBe(after.id);
    expect(named(name)!.running).toBe(true);
    expect((await row("iso-b")).auth_jwt_expiry).toBe(3600);
    expect(named(`${name}-previous`)).toBeUndefined();
  });

  test("Studio's mail server is used for new projects only, unless one is saved", async () => {
    vi.stubEnv("SMTP_HOST", "mail.example.com");
    vi.stubEnv("SMTP_PORT", "");
    vi.stubEnv("SMTP_FROM", "hello@example.com");
    try {
      await projects.createProject(input("mail-a"));
      expect(envOf("litebase-gotrue-mail-a")).toMatchObject({
        GOTRUE_SMTP_HOST: "mail.example.com", GOTRUE_SMTP_PORT: "587", GOTRUE_SMTP_ADMIN_EMAIL: "hello@example.com",
      });

      // A saved server replaces all of it, so the two are never mixed.
      await meta.query("INSERT INTO litebase.global_config (key, value) VALUES ('smtp_host', 'saved.example.com')");
      await projects.createProject(input("mail-b"));
      const saved = envOf("litebase-gotrue-mail-b");
      expect(saved.GOTRUE_SMTP_HOST).toBe("saved.example.com");
      expect(saved).not.toHaveProperty("GOTRUE_SMTP_ADMIN_EMAIL");
      await meta.query("DELETE FROM litebase.global_config WHERE key = 'smtp_host'");

      // Saving a setting never changes an existing project's mail server.
      const id = (await row("iso-b")).id as string;
      named("litebase-gotrue-iso-b")!.spec.Env.push("GOTRUE_SMTP_HOST=set-by-hand");
      const set = (seconds: number) => async () => {
        await meta.query("UPDATE litebase.projects SET auth_jwt_expiry = $2 WHERE id = $1", [id, seconds]);
      };
      expect(await settings.saveAndApply(id, set(1800), set(3600))).toBe(true);
      expect(envOf("litebase-gotrue-iso-b").GOTRUE_SMTP_HOST).toBe("set-by-hand");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test("a second installation can use its own network, ports and memory limit", async () => {
    // Without these settings, nothing changes.
    expect(named("litebase-postgrest-iso-b")!.spec.HostConfig).toMatchObject({ NetworkMode: "litebase" });
    expect(named("litebase-postgrest-iso-b")!.spec.HostConfig).not.toHaveProperty("Memory");

    vi.stubEnv("LITEBASE_NETWORK", "second-net");
    vi.stubEnv("LITEBASE_GOTRUE_PORT_BASE", "19900");
    vi.stubEnv("LITEBASE_POSTGREST_PORT_BASE", "13100");
    vi.stubEnv("LITEBASE_SERVICE_MEMORY_MB", "256");
    try {
      const project = await projects.createProject(input("second"));
      expect([project.gotrue_port, project.postgrest_port]).toEqual([19900, 13100]);
      expect(docker.networks).toContain("second-net");
      for (const name of ["litebase-gotrue-second", "litebase-postgrest-second"]) {
        expect(named(name)!.spec.HostConfig).toMatchObject({
          NetworkMode: "second-net", Memory: 256 * 1024 * 1024, MemorySwap: 256 * 1024 * 1024,
        });
      }

      // The limit stays when a setting replaces GoTrue.
      const id = project.id;
      const set = (seconds: number) => async () => {
        await meta.query("UPDATE litebase.projects SET auth_jwt_expiry = $2 WHERE id = $1", [id, seconds]);
      };
      expect(await settings.saveAndApply(id, set(1800), set(3600))).toBe(true);
      expect(named("litebase-gotrue-second")!.spec.HostConfig).toMatchObject({ NetworkMode: "second-net", Memory: 256 * 1024 * 1024 });

      // A wrong value stops everything before anything is created.
      for (const [key, value] of [
        ["LITEBASE_GOTRUE_PORT_BASE", "99"], ["LITEBASE_GOTRUE_PORT_BASE", "9900x"], ["LITEBASE_POSTGREST_PORT_BASE", "65500"],
        ["LITEBASE_POSTGREST_PORT_BASE", "19950"], ["LITEBASE_SERVICE_MEMORY_MB", "12"], ["LITEBASE_SERVICE_MEMORY_MB", "-1"],
        ["LITEBASE_NETWORK", "host"], ["LITEBASE_NETWORK", "bad name"], ["LITEBASE_NETWORK", "container:other"],
      ] as const) {
        const before = process.env[key];
        vi.stubEnv(key, value);
        await expect(projects.createProject(input("wrong-setting")), `${key}=${value}`).rejects.toThrow(/LITEBASE_|port bases/);
        expect(await row("wrong-setting"), `${key}=${value}`).toBeUndefined();
        expect(await leftovers("wrong-setting")).toBe(0);
        vi.stubEnv(key, before!);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test("the API is told about table changes when Studio is a superuser", async () => {
    const project = await row("iso-b");
    const listener = await connect(project.database_name, root);
    let reloads = 0;
    listener.on("notification", (n) => { if (n.channel === "pgrst" && n.payload === "reload schema") reloads++; });
    await listener.query("LISTEN pgrst");
    const owner = projects.ownerAccount(project)!;
    // Returns whether the API was told, after the notifications have arrived.
    const told = async (sql: string) => {
      reloads = 0;
      await once(project.database_name, owner, sql);
      await listener.query("SELECT pg_sleep(0.1)");
      return reloads > 0;
    };
    try {
      const superuser = admin.user === root.user;
      expect(await told("CREATE TABLE public.seen (id int)")).toBe(superuser);
      expect(await told("ALTER TABLE public.seen ADD COLUMN name text")).toBe(superuser);
      expect(await told("GRANT SELECT ON public.seen TO authenticated")).toBe(superuser);
      expect(await told("DROP TABLE public.seen")).toBe(superuser);
      expect(await told("CREATE TEMP TABLE scratch (id int); DROP TABLE scratch")).toBe(false);
      await once(project.database_name, owner, "CREATE MATERIALIZED VIEW public.totals AS SELECT 1 AS n");
      expect(await told("REFRESH MATERIALIZED VIEW public.totals")).toBe(false);
      expect(await told("SELECT 1")).toBe(false);
      if (superuser) {
        // The app cannot turn this off or replace it.
        for (const sql of [
          "DROP EVENT TRIGGER litebase_reload_api_on_change",
          "CREATE OR REPLACE FUNCTION litebase_internal.reload_api_on_change() RETURNS event_trigger LANGUAGE plpgsql AS 'BEGIN END'",
        ]) await expect(once(project.database_name, owner, sql)).rejects.toThrow(/must be owner|permission denied/);
      }
    } finally {
      await listener.end();
    }
  });

  test("Google sign-in and custom emails reach GoTrue", async () => {
    const { readAuthChanges } = await import("@/lib/auth-input");
    const id = (await row("iso-b")).id as string;
    const changes = readAuthChanges({ auth_providers: { google: { enabled: true, client_id: "cid", secret: "shh" } } }, {});
    await settings.saveAndApply(
      id,
      async () => { await meta.query("UPDATE litebase.projects SET auth_providers = $2 WHERE id = $1", [id, changes.get("auth_providers")]); },
      async () => {},
    );
    const { setTemplate } = await import("@/lib/template-store");
    await setTemplate(id, "magic_link", { subject: "Your code", html: "<p>{{ .Token }}</p>" });
    expect(envOf("litebase-gotrue-iso-b")).toMatchObject({
      GOTRUE_EXTERNAL_GOOGLE_ENABLED: "true", GOTRUE_EXTERNAL_GOOGLE_CLIENT_ID: "cid", GOTRUE_EXTERNAL_GOOGLE_SECRET: "shh",
      GOTRUE_EXTERNAL_GOOGLE_REDIRECT_URI: "https://auth.example.com/callback",
      GOTRUE_MAILER_SUBJECTS_MAGIC_LINK: "Your code",
      GOTRUE_MAILER_TEMPLATES_MAGIC_LINK: `http://studio:3000/api/public/email-templates/${id}/magic_link`,
    });
    const { GET } = await import("@/app/api/public/email-templates/[id]/[type]/route");
    const get = (type: string) => GET(new Request("http://x"), { params: Promise.resolve({ id, type }) });
    expect(await (await get("magic_link")).text()).toBe("<p>{{ .Token }}</p>");
    expect((await get("recovery")).status).toBe(404);

    // The saved secret stays when a later change leaves it out.
    const kept = readAuthChanges({ auth_providers: { google: { enabled: false, client_id: "cid" } } }, { google: { enabled: true, client_id: "cid", secret: "shh" } });
    expect(JSON.parse(String(kept.get("auth_providers"))).google.secret).toBe("shh");
    for (const bad of [
      { auth_providers: { google: { enabled: true, client_id: "cid" } } },
      { smtp_pass: "a\nGOTRUE_DISABLE_SIGNUP=false" }, { auth_redirect_urls: ["https://a.com,https://evil.com"] },
      { site_url: "javascript:alert(1)" }, { auth_jwt_expiry: 1 }, { smtp_port: 0 },
    ]) {
      expect(() => readAuthChanges(bad as never, {}), JSON.stringify(bad)).toThrow();
    }
  });

  test("pausing and resuming report real problems", async () => {
    await meta.query("UPDATE litebase.projects SET status = 'paused' WHERE name = 'iso-b'");
    for (const c of containers.values()) if (c.name.endsWith("iso-b")) c.running = false;
    expect((await projects.resumeProject(await row("iso-b"))).status).toBe("active");
    expect(named("litebase-gotrue-iso-b")!.running).toBe(true);

    await meta.query("UPDATE litebase.projects SET status = 'paused', postgrest_container_id = 'gone' WHERE name = 'iso-b'");
    await expect(projects.resumeProject(await row("iso-b"))).rejects.toThrow(/missing/);
    expect((await row("iso-b")).status).toBe("paused");
  });

  test("a project left half-created can be deleted", async () => {
    await meta.query(`INSERT INTO litebase.projects(name, display_name, database_name, jwt_secret, anon_key, service_role_key, status, gotrue_port, postgrest_port)
      VALUES('half-app','Half','litebase_half_app','x','x','x','creating',9998,3198)`);
    await projects.deleteProject(await row("half-app"));
    expect(await row("half-app")).toBeUndefined();
  });
});
