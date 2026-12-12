// Adopting a project that something else created, such as a Docker Compose file.
// Nothing is moved, restarted, recreated or re-keyed. LiteBase reads the settings
// of the running containers, checks that they belong together, and keeps a record.
import { randomUUID } from "node:crypto";
import { adminHostName, closeAdminNetwork, openAdminNetwork } from "@/lib/adopted-network";
import { createProjectPool, query, queryOne, withTransaction } from "@/lib/db";
import { docker } from "@/lib/docker";
import { verifyJwt } from "@/lib/jwt";
import { ProjectError } from "@/lib/errors";
import type {
  AdoptionReport,
  AdoptProjectRequest,
  AuthSettings,
  Project,
} from "@/lib/types";

type Env = Readonly<Record<string, string | undefined>>;

interface Found {
  readonly service: string;
  readonly name: string;
  readonly image: string;
  readonly env: Env;
  /** For each of its networks, every name that means this container there. */
  readonly hosts: Readonly<Record<string, readonly string[]>>;
}

const bad = (message: string) => new ProjectError(`${message}. Nothing was changed.`, 409);

async function readContainer(service: string, name: unknown): Promise<Found> {
  if (typeof name !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) {
    throw new ProjectError(`Give the name of the ${service} container`, 400);
  }
  const info = await docker.getContainer(name).inspect().catch((error: { statusCode?: number }) => {
    if (error.statusCode === 404) throw bad(`There is no container named ${name}`);
    throw error;
  });
  // An ID would stop matching when the container is upgraded.
  if (info.Name !== `/${name}`) throw bad(`${name} is not the container's full name`);
  if (!info.State.Running) throw bad(`${name} is not running`);
  return {
    service,
    name,
    image: info.Config.Image,
    env: readEnv(info.Config.Env ?? []),
    hosts: Object.fromEntries(Object.entries(info.NetworkSettings.Networks).map(([network, n]) => [network, [
      name, ...(n.Aliases ?? []), ...((n as { DNSNames?: string[] | null }).DNSNames ?? []), n.IPAddress,
    ].filter(Boolean)])),
  };
}

const readEnv = (lines: readonly string[]): Env =>
  Object.fromEntries(lines.map((line) => {
    const at = line.indexOf("=");
    return [line.slice(0, at), line.slice(at + 1)];
  }));

interface Login {
  readonly service: string;
  readonly database: string;
  readonly user: string;
  readonly password: string;
}

/**
 * The database a service really uses, and its account there. It must be in the
 * given container, on a network that both share: two stacks made from one file
 * use the same names on different networks.
 */
function loginOf(found: Found, setting: string, database: Found): Login {
  let url: URL;
  try {
    url = new URL(found.env[setting] ?? "");
  } catch {
    throw bad(`${found.name} has no usable ${setting}`);
  }
  if (!Object.keys(found.hosts).some((network) => database.hosts[network]?.includes(url.hostname))) {
    throw bad(`${found.name} uses another database server, not ${database.name}`);
  }
  return {
    service: found.name,
    database: decodeURIComponent(url.pathname.slice(1)),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  };
}

interface Inspection {
  readonly report: AdoptionReport;
  readonly jwtSecret: string;
  readonly anonKey: string;
  readonly serviceRoleKey: string;
  readonly adminUser: string;
  readonly adminPassword: string;
  readonly logins: readonly Login[];
  readonly containers: AdoptProjectRequest["containers"];
}

