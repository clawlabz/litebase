import { Pool, type PoolClient, type PoolConfig, type QueryResult } from "pg";
import type { Project } from "@/lib/types";

// ---------------------------------------------------------------------------
// Meta database pool (litebase_meta) -- shared across all API routes
// ---------------------------------------------------------------------------

const metaPool = new Pool({
  host: process.env.PG_HOST ?? "localhost",
  port: Number(process.env.PG_PORT ?? 5432),
  user: process.env.PG_USER ?? "postgres",
  password: process.env.PG_PASSWORD ?? "postgres",
  database: process.env.POSTGRES_DB ?? "litebase_meta",
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
  options: "-c search_path=litebase,public",
  ssl:
    process.env.NODE_ENV === "production" && process.env.PG_SSL !== "disable"
      ? { rejectUnauthorized: false }
      : undefined,
});

// Without this, losing an idle connection (a database restart, for example)
// would stop the whole Studio process. The pool opens a new one when needed.
metaPool.on("error", (error) => {
  console.error("Lost an idle metadata database connection:", error.message);
});

// ---------------------------------------------------------------------------
// Query helpers
// ---------------------------------------------------------------------------

export interface QueryParams {
  readonly text: string;
  readonly values?: readonly unknown[];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function query<T extends Record<string, any> = Record<string, unknown>>(
  sql: string,
  values?: readonly unknown[],
): Promise<QueryResult<T>> {
  try {
    return await metaPool.query<T>(sql, values as unknown[]);
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Unknown database error";
    throw new Error(`Meta DB query failed: ${message}`);
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function queryOne<T extends Record<string, any> = Record<string, unknown>>(
  sql: string,
  values?: readonly unknown[],
): Promise<T | null> {
  const result = await query<T>(sql, values);
  return result.rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// Connect to a *specific* project database (for admin operations)
// ---------------------------------------------------------------------------

/** Where a project's database is. Passing only a name would miss db_host. */
export type ProjectDb = Pick<
  Project,
  "database_name" | "db_host" | "db_admin_user" | "db_admin_password"
>;

interface Account {
  readonly user: string;
  readonly password: string;
}

/** Signs in as the administrator, then acts as this role from the start. */
interface ActAs {
  readonly role: string;
}

function openPool(config: PoolConfig): Pool {
  const pool = new Pool({
    max: 5,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
    ...config,
  });
  pool.on("error", (error) => {
    console.error("Lost an idle project database connection:", error.message);
  });
  return pool;
}

/** A database on LiteBase's own PostgreSQL server. */
export function createLocalPool(dbName: string, account?: Account): Pool {
  return openPool({
    host: process.env.PG_HOST ?? "localhost",
    port: Number(process.env.PG_PORT ?? 5432),
    user: account?.user ?? process.env.PG_USER ?? "postgres",
    password: account?.password ?? process.env.PG_PASSWORD ?? "postgres",
    database: dbName,
    ssl:
      process.env.NODE_ENV === "production" && process.env.PG_SSL !== "disable"
        ? { rejectUnauthorized: false }
        : undefined,
  });
}

/**
 * A project's database, as the administrator unless an account is given.
 * An adopted project has its own PostgreSQL server, on a private Docker network.
 */
export function createProjectPool(project: ProjectDb, account?: Account | ActAs): Pool {
  if (!project.db_host) {
    if (account && !("user" in account)) throw new Error("Only adopted projects use a role");
    return createLocalPool(project.database_name, account);
  }
  if (account && !("role" in account)) throw new Error("Adopted projects have no LiteBase account");
  return openPool({
    host: project.db_host,
    port: 5432,
    user: project.db_admin_user ?? undefined,
    password: project.db_admin_password ?? undefined,
    database: project.database_name,
    ...(account ? { options: `-c role=${account.role}` } : {}),
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function queryProjectDb<T extends Record<string, any> = Record<string, unknown>>(
  project: ProjectDb,
  sql: string,
  values?: readonly unknown[],
): Promise<QueryResult<T>> {
  const pool = createProjectPool(project);
  try {
    return await pool.query<T>(sql, values as unknown[]);
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Unknown database error";
    throw new Error(`Project DB (${project.database_name}) query failed: ${message}`);
  } finally {
    await pool.end();
  }
}

// ---------------------------------------------------------------------------
// Transaction helper
// ---------------------------------------------------------------------------

export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await metaPool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export { metaPool };
