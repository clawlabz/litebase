// Creates and removes a project's database and its three accounts:
//   owner  the app's own connection, and the Studio SQL editor
//   auth   GoTrue; owns the auth schema
//   rest   PostgREST; can only switch to anon, authenticated or service_role
// None of them can create roles or databases, or connect to another project.
import crypto from "node:crypto";
import { Client, type Pool } from "pg";
import { GOTRUE_INIT_SQL } from "@/lib/gotrue-init";

export interface DbPasswords {
  readonly owner: string;
  readonly auth: string;
  readonly rest: string;
}

const literal = (s: string) => Client.prototype.escapeLiteral(s);
const ident = (s: string) => Client.prototype.escapeIdentifier(s);

export function projectRoles(name: string) {
  const base = `lb_${name.replace(/-/g, "_")}`;
  return { owner: `${base}_owner`, auth: `${base}_auth`, rest: `${base}_rest` } as const;
}

export function newPasswords(): DbPasswords {
  const secret = () => crypto.randomBytes(24).toString("hex");
  return { owner: secret(), auth: secret(), rest: secret() };
}

/** PostgreSQL stores this instead of the password, so server logs never contain it. */
export function scramVerifier(password: string, salt = crypto.randomBytes(16)): string {
  const iterations = 4096;
  const hmac = (key: Buffer, text: string) =>
    crypto.createHmac("sha256", key).update(text).digest();
  const salted = crypto.pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const stored = crypto.createHash("sha256").update(hmac(salted, "Client Key")).digest();
  const server = hmac(salted, "Server Key");
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${stored.toString("base64")}:${server.toString("base64")}`;
}

/** LiteBase databases that any account on the server can still connect to. */
export async function openDatabases(admin: Pool): Promise<string[]> {
  const result = await admin.query<{ datname: string }>(
    `SELECT d.datname FROM pg_database d
      WHERE d.datallowconn AND (d.datname = current_database()
        OR d.datname IN (SELECT database_name FROM litebase.projects))
        AND EXISTS (
          SELECT 1 FROM aclexplode(COALESCE(d.datacl, acldefault('d', d.datdba))) a
           WHERE a.grantee = 0 AND a.privilege_type = 'CONNECT')
      ORDER BY 1`,
  );
  return result.rows.map((r) => r.datname);
}

export async function createProjectDatabase(
  admin: Pool,
  connect: (dbName: string) => Pool,
  name: string,
  dbName: string,
  passwords: DbPasswords,
): Promise<void> {
  const open = await openDatabases(admin);
  if (open.length > 0) {
    throw new Error(
      `Every account can still connect to: ${open.join(", ")}. Run scripts/harden-isolation.sh first.`,
    );
  }

  const roles = projectRoles(name);
  for (const key of ["owner", "auth", "rest"] as const) {
    const inherit = key === "rest" ? "NOINHERIT" : "INHERIT";
    await admin.query(
      `CREATE ROLE ${ident(roles[key])} LOGIN ${inherit} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
        PASSWORD ${literal(scramVerifier(passwords[key]))}`,
    );
  }
  // Studio manages users and tables, and its account is often not a superuser.
  await admin.query(`GRANT ${ident(roles.owner)}, ${ident(roles.auth)} TO CURRENT_USER`);
  await admin.query(`CREATE DATABASE ${ident(dbName)} OWNER ${ident(roles.owner)}`);
  await admin.query(`REVOKE ALL ON DATABASE ${ident(dbName)} FROM PUBLIC`);
  await admin.query(
    `GRANT CONNECT ON DATABASE ${ident(dbName)} TO CURRENT_USER, ${ident(roles.auth)}, ${ident(roles.rest)}`,
  );

  const pool = connect(dbName);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(GOTRUE_INIT_SQL);
    await client.query(projectGrantsSql(roles));
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

function projectGrantsSql(roles: ReturnType<typeof projectRoles>): string {
  const owner = ident(roles.owner);
  const auth = ident(roles.auth);
  return `
    -- GoTrue updates its own tables when it starts, so its account must own them.
    -- The schema comes first: a new table owner needs CREATE on it already.
    ALTER SCHEMA auth OWNER TO ${auth};
    DO $$
    DECLARE r record;
    BEGIN
      FOR r IN SELECT c.oid::regclass AS name, c.relkind FROM pg_class c
        WHERE c.relnamespace = 'auth'::regnamespace AND c.relkind IN ('r','p','v')
      LOOP
        EXECUTE format('ALTER %s %s OWNER TO %I', CASE r.relkind WHEN 'v' THEN 'VIEW' ELSE 'TABLE' END, r.name, ${literal(roles.auth)});
      END LOOP;
      FOR r IN SELECT p.oid::regprocedure AS name FROM pg_proc p WHERE p.pronamespace = 'auth'::regnamespace
      LOOP
        EXECUTE format('ALTER FUNCTION %s OWNER TO %I', r.name, ${literal(roles.auth)});
      END LOOP;
    END $$;

    -- The app can refer to users in foreign keys and policies, but cannot read them.
    GRANT USAGE ON SCHEMA auth TO ${owner};
    GRANT REFERENCES ON auth.users TO ${owner};

    ALTER SCHEMA public OWNER TO ${owner};
    REVOKE CREATE ON SCHEMA public FROM PUBLIC;
    GRANT USAGE ON SCHEMA public TO ${auth};

    -- The same API defaults as other LiteBase projects, for tables the app creates.
    -- Turn on row-level security for any table the API should not expose in full.
    ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} IN SCHEMA public GRANT SELECT ON TABLES TO anon;
    ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO authenticated;
    ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} IN SCHEMA public GRANT ALL ON TABLES TO service_role;
    ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} IN SCHEMA public GRANT USAGE ON SEQUENCES TO anon, authenticated, service_role;

    GRANT anon, authenticated, service_role TO ${ident(roles.rest)};
  `;
}

/** Removes the database and its accounts. Can be run again after a failure. */
export async function dropProjectDatabase(
  admin: Pool,
  name: string,
  dbName: string,
): Promise<void> {
  await admin.query(`DROP DATABASE IF EXISTS ${ident(dbName)} WITH (FORCE)`);
  const roles = projectRoles(name);
  for (const role of [roles.rest, roles.auth, roles.owner]) {
    await admin.query(`DROP ROLE IF EXISTS ${ident(role)}`);
  }
}