async function inspect(input: AdoptProjectRequest): Promise<Inspection> {
  const { containers } = input;
  if (!containers || typeof containers !== "object") throw new ProjectError("Give the container names", 400);
  const database = await readContainer("database", containers.database);
  const auth = await readContainer("auth", containers.auth);
  const rest = await readContainer("rest", containers.rest);
  const storage = containers.storage ? await readContainer("storage", containers.storage) : null;
  const gateway = containers.gateway ? await readContainer("gateway", containers.gateway) : null;
  const all = [database, auth, rest, storage, gateway].filter((c) => c !== null);
  if (new Set(all.map((c) => c.name)).size !== all.length) throw bad("The same container was given twice");
  // An older Studio on this server would treat these names as its own.
  const ownName = all.find((c) => /^litebase-(gotrue|postgrest|storage|gateway)-/.test(c.name));
  if (ownName) throw bad(`${ownName.name} was created by LiteBase, so it cannot be adopted`);

  // These checks catch a mix of two stacks, such as test and production.
  const logins = [
    loginOf(auth, "GOTRUE_DB_DATABASE_URL", database),
    loginOf(rest, "PGRST_DB_URI", database),
    ...(storage ? [loginOf(storage, "DATABASE_URL", database)] : []),
  ];
  const dbName = logins[0]!.database;
  if (!dbName || logins.some((login) => login.database !== dbName)) throw bad("The containers use different databases");
  const jwtSecret = auth.env.GOTRUE_JWT_SECRET;
  if (!jwtSecret) throw bad(`${auth.name} has no GOTRUE_JWT_SECRET`);
  if (rest.env.PGRST_JWT_SECRET !== jwtSecret || (storage && storage.env.AUTH_JWT_SECRET !== jwtSecret)) {
    throw bad("The containers use different JWT secrets");
  }
  const anonKey = input.anonKey ?? storage?.env.ANON_KEY ?? "";
  const serviceRoleKey = input.serviceRoleKey ?? storage?.env.SERVICE_KEY ?? "";
  if (verifyJwt(anonKey, jwtSecret)?.role !== "anon" || verifyJwt(serviceRoleKey, jwtSecret)?.role !== "service_role") {
    throw bad("The API keys are missing or do not match the JWT secret");
  }
  const adminUser = database.env.POSTGRES_USER ?? "postgres";
  const adminPassword = database.env.POSTGRES_PASSWORD;
  if (!adminPassword) throw bad(`${database.name} has no POSTGRES_PASSWORD`);

  const external = auth.env.API_EXTERNAL_URL ?? "";
  const publicUrl = /^https:\/\/[^/]+\/auth\/v1\/?$/.test(external) ? new URL(external).origin : null;
  return {
    report: {
      name: input.name,
      public_url: publicUrl,
      database_name: dbName,
      containers: all.map(({ service, name, image }) => ({ service, name, image })),
    },
    jwtSecret, anonKey, serviceRoleKey, adminUser, adminPassword, logins, containers,
  };
}

async function requireFree(input: AdoptProjectRequest): Promise<void> {
  const names = Object.values(input.containers).filter((n): n is string => typeof n === "string");
  const taken = await queryOne<{ name: string }>(
    `SELECT name FROM projects WHERE name = $1 OR db_container_id = ANY($2) OR gotrue_container_id = ANY($2)
       OR postgrest_container_id = ANY($2) OR storage_container_id = ANY($2) OR gateway_container_id = ANY($2)`,
    [input.name, names],
  );
  if (taken) throw bad(`The name or a container already belongs to the project ${taken.name}`);
}

type Target = Pick<Project, "database_name" | "db_host" | "db_admin_user" | "db_admin_password">;

/** The services' own accounts must work here. In another stack's database they do not. */
async function checkLogins(project: Target, logins: readonly Login[]): Promise<void> {
  for (const login of logins) {
    const pool = createProjectPool({ ...project, db_admin_user: login.user, db_admin_password: login.password });
    try {
      await pool.query("SELECT 1");
    } catch (error) {
      throw bad(`The database does not accept the account of ${login.service} (${error instanceof Error ? error.message : "unknown error"})`);
    } finally {
      await pool.end();
    }
  }
}

/** Reads the database through the new private network. Changes nothing in it. */
async function readDatabase(project: Target, hasStorage: boolean) {
  const pool = createProjectPool(project);
  try {
    const result = await pool.query<{
      version: string; system_id: string; superuser: boolean; has_users: boolean; has_files: boolean; owner: string | null; tables: number;
    }>(`SELECT current_setting('server_version') AS version,
          (SELECT system_identifier::text FROM pg_control_system()) AS system_id,
          (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser,
          to_regclass('auth.users') IS NOT NULL AS has_users,
          to_regclass('storage.objects') IS NOT NULL AS has_files,
          (SELECT tableowner FROM pg_tables WHERE schemaname = 'public' GROUP BY 1 ORDER BY count(*) DESC, 1 LIMIT 1) AS owner,
          (SELECT count(*)::int FROM pg_tables WHERE schemaname = 'public') AS tables`);
    const found = result.rows[0]!;
    if (!found.has_users) throw bad("The database has no auth.users table");
    // Backups need to read every table and every account.
    if (!found.superuser) throw bad("The database administrator is not a superuser");
    // Otherwise backups would leave the files out.
    if (found.has_files && !hasStorage && (await pool.query("SELECT 1 FROM storage.objects LIMIT 1")).rowCount) {
      throw bad("The database lists stored files. Give the storage container too");
    }
    const users = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM auth.users");
    return { ...found, users: users.rows[0]!.n };
  } finally {
    await pool.end();
  }
}

