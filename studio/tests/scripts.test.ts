// The operations scripts, on the same temporary server as the other tests.
import { spawnSync } from "node:child_process";
import {
  appendFileSync, chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

const port = process.env.TEST_PG_PORT ?? "";
const root = { user: process.env.TEST_PG_USER ?? "", password: process.env.TEST_PG_PASSWORD ?? "" };
const META = "litebase_meta_scripts";
const APP = "litebase_scripts_app";
const scripts = path.resolve(__dirname, "../../scripts");

async function sql(database: string, text: string, account = root): Promise<Record<string, unknown>[]> {
  const client = new Client({ host: "127.0.0.1", port: Number(port), database, ...account });
  await client.connect();
  try {
    return (await client.query(text)).rows as Record<string, unknown>[];
  } finally {
    await client.end();
  }
}

function run(script: string, args: string[] = [], env: Record<string, string> = {}) {
  const result = spawnSync(path.join(scripts, script), args, {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: [path.join(__dirname, "bin"), process.env.PGBIN, process.env.PATH].filter(Boolean).join(":"),
      PGHOST: "127.0.0.1", PGPORT: port, PGUSER: root.user, PGPASSWORD: root.password,
      LITEBASE_META_DB: META, ...env,
    },
  });
  return { code: result.status, out: result.stdout + result.stderr };
}

