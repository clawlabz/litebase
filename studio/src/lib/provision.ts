// Creates and removes a project's database and its accounts:
//   owner  the app's own connection, and the Studio SQL editor
//   auth   GoTrue; owns the auth schema
//   rest   PostgREST; can only switch to anon, authenticated or service_role
//   storage  only with file storage: storage-api; owns the storage schema
// None of them can create roles or databases, or connect to another project.
import crypto from "node:crypto";
import { Client, type Pool } from "pg";
import { DATABASE_INIT_SQL } from "@/lib/gotrue-init";

export interface DbPasswords {
  readonly owner: string;
  readonly auth: string;
  readonly rest: string;
}

const literal = (s: string) => Client.prototype.escapeLiteral(s);
const ident = (s: string) => Client.prototype.escapeIdentifier(s);

export function projectRoles(name: string) {
  const base = `lb_${name.replace(/-/g, "_")}`;
  return { owner: `${base}_owner`, auth: `${base}_auth`, rest: `${base}_rest`, storage: `${base}_storage` } as const;
}

export const newSecret = () => crypto.randomBytes(24).toString("hex");

export function newPasswords(): DbPasswords {
  return { owner: newSecret(), auth: newSecret(), rest: newSecret() };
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
        OR d.datname IN (SELECT database_name FROM litebase.projects WHERE management = 'litebase'))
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
    await client.query(DATABASE_INIT_SQL);
    await client.query(projectGrantsSql(roles));
    const admin = await client.query<{ rolsuper: boolean }>(
      "SELECT rolsuper FROM pg_roles WHERE rolname = current_user",
    );
    // Only superusers can create event triggers. Without them, run
    // NOTIFY pgrst, 'reload schema' after changing tables.
    if (admin.rows[0]?.rolsuper) await client.query(RELOAD_API_SQL);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

/**
 * Tells PostgREST when tables, functions or permissions change, so they show up
 * in the API at once. Temporary tables and materialized view refreshes are
 * ignored. The functions run as whoever made the change, and only the
 * administrator can replace them.
 */
const RELOAD_API_SQL = `
  CREATE SCHEMA litebase_internal;
  CREATE FUNCTION litebase_internal.reload_api_on_change() RETURNS event_trigger
    LANGUAGE plpgsql SET search_path = '' AS $$
  BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_event_trigger_ddl_commands()
                WHERE schema_name IS DISTINCT FROM 'pg_temp'
                  AND command_tag <> 'REFRESH MATERIALIZED VIEW') THEN
      NOTIFY pgrst, 'reload schema';
    END IF;
  END $$;
  CREATE FUNCTION litebase_internal.reload_api_on_drop() RETURNS event_trigger
    LANGUAGE plpgsql SET search_path = '' AS $$
  BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_event_trigger_dropped_objects() WHERE NOT is_temporary) THEN
      NOTIFY pgrst, 'reload schema';
    END IF;
  END $$;
  CREATE EVENT TRIGGER litebase_reload_api_on_change ON ddl_command_end
    EXECUTE FUNCTION litebase_internal.reload_api_on_change();
  CREATE EVENT TRIGGER litebase_reload_api_on_drop ON sql_drop
    EXECUTE FUNCTION litebase_internal.reload_api_on_drop();
`;

/** The account storage-api uses. It creates and upgrades its own tables. */
export async function createStorageAccount(
  admin: Pool,
  connect: (dbName: string) => Pool,
  name: string,
  dbName: string,
  password: string,
): Promise<void> {
  const version = await admin.query<{ n: number }>("SELECT current_setting('server_version_num')::int AS n");
  if ((version.rows[0]?.n ?? 0) < 160000) throw new Error("File storage needs PostgreSQL 16 or newer");
  const roles = projectRoles(name);
  const storage = ident(roles.storage);
  await admin.query(
    `CREATE ROLE ${storage} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
      PASSWORD ${literal(scramVerifier(password))}`,
  );
  await admin.query(`GRANT ${storage} TO CURRENT_USER`);
  // It answers each request as the caller, so policies on files apply.
  await admin.query(`GRANT anon, authenticated, service_role TO ${storage}`);
  // The app may write policies for files. SET FALSE: it still cannot become
  // service_role through this account.
  await admin.query(`GRANT ${storage} TO ${ident(roles.owner)} WITH INHERIT TRUE, SET FALSE`);
  // storage-api runs "CREATE SCHEMA IF NOT EXISTS", which needs CREATE.
  await admin.query(`GRANT CONNECT, CREATE ON DATABASE ${ident(dbName)} TO ${storage}`);
  await admin.query(`ALTER ROLE ${storage} IN DATABASE ${ident(dbName)} SET search_path = storage`);
  const pool = connect(dbName);
  try {
    await pool.query(`CREATE SCHEMA storage AUTHORIZATION ${storage}`);
    await pool.query(`GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role, ${ident(roles.owner)}`);
  } finally {
    await pool.end();
  }
}

/** Undoes createStorageAccount. Only for a project whose storage never worked. */
export async function dropStorageAccount(
  admin: Pool,
  connect: (dbName: string) => Pool,
  name: string,
  dbName: string,
): Promise<void> {
  const storage = ident(projectRoles(name).storage);
  const exists = await admin.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [projectRoles(name).storage]);
  if (exists.rowCount === 0) return;
  const pool = connect(dbName);
  try {
    await pool.query(`DROP OWNED BY ${storage} CASCADE`);
  } finally {
    await pool.end();
  }
  await admin.query(`DROP ROLE ${storage}`);
}

function projectGrantsSql(roles: ReturnType<typeof projectRoles>): string {
  const owner = ident(roles.owner);
  const auth = ident(roles.auth);
  return `
    -- GoTrue creates and upgrades its own tables here, so its account owns the
    -- schema. Everyone else needs USAGE to call auth.uid() in policies.
    CREATE SCHEMA auth AUTHORIZATION ${auth};
    GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role, ${owner};
    -- The app can refer to users in foreign keys, but cannot read them. The
    -- tables do not exist yet, so this has to cover all of them.
    ALTER DEFAULT PRIVILEGES FOR ROLE ${auth} IN SCHEMA auth GRANT REFERENCES ON TABLES TO ${owner};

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
  for (const role of [roles.storage, roles.rest, roles.auth, roles.owner]) {
    await admin.query(`DROP ROLE IF EXISTS ${ident(role)}`);
  }
}