export async function adoptProject(input: AdoptProjectRequest): Promise<AdoptionReport> {
  const found = await inspect(input);
  await requireFree(input);
  if (input.dryRun) return found.report;

  const target = {
    database_name: found.report.database_name,
    db_host: adminHostName(input.name),
    db_admin_user: found.adminUser,
    db_admin_password: found.adminPassword,
  };
  const project = { id: randomUUID(), name: input.name };
  try {
    await openAdminNetwork(project, found.containers.database);
    const database = await readDatabase(target, Boolean(found.containers.storage));
    await checkLogins(target, found.logins);
    const base = found.report.public_url;
    await query(
      `INSERT INTO projects (
         id, name, display_name, database_name, jwt_secret, anon_key, service_role_key, management, status,
         public_url, gotrue_url, postgrest_url, db_host, db_admin_user, db_admin_password, db_owner_role, db_system_id,
         db_container_id, gotrue_container_id, postgrest_container_id, storage_container_id, gateway_container_id
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,'adopted','active',$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
      [
        project.id,
        input.name, input.displayName, target.database_name, found.jwtSecret, found.anonKey, found.serviceRoleKey,
        base, base && `${base}/auth/v1`, base && `${base}/rest/v1`,
        target.db_host, target.db_admin_user, target.db_admin_password, database.owner, database.system_id,
        found.containers.database, found.containers.auth, found.containers.rest,
        found.containers.storage ?? null, found.containers.gateway ?? null,
      ],
    );
    return {
      ...found.report,
      project_id: project.id,
      postgres_version: database.version,
      tables: database.tables,
      users: database.users,
    };
  } catch (error) {
    await closeAdminNetwork(project, found.containers.database);
    throw error;
  }
}

/** Forgets an adopted project. Its containers, data and keys stay as they are. */
export async function releaseProject(project: Project): Promise<void> {
  if (project.management !== "adopted") throw new ProjectError("This project was not adopted", 409);
  // First, so that a failure here keeps the record and this can simply run again.
  await closeAdminNetwork(project, project.db_container_id!);
  await withTransaction(async (client) => {
    // Turns off the database's protection for this one row and transaction.
    await client.query("SELECT set_config('litebase.release_project', $1, true)", [project.id]);
    await client.query("DELETE FROM projects WHERE id = $1", [project.id]);
  });
  // Another request may have opened it again in between.
  await closeAdminNetwork(project, project.db_container_id!);
}

/** The settings an adopted project really runs with, without secrets. */
export async function adoptedAuthSettings(project: Project): Promise<AuthSettings> {
  const info = await docker.getContainer(project.gotrue_container_id!).inspect();
  const env = readEnv(info.Config.Env ?? []);
  const providers = (["google", "apple"] as const).flatMap((name) => {
    const prefix = `GOTRUE_EXTERNAL_${name.toUpperCase()}`;
    const enabled = env[`${prefix}_ENABLED`];
    return enabled === undefined ? [] : [[name, {
      enabled: enabled === "true",
      client_id: env[`${prefix}_CLIENT_ID`] ?? "",
      has_secret: Boolean(env[`${prefix}_SECRET`]),
    }] as const];
  });
  return {
    read_only: true,
    site_url: env.GOTRUE_SITE_URL ?? null,
    auth_providers: Object.fromEntries(providers),
    auth_sms_hook: env.GOTRUE_HOOK_SEND_SMS_URI
      ? {
          enabled: env.GOTRUE_HOOK_SEND_SMS_ENABLED === "true",
          url: env.GOTRUE_HOOK_SEND_SMS_URI,
          has_secret: Boolean(env.GOTRUE_HOOK_SEND_SMS_SECRETS),
        }
      : null,
    auth_enable_signup: env.GOTRUE_DISABLE_SIGNUP !== "true",
    auth_autoconfirm: env.GOTRUE_MAILER_AUTOCONFIRM === "true",
    auth_jwt_expiry: Number(env.GOTRUE_JWT_EXP ?? 3600),
    auth_redirect_urls: (env.GOTRUE_URI_ALLOW_LIST ?? "").split(",").filter(Boolean),
    smtp_host: env.GOTRUE_SMTP_HOST ?? null,
    smtp_port: Number(env.GOTRUE_SMTP_PORT ?? 587),
    smtp_user: env.GOTRUE_SMTP_USER ?? null,
    smtp_pass: env.GOTRUE_SMTP_PASS ? "••••••••" : null,
    smtp_from: env.GOTRUE_SMTP_ADMIN_EMAIL ?? null,
    smtp_from_name: env.GOTRUE_SMTP_SENDER_NAME ?? null,
  };
}
