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
  volumes: new Set<string>(),
  // Return true to make a container stop right after it starts.
  crashes: (_spec: unknown): boolean => false,
  failRemove: false,
  // What GoTrue and storage-api do when they start. Replaced below.
  migrate: async (_env: string[]): Promise<void> => {},
  migrateStorage: async (_env: string[]): Promise<void> => {},
}));
const containers = docker.containers as Map<string, FakeContainer>;
const networkLabels = new Map<string, Record<string, string>>();

vi.mock("dockerode", () => {
  const missing = () => Object.assign(new Error("no such container"), { statusCode: 404 });
  const find = (ref: string) => {
    const c = containers.get(ref) ?? [...containers.values()].find((x) => x.name === ref || x.id === ref);
    if (!c) throw missing();
    return c;
  };
  const handle = (ref: string) => ({
    get id() { return ref; },
    async inspect() {
      const c = find(ref);
      return {
        Id: c.id, Name: `/${c.name}`, State: { Running: c.running }, RestartCount: c.restarts, Config: c.spec,
        HostConfig: c.spec.HostConfig, NetworkSettings: { Networks: c.networks },
      };
    },
    async start() {
      const c = find(ref);
      if (c.running) throw Object.assign(new Error("already started"), { statusCode: 304 });
      c.running = !docker.crashes(c.spec);
      if (c.running && c.spec.Image.startsWith("supabase/gotrue")) await docker.migrate(c.spec.Env);
      if (c.running && c.spec.Image.startsWith("supabase/storage-api")) await docker.migrateStorage(c.spec.Env);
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
      async createNetwork({ Name, Labels }: { Name: string; Labels?: Record<string, string> }) {
        docker.networks.push(Name);
        networkLabels.set(Name, Labels ?? {});
      }
      getVolume(name: string) {
        const need = () => { if (!docker.volumes.has(name)) throw missing(); };
        return {
          inspect: async () => { need(); return {}; },
          remove: async () => { need(); docker.volumes.delete(name); },
        };
      }
      getNetwork(network: string) {
        return {
          inspect: async () => {
            if (!docker.networks.includes(network)) throw missing();
            return {
              Internal: true,
              Labels: networkLabels.get(network),
              Containers: Object.fromEntries([...containers.values()].filter((c) => c.running && network in c.networks).map((c) => [c.id, {}])),
            };
          },
          disconnect: async (o: { Container: string }) => { delete find(o.Container).networks[network]; },
          remove: async () => { docker.networks = docker.networks.filter((n) => n !== network); },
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
        for (const bind of (spec.HostConfig.Binds as string[] | undefined) ?? []) docker.volumes.add(bind.split(":")[0]!);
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
/** Like storage-api: creates its tables as its own account. */
const storageMigrations = async (env: string[]) => {
  const url = new URL(env.find((l) => l.startsWith("DATABASE_URL="))!.slice("DATABASE_URL=".length));
  await once(url.pathname.slice(1), { user: url.username, password: decodeURIComponent(url.password) }, `
    CREATE SCHEMA IF NOT EXISTS storage;
    CREATE TABLE IF NOT EXISTS storage.objects (id uuid PRIMARY KEY, owner uuid);
    ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
    GRANT ALL ON storage.objects TO anon, authenticated, service_role`);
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
    await setup.query(read("migrations/002_services_and_adoption.sql"));
    await setup.query(read("migrations/002_services_and_adoption.sql"));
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
    docker.migrateStorage = storageMigrations;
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
    expect((await queryProjectDb(a, "SELECT email FROM auth.users")).rows).toEqual([{ email: "a@example.com" }]);
    expect((await queryProjectDb(a, "SELECT * FROM public.notes")).rowCount).toBe(1);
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

  const allServices = { storage: true, gateway: true, publicUrl: "https://db.example.com" };
  const withServices = (name: string, services = allServices) =>
    ({ ...input(name), gotrueUrl: null, services });

  test("storage and a gateway are created with the project, and nothing else changes without them", async () => {
    for (const service of ["storage", "gateway"]) expect(named(`litebase-${service}-iso-b`)).toBeUndefined();
    expect(envOf("litebase-gotrue-iso-b")).not.toHaveProperty("GOTRUE_RATE_LIMIT_HEADER");

    vi.stubEnv("LITEBASE_PROXY_NETWORK", "coolify");
    const project = await projects.createProject(withServices("full"));
    vi.unstubAllEnvs();
    expect(project).toMatchObject({
      status: "active", public_url: "https://db.example.com",
      gotrue_url: "https://db.example.com/auth/v1", postgrest_url: "https://db.example.com/rest/v1",
    });
    expect(envOf("litebase-gotrue-full")).toMatchObject({
      API_EXTERNAL_URL: "https://db.example.com/auth/v1", GOTRUE_RATE_LIMIT_HEADER: "X-Client-Address",
      GOTRUE_MAILER_URLPATHS_CONFIRMATION: "/auth/v1/verify",
    });

    // Only the gateway is on the proxy's network, and only it has a port.
    const gateway = named("litebase-gateway-full")!;
    expect(gateway.networks).toHaveProperty("coolify");
    expect(gateway.spec.Labels).toMatchObject({ "traefik.http.routers.litebase-full.rule": "Host(`db.example.com`)" });
    expect(gateway.spec.HostConfig.PortBindings).toEqual({ "8000/tcp": [{ HostIp: "127.0.0.1", HostPort: String(project.gateway_port) }] });
    const storage = named("litebase-storage-full")!;
    expect(storage.networks).not.toHaveProperty("coolify");
    expect(storage.spec.HostConfig).not.toHaveProperty("PortBindings");
    for (const c of [gateway, storage]) expect(c.spec.Env.join("\n")).not.toContain(admin.password);
    for (const secret of [project.jwt_secret, project.anon_key, project.service_role_key]) {
      expect(gateway.spec.Env.join("\n")).not.toContain(secret);
    }

    // The storage account reaches its own files table and this database only.
    const files = { user: "lb_full_storage", password: project.db_storage_password! };
    const owner = projects.ownerAccount(project)!;
    for (const other of [(await row("iso-b")).database_name, META]) {
      await expect(once(other, files, "SELECT 1")).rejects.toThrow(/permission denied for database/);
    }
    await expect(once(project.database_name, files, "SELECT * FROM auth.users")).rejects.toThrow(/permission denied/);
    // The app can protect files with policies, but still cannot skip them.
    await once(project.database_name, owner, `
      CREATE POLICY mine ON storage.objects FOR SELECT TO authenticated USING (owner = auth.uid())`);
    await expect(once(project.database_name, owner, "SET ROLE service_role")).rejects.toThrow(/permission denied/);
    await expect(once(project.database_name, owner, "SET ROLE lb_full_storage")).rejects.toThrow(/permission denied/);

    await projects.pauseProject(project);
    expect(gateway.running || storage.running).toBe(false);
    await projects.resumeProject(await row("full"));
    expect(gateway.running && storage.running).toBe(true);

    await projects.deleteProject(await row("full"));
    expect(await leftovers("full")).toBe(0);
    expect([...containers.values()].filter((c) => c.name.endsWith("-full"))).toEqual([]);
    expect(docker.volumes.size).toBe(0);
  });

  test("services can be added to a running project, and a failure changes nothing", async () => {
    const { addServices } = await import("@/lib/add-services");
    const project = await projects.createProject(input("later"));
    const restId = named("litebase-postgrest-later")!.id;
    const gotrueId = named("litebase-gotrue-later")!.id;

    for (const broken of ["storage-api", "nginx", "gotrue"]) {
      // GoTrue only fails with the new settings, so the old one can come back.
      docker.crashes = (spec) => {
        const { Image, Env } = spec as { Image: string; Env: string[] };
        return Image.includes(broken) && (broken !== "gotrue" || Env.includes("API_EXTERNAL_URL=https://db.example.com/auth/v1"));
      };
      await expect(addServices(project, allServices), broken).rejects.toThrow(/was undone/);
      const { updated_at: _now, ...after } = await row("later");
      const { updated_at: _then, ...before } = project;
      expect(after, broken).toEqual(before);
      expect(await leftovers("later"), broken).toBe(4);
      expect(docker.volumes.size, broken).toBe(0);
      expect([...containers.values()].filter((c) => c.name.endsWith("-later")).map((c) => [c.id, c.running]), broken)
        .toEqual(expect.arrayContaining([[gotrueId, true], [restId, true]]));
      expect([...containers.values()].filter((c) => c.name.includes("-later")), broken).toHaveLength(2);
    }
    docker.crashes = () => false;

    const updated = await addServices(project, allServices);
    expect(updated.storage_container_id && updated.gateway_container_id).toBeTruthy();
    expect(named("litebase-postgrest-later")!.id).toBe(restId);
    expect(envOf("litebase-gotrue-later").API_EXTERNAL_URL).toBe("https://db.example.com/auth/v1");

    // A new address replaces the gateway and keeps the files and their account.
    const storageId = updated.storage_container_id;
    const moved = await addServices(updated, { ...allServices, publicUrl: "https://new.example.com" });
    expect(moved).toMatchObject({ public_url: "https://new.example.com", storage_container_id: storageId, gateway_port: updated.gateway_port });
    expect((await addServices(moved, { ...allServices, publicUrl: null })).gateway_container_id)
      .toBe(moved.gateway_container_id);

    // Two at once: the second waits for nobody and breaks nothing.
    const twice = await projects.createProject(input("twice"));
    const results = await Promise.allSettled([1, 2].map(() => addServices(twice, { ...allServices, publicUrl: null })));
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(named("litebase-storage-twice")!.running && docker.volumes.has("litebase-storage-twice")).toBe(true);
    await expect(addServices(twice, { ...allServices, publicUrl: "https://new.example.com" })).rejects.toThrow(/already belongs to the project later/);
    await expect(projects.createProject(withServices("claims", { ...allServices, publicUrl: "https://new.example.com" }))).rejects.toThrow(/already belongs to the project later/);
    expect(await row("claims")).toBeUndefined();
    await projects.deleteProject(await row("twice"));

    // Storage that this request did not create is never removed.
    const other = await projects.createProject(input("kept"));
    docker.volumes.add("litebase-storage-kept");
    await expect(addServices(other, allServices)).rejects.toThrow(/already exists in part/);
    expect(docker.volumes.has("litebase-storage-kept")).toBe(true);
    docker.volumes.delete("litebase-storage-kept");

    expect(() => projects.readServices({ publicUrl: "https://db.example.com/path" })).toThrow(/must look like/);
    expect(() => projects.readServices({ publicUrl: "http://db.example.com" })).toThrow(/must look like/);
    expect(projects.readServices({ storage: true })).toEqual({ storage: true, gateway: true, publicUrl: null });
  });

  test("the Send SMS hook reaches GoTrue, and a wrong one is refused", async () => {
    const { readAuthChanges } = await import("@/lib/auth-input");
    const id = (await row("iso-b")).id as string;
    const secret = `v1,whsec_${Buffer.alloc(32, 7).toString("base64")}`;
    const url = "https://app.example.com/sms";
    const save = async (hook: Record<string, unknown>) => {
      const saved = (await row("iso-b")).auth_sms_hook;
      const changes = readAuthChanges({ auth_sms_hook: hook } as never, {}, saved);
      await settings.saveAndApply(id,
        async () => { await meta.query("UPDATE litebase.projects SET auth_sms_hook = $2 WHERE id = $1", [id, changes.get("auth_sms_hook")]); },
        async () => {});
    };
    expect(envOf("litebase-gotrue-iso-b")).not.toHaveProperty("GOTRUE_HOOK_SEND_SMS_URI");
    await save({ enabled: true, url, secret });
    expect(envOf("litebase-gotrue-iso-b")).toMatchObject({
      GOTRUE_EXTERNAL_PHONE_ENABLED: "true", GOTRUE_HOOK_SEND_SMS_ENABLED: "true",
      GOTRUE_HOOK_SEND_SMS_URI: url, GOTRUE_HOOK_SEND_SMS_SECRETS: secret,
    });
    await save({ enabled: false, url }); // keeps the saved secret
    expect(envOf("litebase-gotrue-iso-b")).toMatchObject({ GOTRUE_HOOK_SEND_SMS_ENABLED: "false", GOTRUE_HOOK_SEND_SMS_SECRETS: secret });
    for (const bad of [{ enabled: true, url }, { enabled: true, url: "http://a.example", secret }, { enabled: true, url, secret: "short" },
      { enabled: true, url, secret: `${secret}\nX=1` }, { enabled: "yes", url, secret }]) {
      expect(() => readAuthChanges({ auth_sms_hook: bad } as never, {}), JSON.stringify(bad)).toThrow();
    }
  });

  test("a project left half-created can be deleted", async () => {
    await meta.query(`INSERT INTO litebase.projects(name, display_name, database_name, jwt_secret, anon_key, service_role_key, status, gotrue_port, postgrest_port)
      VALUES('half-app','Half','litebase_half_app','x','x','x','creating',9998,3198)`);
    await projects.deleteProject(await row("half-app"));
    expect(await row("half-app")).toBeUndefined();
  });
});

describe.skipIf(!port)("adopting a project that LiteBase did not create", () => {
  const APP_DB = "adopt_app";
  const secret = "s".repeat(40);
  let adopt: typeof import("@/lib/adopt");
  let projects: typeof import("@/lib/projects");
  let meta: Pool;
  let keys: { anonKey: string; serviceRoleKey: string };
  let snapshot = "";
  const stack = { database: "shop-db", auth: "shop-auth", rest: "shop-rest", storage: "shop-storage", gateway: "shop-gateway" };
  const request = (extra: object = {}) => ({ name: "shop", displayName: "Shop", containers: stack, ...extra });
  const row = async () => (await meta.query("SELECT * FROM litebase.projects WHERE name = 'shop'")).rows[0];
  /** Everything about the adopted containers except the networks they are on. */
  const state = () => JSON.stringify(Object.values(stack).map((name) => {
    const { networks: _networks, ...rest } = named(name)!;
    return rest;
  }));
  const run = (name: string, image: string, env: Record<string, string>) =>
    containers.set(name, {
      id: name.padEnd(64, "0"), name, running: true, restarts: 0, networks: { "shop-internal": { Aliases: [name] } },
      spec: { Image: image, Env: Object.entries(env).map(([k, v]) => `${k}=${v}`), HostConfig: {} },
    });

  beforeAll(async () => {
    await once("postgres", root, `CREATE DATABASE ${META}`);
    await once("postgres", root, `CREATE DATABASE ${APP_DB}`);
    await once(META, root, read("init-db.sql"));
    await once(META, root, read("migrations/001_project_isolation.sql"));
    await once(META, root, read("migrations/002_services_and_adoption.sql"));
    await once("postgres", root, "DROP ROLE IF EXISTS shop_owner; DROP ROLE IF EXISTS shop_service; CREATE ROLE shop_owner; CREATE ROLE shop_service LOGIN PASSWORD 'y'");
    await once(APP_DB, root, `CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid, email text);
      INSERT INTO auth.users VALUES (gen_random_uuid(), 'a@example.com');
      GRANT CREATE ON SCHEMA public TO shop_owner; SET ROLE shop_owner; CREATE TABLE public.orders (id int)`);
    Object.assign(process.env, {
      PG_HOST: "127.0.0.1", PG_PORT: String(port), PG_USER: root.user, PG_PASSWORD: root.password,
      POSTGRES_DB: META, LITEBASE_STUDIO_CONTAINER: "studio",
    });
    vi.resetModules();
    // The adopted database is on the test server, not on a Docker network.
    vi.doMock("@/lib/db", async (original) => {
      const db = await original<typeof import("@/lib/db")>();
      return {
        ...db,
        createProjectPool: (p: import("@/lib/db").ProjectDb, account?: { role: string }) => {
          expect(p.db_host).toBe("litebase-db-shop");
          return new Pool({
            host: "127.0.0.1", port, database: p.database_name, user: p.db_admin_user!, password: p.db_admin_password!,
            ...(account ? { options: `-c role=${account.role}` } : {}),
          });
        },
      };
    });
    adopt = await import("@/lib/adopt");
    projects = await import("@/lib/projects");
    meta = (await import("@/lib/db")).metaPool;
    keys = (await import("@/lib/jwt")).generateProjectKeys(secret);
  });

  const startStack = () => {
    const url = (host: string) => `postgres://shop_service:y@${host}:5432/${APP_DB}`;
    for (const name of Object.values(stack)) containers.delete(name);
    run("studio", "litebase-studio:1", {});
    run(stack.database, "postgres:17", { POSTGRES_USER: root.user, POSTGRES_PASSWORD: root.password });
    run(stack.auth, "supabase/gotrue:v2", {
      GOTRUE_DB_DATABASE_URL: url("shop-db"), GOTRUE_JWT_SECRET: secret, API_EXTERNAL_URL: "https://db.shop.example/auth/v1",
      GOTRUE_DISABLE_SIGNUP: "true", GOTRUE_SMTP_PASS: "SECRET-smtp", GOTRUE_EXTERNAL_GOOGLE_ENABLED: "true", GOTRUE_EXTERNAL_GOOGLE_SECRET: "SECRET-google",
    });
    run(stack.rest, "postgrest/postgrest:v14", { PGRST_DB_URI: url("shop-db"), PGRST_JWT_SECRET: secret });
    run(stack.storage, "supabase/storage-api:v1", {
      DATABASE_URL: url("shop-db"), AUTH_JWT_SECRET: secret, ANON_KEY: keys.anonKey, SERVICE_KEY: keys.serviceRoleKey,
    });
    run(stack.gateway, "nginx:1", {});
    snapshot = state();
  };
  beforeEach(startStack);

  afterAll(async () => {
    vi.doUnmock("@/lib/db");
    containers.clear();
    await meta.end();
    for (const db of [META, APP_DB]) await once("postgres", root, `DROP DATABASE ${db} WITH (FORCE)`);
    await once("postgres", root, "DROP ROLE shop_owner; DROP ROLE shop_service");
  });

  const setEnv = (name: string, key: string, value: string) => {
    const spec = named(name)!.spec;
    spec.Env = [...spec.Env.filter((l) => !l.startsWith(`${key}=`)), `${key}=${value}`];
  };

  test("a dry run reports what it found and changes nothing", async () => {
    const before = JSON.stringify([...containers.values()]);
    const report = await adopt.adoptProject(request({ dryRun: true }));
    expect(report).toMatchObject({ public_url: "https://db.shop.example", database_name: APP_DB });
    expect(JSON.stringify(report)).not.toMatch(new RegExp(`${secret}|${root.password}|${keys.anonKey}|SECRET`));
    expect(JSON.stringify([...containers.values()])).toBe(before);
    expect(docker.networks).not.toContain("litebase-admin-shop");
    expect(await row()).toBeUndefined();
  });

  test("containers that do not belong together are refused", async () => {
    const wrong: [string, () => void, RegExp][] = [
      ["another stack's database", () => setEnv(stack.rest, "PGRST_DB_URI", `postgres://x:y@live-db:5432/${APP_DB}`), /another database server/],
      ["a database of the same name on another network", () => { named(stack.database)!.networks = { "test-internal": { Aliases: ["shop-db"] } }; }, /another database server/],
      ["another stack's accounts", () => setEnv(stack.auth, "GOTRUE_DB_DATABASE_URL", `postgres://shop_service:live@shop-db:5432/${APP_DB}`), /does not accept the account of shop-auth/],
      ["another database name", () => setEnv(stack.storage, "DATABASE_URL", "postgres://x:y@shop-db:5432/other"), /different databases/],
      ["another JWT secret", () => setEnv(stack.rest, "PGRST_JWT_SECRET", "other"), /different JWT secrets/],
      ["keys that do not match", () => setEnv(stack.storage, "SERVICE_KEY", keys.anonKey), /keys are missing or do not match/],
      ["a stopped container", () => { named(stack.gateway)!.running = false; }, /not running/],
      ["a wrong database password", () => setEnv(stack.database, "POSTGRES_PASSWORD", "wrong"), /authentication failed/],
    ];
    for (const [label, change, message] of wrong) {
      startStack();
      change();
      await expect(adopt.adoptProject(request()), label).rejects.toThrow(message);
      expect(await row(), label).toBeUndefined();
      expect(docker.networks, label).not.toContain("litebase-admin-shop");
    }
    await expect(adopt.adoptProject(request({ containers: { ...stack, auth: "nothing" } }))).rejects.toThrow(/no container named/);
    await expect(adopt.adoptProject(request({ containers: { ...stack, auth: "shop/../x" } }))).rejects.toThrow(/Give the name/);
  });

  test("an adopted project works in Studio, keeps its containers, and cannot be changed by accident", async () => {
    const report = await adopt.adoptProject(request());
    expect(report).toMatchObject({ users: 1, tables: 1 });
    const project = await row();
    expect(project).toMatchObject({ management: "adopted", status: "active", db_owner_role: "shop_owner", gotrue_port: null, anon_key: keys.anonKey });

    // Only the database and Studio share the private network.
    const onNetwork = [...containers.values()].filter((c) => "litebase-admin-shop" in c.networks).map((c) => c.name).sort();
    expect(onNetwork).toEqual(["shop-db", "studio"]);
    expect(named("shop-db")!.networks["litebase-admin-shop"]).toEqual({ Aliases: ["litebase-db-shop"] });
    await expect(adopt.adoptProject(request({ name: "again" }))).rejects.toThrow(/already belongs to the project shop/);

    // The SQL editor acts as the app's role, so new tables get the right owner.
    const { createProjectPool } = await import("@/lib/db");
    const editor = createProjectPool(project, projects.sqlAccount(project));
    expect((await editor.query("SELECT current_user::text AS me")).rows).toEqual([{ me: "shop_owner" }]);
    await editor.end();

    await projects.changeTables(project, "CREATE TABLE public.made_here (id int)");
    expect(await once(APP_DB, root, "SELECT tableowner FROM pg_tables WHERE tablename = 'made_here'")).toEqual([{ tableowner: "shop_owner" }]);
    await once(APP_DB, root, "DROP TABLE public.made_here");
    // It is on another server, so a database of that name here is not LiteBase's.
    await meta.query("BEGIN; SET LOCAL session_replication_role = replica; UPDATE litebase.projects SET database_name = 'postgres' WHERE name = 'shop'; COMMIT");
    expect(await (await import("@/lib/provision")).openDatabases(meta)).not.toContain("postgres");
    await meta.query(`BEGIN; SET LOCAL session_replication_role = replica; UPDATE litebase.projects SET database_name = '${APP_DB}' WHERE name = 'shop'; COMMIT`);

    const { addServices } = await import("@/lib/add-services");
    const { saveAndApply } = await import("@/lib/auth-settings");
    const { setTemplate } = await import("@/lib/template-store");
    const saved = vi.fn(async () => {});
    for (const [label, change] of Object.entries({
      delete: () => projects.deleteProject(project),
      pause: () => projects.pauseProject(project),
      resume: () => projects.resumeProject({ ...project, status: "paused" }),
      services: () => addServices(project, { storage: true, gateway: true, publicUrl: null }),
      settings: () => saveAndApply(project.id, saved, saved),
      template: () => setTemplate(project.id, "magic_link", { subject: "x", html: "x" }),
    })) await expect(change(), label).rejects.toThrow(/was adopted/);
    expect(saved).not.toHaveBeenCalled();

    // The database refuses too, which also stops an older Studio.
    for (const sql of ["DELETE FROM litebase.projects", "UPDATE litebase.projects SET status = 'deleting'",
      "UPDATE litebase.projects SET management = 'litebase'", "UPDATE litebase.projects SET jwt_secret = 'x', display_name = 'x'"]) {
      await expect(meta.query(sql), sql).rejects.toThrow(/was adopted/);
    }
    await meta.query("UPDATE litebase.projects SET display_name = 'New name'");

    // Real settings, no secrets.
    const shown = await adopt.adoptedAuthSettings(project);
    expect(shown).toMatchObject({ read_only: true, auth_enable_signup: false, auth_providers: { google: { enabled: true, has_secret: true } } });
    expect(JSON.stringify(shown)).not.toContain("SECRET");
    expect(state()).toBe(snapshot);
  });

  test("a replaced container is connected again", async () => {
    const { connectAdoptedDatabase } = await import("@/lib/adopted-network");
    const project = await row();
    expect(named("shop-db")!.networks).not.toHaveProperty("litebase-admin-shop"); // beforeEach made a new one
    await connectAdoptedDatabase(project);
    for (const name of ["shop-db", "studio"]) expect(named(name)!.networks).toHaveProperty("litebase-admin-shop");
  });

  test("another LiteBase's network of the same name is never used or removed", async () => {
    const { closeAdminNetwork, openAdminNetwork } = await import("@/lib/adopted-network");
    const other = { id: "another", name: "shop" };
    await expect(openAdminNetwork(other, "shop-db")).rejects.toThrow(/belongs to another adoption/);
    await closeAdminNetwork(other, "shop-db");
    expect(docker.networks).toContain("litebase-admin-shop");
  });

  test("stored files are never left out silently", async () => {
    await adopt.releaseProject(await row());
    await once(APP_DB, root, "CREATE SCHEMA storage; CREATE TABLE storage.objects AS SELECT 1 AS id");
    await expect(adopt.adoptProject(request({ containers: { ...stack, storage: undefined }, anonKey: keys.anonKey, serviceRoleKey: keys.serviceRoleKey })))
      .rejects.toThrow(/Give the storage container/);
    await once(APP_DB, root, "DROP SCHEMA storage CASCADE");
    await adopt.adoptProject(request());
  });

  test("releasing lets go of a stopped database too, or it could never start again", async () => {
    const { connectAdoptedDatabase } = await import("@/lib/adopted-network");
    await connectAdoptedDatabase({ ...(await row()), id: (await row()).id });
    named("shop-db")!.networks["litebase-admin-shop"] = { Aliases: ["litebase-db-shop"] };
    named("shop-db")!.running = false;
    await adopt.releaseProject(await row());
    expect(named("shop-db")!.networks).not.toHaveProperty("litebase-admin-shop");
    expect(docker.networks).not.toContain("litebase-admin-shop");
    named("shop-db")!.running = true;
    await adopt.adoptProject(request());
  });

  test("releasing removes only the record and the private network", async () => {
    await adopt.releaseProject(await row());
    expect(await row()).toBeUndefined();
    expect(docker.networks).not.toContain("litebase-admin-shop");
    expect(state()).toBe(snapshot);
    expect(await once(APP_DB, root, "SELECT count(*)::int AS n FROM auth.users")).toEqual([{ n: 1 }]);
    // The same project can be adopted again.
    await adopt.adoptProject(request());
    await adopt.releaseProject(await row());
  });
});