describe.skipIf(!port)("operations scripts", () => {
  const work = mkdtempSync(path.join(tmpdir(), "lbscripts-"));
  const backups = path.join(work, "backups");
  const identity = path.join(work, "key.txt");
  const wrongIdentity = path.join(work, "wrong.txt");
  let recipient = "";
  const complete = () => readdirSync(backups).filter((n) => /^\d{8}T\d{6}Z$/.test(n)).sort();
  const latest = () => path.join(backups, complete().at(-1)!);
  const damagedCopy = (name: string) => {
    const copy = path.join(work, name);
    cpSync(latest(), copy, { recursive: true });
    return copy;
  };

  beforeAll(async () => {
    const age = await import("age-encryption");
    const key = await age.generateX25519Identity();
    recipient = await age.identityToRecipient(key);
    writeFileSync(identity, `${key}\n`);
    writeFileSync(wrongIdentity, `${await age.generateX25519Identity()}\n`);

    // An installation from before this change: shared access and saved settings
    // that were never applied.
    await sql("postgres", `CREATE DATABASE ${META}`);
    await sql("postgres", `CREATE DATABASE ${APP}`);
    await sql(META, readFileSync(path.join(scripts, "init-db.sql"), "utf8"));
    await sql(META, `INSERT INTO litebase.projects
      (name, display_name, database_name, jwt_secret, anon_key, service_role_key, gotrue_port, postgrest_port, auth_enable_signup, auth_autoconfirm, auth_jwt_expiry)
      VALUES ('scripts-app','Scripts','${APP}','x','x','x',9901,3101,false,false,600)`);
    await sql("postgres", "CREATE ROLE lbs_app LOGIN PASSWORD 'app-pw'");
    await sql("postgres", "CREATE ROLE lbs_stranger LOGIN PASSWORD 'stranger-pw'");
    await sql(APP, `CREATE TABLE items (id int PRIMARY KEY, body text);
      INSERT INTO items SELECT n, 'private text ' || n FROM generate_series(1, 500) n;
      GRANT SELECT ON items TO lbs_app`);
  });

  afterAll(async () => {
    for (const db of [META, APP]) await sql("postgres", `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    await sql("postgres", "DROP ROLE IF EXISTS lbs_app, lbs_stranger");
    rmSync(work, { recursive: true, force: true });
  });

  test("upgrading records the settings an older project really runs with, once", async () => {
    const migration = readFileSync(path.join(scripts, "migrations/001_project_isolation.sql"), "utf8");
    const settings = () => sql(META, "SELECT auth_enable_signup, auth_autoconfirm, auth_jwt_expiry, db_owner_password FROM litebase.projects");
    await sql(META, migration);
    expect(await settings()).toEqual([
      { auth_enable_signup: true, auth_autoconfirm: true, auth_jwt_expiry: 3600, db_owner_password: null },
    ]);
    await sql(META, "UPDATE litebase.projects SET auth_autoconfirm = false");
    await sql(META, migration);
    expect((await settings())[0]!.auth_autoconfirm).toBe(false);
  });

  test("closing access shows the plan first, then keeps only the listed accounts", async () => {
    const app = { user: "lbs_app", password: "app-pw" };
    const stranger = { user: "lbs_stranger", password: "stranger-pw" };

    const plan = run("harden-isolation.sh");
    expect(plan.code, plan.out).toBe(0);
    for (const text of [META, APP, "lbs_app", "lbs_stranger", "Nothing was changed"]) expect(plan.out).toContain(text);
    await sql(APP, "SELECT 1", stranger);

    expect(run("harden-isolation.sh", ["--apply"], { KEEP: "no_such_role" }).code).not.toBe(0);
    expect(run("harden-isolation.sh", ["--force"]).code).not.toBe(0);
    await sql(APP, "SELECT 1", stranger);

    const applied = run("harden-isolation.sh", ["--apply"], { KEEP: "lbs_app" });
    expect(applied.code, applied.out).toBe(0);
    expect(await sql(APP, "SELECT count(*)::int AS n FROM items", app)).toEqual([{ n: 500 }]);
    for (const db of [APP, META]) {
      await expect(sql(db, "SELECT 1", stranger)).rejects.toThrow(/permission denied for database/);
    }
    expect(run("harden-isolation.sh").out).toContain("already closed");
  });

  test("a backup is private, encrypted and restorable, including accounts and access", async () => {
    const made = run("backup.sh", [backups], { AGE_RECIPIENT: recipient });
    expect(made.code, made.out).toBe(0);
    const files = readdirSync(latest());
    expect(files.sort()).toEqual(["SHA256SUMS", `${APP}.dump.age`, `${META}.dump.age`, "globals.sql.age", "manifest"].sort());
    expect(statSync(latest()).mode & 0o077).toBe(0);
    for (const file of files) {
      const content = readFileSync(path.join(latest(), file));
      expect(statSync(path.join(latest(), file)).mode & 0o077).toBe(0);
      for (const secret of ["private text", "SCRAM-SHA-256", "jwt_secret"]) {
        expect(content.includes(secret), `${secret} in ${file}`).toBe(false);
      }
    }
    const restored = run("restore-test.sh", [latest()], { AGE_IDENTITY: identity });
    expect(restored.code, restored.out).toBe(0);
    expect(restored.out).toContain("Restore test passed: 2 databases");
    // The running server was not touched.
    expect(await sql(APP, "SELECT count(*)::int AS n FROM items")).toEqual([{ n: 500 }]);
  });

  test("the restore test fails for a damaged, incomplete or unreadable backup", () => {
    expect(run("restore-test.sh", [latest()], { AGE_IDENTITY: wrongIdentity }).code).not.toBe(0);

    const damaged = damagedCopy("damaged");
    appendFileSync(path.join(damaged, `${APP}.dump.age`), "x");
    expect(run("restore-test.sh", [damaged], { AGE_IDENTITY: identity }).code).not.toBe(0);

    const resum = (dir: string) =>
      spawnSync("sh", ["-c", "shasum -a 256 manifest ./*.age > SHA256SUMS"], { cwd: dir });
    const incomplete = damagedCopy("incomplete");
    rmSync(path.join(incomplete, `${APP}.dump.age`));
    resum(incomplete);
    const missing = run("restore-test.sh", [incomplete], { AGE_IDENTITY: identity });
    expect(missing.code).not.toBe(0);
    expect(missing.out).toContain(`Missing from the backup: ${APP}`);

    const short = damagedCopy("short");
    const manifest = path.join(short, "manifest");
    writeFileSync(manifest, readFileSync(manifest, "utf8").replace(`tables:${APP}=1`, `tables:${APP}=2`));
    resum(short);
    expect(run("restore-test.sh", [short], { AGE_IDENTITY: identity }).out).toContain("expected 2 tables, found 1");
  });

  test("a backup from a system with other locale names can be restored", async () => {
    // "Z" is the same length as "C", so it can be swapped inside the dump. It
    // stands for a name such as en_US.utf8, which exists on Linux but not macOS.
    await expect(sql("postgres", "CREATE DATABASE lbs_locale TEMPLATE template0 LOCALE 'Z'")).rejects.toThrow(/locale/);
    const age = path.join(__dirname, "bin", "age");
    const foreign = damagedCopy("foreign-locale");
    const file = path.join(foreign, `${APP}.dump.age`);
    const dump = spawnSync(age, ["-d", "-i", identity, file], { maxBuffer: 1 << 26 }).stdout;
    const at = dump.indexOf("LOCALE = 'C'");
    expect(at).toBeGreaterThan(0);
    dump.write("Z", at + "LOCALE = '".length);
    rmSync(file);
    expect(spawnSync(age, ["-r", recipient, "-o", file], { input: dump }).status).toBe(0);
    spawnSync("sh", ["-c", "shasum -a 256 manifest ./*.age > SHA256SUMS"], { cwd: foreign });

    const restored = run("restore-test.sh", [foreign], { AGE_IDENTITY: identity });
    expect(restored.code, restored.out).toBe(0);
    expect(restored.out).toContain("Restore test passed: 2 databases");
  });

  test("a failed backup leaves nothing that looks complete", async () => {
    const before = complete();
    expect(run("backup.sh", [backups], { AGE_RECIPIENT: "not-a-key" }).code).not.toBe(0);
    expect(run("backup.sh", [backups], { AGE_RECIPIENT: "" }).code).not.toBe(0);
    expect(run("backup.sh", [backups], { AGE_RECIPIENT: recipient, PGUSER: "lbs_app", PGPASSWORD: "app-pw", LITEBASE_META_DB: APP }).code).not.toBe(0);

    await sql(META, `INSERT INTO litebase.projects (name, display_name, database_name, jwt_secret, anon_key, service_role_key, gotrue_port, postgrest_port)
      VALUES ('lost-app','Lost','litebase_lost_app','x','x','x',9902,3102)`);
    const lost = run("backup.sh", [backups], { AGE_RECIPIENT: recipient });
    expect(lost.code, "a running project without its database must fail").not.toBe(0);
    await sql(META, "DELETE FROM litebase.projects WHERE name = 'lost-app'");

    expect(complete()).toEqual(before);
    expect(readdirSync(backups).filter((n) => n.startsWith(".partial"))).toEqual([]);
  });

  test("adopted projects, whose databases are on other servers, do not break backups", async () => {
    await sql(META, readFileSync(path.join(scripts, "migrations/002_services_and_adoption.sql"), "utf8"));
    await sql(META, `INSERT INTO litebase.projects (name, display_name, database_name, jwt_secret, anon_key, service_role_key,
        management, db_host, db_admin_user, db_admin_password, db_system_id, db_container_id, gotrue_container_id, postgrest_container_id)
      VALUES ('elsewhere','Elsewhere','elsewhere','x','x','x','adopted','h','u','p','1','a','b','c')`);
    // A folder of its own: names only have whole seconds.
    const dir = path.join(work, "with-adopted");
    const made = run("backup.sh", [dir], { AGE_RECIPIENT: recipient });
    expect(made.code, made.out).toBe(0);
    const restored = run("restore-test.sh", [path.join(dir, readdirSync(dir)[0]!)], { AGE_IDENTITY: identity });
    expect(restored.code, restored.out).toBe(0);
    expect(restored.out).toContain("Restore test passed: 2 databases");
  });

  test("only old complete backups are removed", () => {
    for (const name of ["20200101T000000Z", "20200102T000000Z"]) {
      mkdirSync(path.join(backups, name));
      writeFileSync(path.join(backups, name, "SHA256SUMS"), "");
    }
    for (const name of ["20200103T000000Z", "my-notes"]) mkdirSync(path.join(backups, name)); // not complete / not ours
    const newest = complete().at(-1)!;
    const result = run("backup.sh", [backups], { AGE_RECIPIENT: recipient, LITEBASE_BACKUPS_TO_KEEP: "2" });
    expect(result.code, result.out).toBe(0);
    const left = readdirSync(backups);
    expect(left).not.toContain("20200101T000000Z");
    expect(left).not.toContain("20200102T000000Z");
    for (const kept of ["20200103T000000Z", "my-notes", newest]) expect(left).toContain(kept);
  });

  test("creating a project from a script never prints secrets or overwrites a file", async () => {
    const { createServer } = await import("node:http");
    const { spawn } = await import("node:child_process");
    const seen: { auth?: string; body?: unknown } = {};
    let ok = true;
    const server = createServer((req, res) => {
      let text = "";
      req.on("data", (d) => (text += d));
      req.on("end", () => {
        seen.auth = req.headers.authorization;
        seen.body = JSON.parse(text);
        res.writeHead(ok ? 201 : 500, { "content-type": "application/json" });
        res.end(JSON.stringify(ok
          ? { success: true, data: { id: "1", name: "my-app", gotrue_port: 9900, postgrest_port: 3100, gotrue_url: null, postgrest_url: null, anon_key: "SECRET-a", service_role_key: "SECRET-s", database_url: "postgresql://SECRET-d" } }
          : { success: false, error: "It did not work" }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    const create = (file: string, url = base) =>
      new Promise<{ code: number | null; out: string }>((resolve) => {
        const child = spawn("node", [path.join(scripts, "create-project.mjs"), "my-app", "My app", file, "--site-url=https://a.example.com"], {
          env: { ...process.env, LITEBASE_URL: url, LITEBASE_API_TOKEN: "TOKEN-value" },
        });
        let out = "";
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (out += d));
        child.on("close", (code) => resolve({ code, out }));
      });
    try {
      const file = path.join(work, "my-app.env");
      const made = await create(file);
      expect(made.code, made.out).toBe(0);
      expect(made.out).not.toMatch(/SECRET|TOKEN/);
      expect(seen).toEqual({ auth: "Bearer TOKEN-value", body: { name: "my-app", displayName: "My app", siteUrl: "https://a.example.com" } });
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(readFileSync(file, "utf8")).toContain("SERVICE_ROLE_KEY=SECRET-s\n");

      delete seen.body;
      expect((await create(file)).code).toBe(1);
      expect(seen.body, "an existing file stops it before anything is created").toBeUndefined();
      expect((await create(path.join(work, "b.env"), "http://studio.example.com")).code).toBe(1);
      ok = false;
      const failed = await create(path.join(work, "c.env"));
      expect([failed.code, failed.out.includes("It did not work")]).toEqual([1, true]);
    } finally {
      server.close();
    }
  });

  test("database passwords never appear in the server log", async () => {
    const { scramVerifier } = await import("@/lib/provision");
    const verifier = scramVerifier("a-secret-password");
    await sql("postgres", `CREATE ROLE lbs_verifier LOGIN PASSWORD '${verifier}'`);
    await sql("postgres", "SELECT 1", { user: "lbs_verifier", password: "a-secret-password" });
    await expect(sql("postgres", "SELECT 1", { user: "lbs_verifier", password: "wrong" })).rejects.toThrow(/authentication failed/);
    await sql("postgres", "DROP ROLE lbs_verifier");

    const log = readFileSync(process.env.TEST_PG_LOG!, "utf8");
    expect(log).toContain("CREATE ROLE lbs_verifier");
    expect(log).not.toContain("a-secret-password");
  });
});

chmodSync(path.join(__dirname, "bin/age"), 0o755);
