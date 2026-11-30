// Creating, starting and deleting a project. Each step either finishes or
// reports an error; a project is "active" only when its services are running.
import crypto from "node:crypto";
import { createProjectPool, metaPool, query, queryOne, withTransaction } from "@/lib/db";
import {
  checkServiceSettings,
  createProjectContainers,
  getContainerStatus,
  nextFreePorts,
  projectContainersExist,
  removeProjectContainers,
  startProjectContainers,
} from "@/lib/docker";
import { EMAIL_TEMPLATE_TYPES } from "@/lib/email-templates";
import { getGlobalSmtpConfig } from "@/lib/global-config";
import { generateProjectKeys } from "@/lib/jwt";
import {
  createProjectDatabase,
  dropProjectDatabase,
  newPasswords,
  projectRoles,
  type DbPasswords,
} from "@/lib/provision";
import type { ServiceConfig } from "@/lib/service-env";
import type { AuthProviders, Project, SmtpConfig } from "@/lib/types";

export class ProjectError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

// With this limit, every PostgreSQL name built from it stays under 63 bytes.
const NAME_RE = /^[a-z][a-z0-9-]{1,48}[a-z0-9]$/;

export function validateProjectName(name: unknown): string | null {
  return typeof name === "string" && NAME_RE.test(name)
    ? null
    : "Name must be 3-50 characters: lowercase letters, numbers and hyphens, starting with a letter";
}

/** Empty means "not set". Anything else must be a plain http(s) address. */
export function cleanUrl(value: unknown, label: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  try {
    const url = new URL(String(value).trim());
    if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) {
      return url.toString().replace(/\/$/, "");
    }
  } catch {
    // Reported below.
  }
  throw new ProjectError(`${label} must be a full http(s) address`, 400);
}

export function projectPasswords(project: Project): DbPasswords | null {
  const { db_owner_password: owner, db_auth_password: auth, db_rest_password: rest } = project;
  return owner && auth && rest ? { owner, auth, rest } : null;
}

/** The account the app and the SQL editor use. Older projects use the shared one. */
export function ownerAccount(project: Project) {
  const passwords = projectPasswords(project);
  return passwords
    ? { user: projectRoles(project.name).owner, password: passwords.owner }
    : undefined;
}

interface AuthRow extends Project, SmtpConfig {
  readonly site_url: string | null;
  readonly auth_enable_signup: boolean;
  readonly auth_autoconfirm: boolean;
  readonly auth_jwt_expiry: number;
  readonly auth_redirect_urls: string[] | null;
  readonly auth_providers: AuthProviders | null;
}

/** Everything the services need, from the database. Project SMTP settings win over the defaults. */
export async function loadServiceConfig(id: string): Promise<ServiceConfig> {
  const row = await queryOne<AuthRow>("SELECT * FROM projects WHERE id = $1", [id]);
  if (!row) throw new ProjectError("Project not found", 404);
  // A project with its own server never mixes in the default server's login.
  const smtp = row.smtp_host ? row : await getGlobalSmtpConfig();
  const templates = await query<{ template_type: string; subject: string }>(
    "SELECT template_type, subject FROM email_templates WHERE project_id = $1 AND template_type = ANY($2)",
    [id, [...EMAIL_TEMPLATE_TYPES]],
  );
  return {
    id: row.id,
    name: row.name,
    dbName: row.database_name,
    passwords: projectPasswords(row),
    jwtSecret: row.jwt_secret,
    gotruePort: row.gotrue_port,
    postgrestPort: row.postgrest_port,
    gotrueUrl: row.gotrue_url ?? `http://localhost:${row.gotrue_port}`,
    siteUrl: row.site_url,
    enableSignup: row.auth_enable_signup,
    autoconfirm: row.auth_autoconfirm,
    jwtExpiry: row.auth_jwt_expiry,
    redirectUrls: row.auth_redirect_urls ?? [],
    providers: row.auth_providers ?? {},
    smtp,
    templateSubjects: Object.fromEntries(
      templates.rows.map((t) => [t.template_type, t.subject]),
    ),
  };
}

async function databaseExists(dbName: string): Promise<boolean> {
  return (await metaPool.query("SELECT 1 FROM pg_database WHERE datname = $1", [dbName])).rowCount === 1;
}

async function rolesExist(name: string): Promise<boolean> {
  return ((await metaPool.query("SELECT 1 FROM pg_roles WHERE rolname = ANY($1)", [
    Object.values(projectRoles(name)),
  ])).rowCount ?? 0) > 0;
}

export interface NewProject {
  readonly name: string;
  readonly displayName: string;
  readonly gotrueUrl: string | null;
  readonly postgrestUrl: string | null;
  readonly siteUrl: string | null;
}

/**
 * GoTrue creates its tables when it starts. Without them nobody can sign in, and
 * the app cannot refer to users yet.
 */
async function waitForAuthTables(dbName: string): Promise<void> {
  const interval = Number(process.env.LITEBASE_START_CHECK_MS ?? 1000);
  const pool = createProjectPool(dbName);
  try {
    for (let i = 0; i < 30; i++) {
      const found = await pool.query<{ ready: boolean }>(
        "SELECT to_regclass('auth.users') IS NOT NULL AS ready",
      );
      if (found.rows[0]?.ready) return;
      await new Promise((resolve) => setTimeout(resolve, interval));
    }
  } finally {
    await pool.end();
  }
  throw new Error("GoTrue did not create its tables. Check its container logs.");
}

export async function createProject(input: NewProject): Promise<Project> {
  checkServiceSettings();
  const dbName = `litebase_${input.name.replace(/-/g, "_")}`;
  const passwords = newPasswords();
  const jwtSecret = crypto.randomBytes(32).toString("hex");
  const { anonKey, serviceRoleKey } = generateProjectKeys(jwtSecret);

  // Reserve the name and ports first. The lock lets one request choose at a time.
  const project = await withTransaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('litebase.projects'))");
    const used = await client.query<{ name: string; gotrue_port: number; postgrest_port: number }>(
      "SELECT name, gotrue_port, postgrest_port FROM projects",
    );
    if (used.rows.some((p) => p.name === input.name)) {
      throw new ProjectError("A project with this name already exists", 409);
    }
    // Cleanup after a failure must only ever remove things this request created.
    if ((await databaseExists(dbName)) || (await rolesExist(input.name)) ||
        (await projectContainersExist(input.name))) {
      throw new ProjectError(
        "A database, account or container with this name already exists. Nothing was changed.",
        409,
      );
    }
    const ports = nextFreePorts(used.rows);
    const result = await client.query<Project>(
      `INSERT INTO projects (
         name, display_name, database_name, jwt_secret, anon_key, service_role_key,
         gotrue_port, postgrest_port, gotrue_url, postgrest_url, site_url,
         db_owner_password, db_auth_password, db_rest_password,
         auth_autoconfirm, status
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,false,'creating')
       RETURNING *`,
      [
        input.name, input.displayName, dbName, jwtSecret, anonKey, serviceRoleKey,
        ports.gotruePort, ports.postgrestPort, input.gotrueUrl, input.postgrestUrl, input.siteUrl,
        passwords.owner, passwords.auth, passwords.rest,
      ],
    );
    return result.rows[0]!;
  });

  try {
    await createProjectDatabase(metaPool, createProjectPool, project.name, dbName, passwords);
    const ids = await createProjectContainers(await loadServiceConfig(project.id));
    await waitForAuthTables(dbName);
    const active = await queryOne<Project>(
      `UPDATE projects SET status = 'active', gotrue_container_id = $2,
         postgrest_container_id = $3, updated_at = now() WHERE id = $1 RETURNING *`,
      [project.id, ids.gotrueContainerId, ids.postgrestContainerId],
    );
    return active!;
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Unknown error";
    try {
      await removeResources(project);
      await query("DELETE FROM projects WHERE id = $1", [project.id]);
    } catch (cleanupError) {
      const detail = cleanupError instanceof Error ? cleanupError.message : "Unknown error";
      await query(
        "UPDATE projects SET status = 'error', last_error = $2, updated_at = now() WHERE id = $1",
        [project.id, `${reason} | Cleanup failed: ${detail}`],
      );
      throw new ProjectError(
        `The project was not created: ${reason} Some parts could not be removed. Delete the project to try again.`,
        500,
      );
    }
    throw new ProjectError(`The project was not created, and everything was removed: ${reason}`, 500);
  }
}

async function removeResources(project: Project): Promise<void> {
  await removeProjectContainers(project.name);
  await dropProjectDatabase(metaPool, project.name, project.database_name);
}

/** On failure the project stays listed as "error", so deleting can be tried again. */
export async function deleteProject(project: Project): Promise<void> {
  await query("UPDATE projects SET status = 'deleting', updated_at = now() WHERE id = $1", [project.id]);
  try {
    await removeResources(project);
    await query("DELETE FROM projects WHERE id = $1", [project.id]);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Unknown error";
    await query(
      "UPDATE projects SET status = 'error', last_error = $2, updated_at = now() WHERE id = $1",
      [project.id, `Delete failed: ${reason}`],
    );
    throw new ProjectError(`The project was not fully deleted: ${reason} Try again.`, 500);
  }
}

export async function resumeProject(project: Project): Promise<Project> {
  if (project.status !== "paused") {
    throw new ProjectError("Only a paused project can be resumed", 409);
  }
  const statuses = await Promise.all(
    [project.gotrue_container_id, project.postgrest_container_id].map((cid) =>
      cid ? getContainerStatus(cid) : "not_found",
    ),
  );
  if (statuses.includes("not_found")) {
    throw new ProjectError("A service container is missing. It was not recreated automatically.", 409);
  }
  await startProjectContainers(project.name);
  return (await queryOne<Project>(
    "UPDATE projects SET status = 'active', updated_at = now() WHERE id = $1 RETURNING *",
    [project.id],
  ))!;
}

export function errorResponse(error: unknown, fallback: string): Response {
  const known = error instanceof ProjectError;
  if (!known) console.error(fallback, error);
  return Response.json(
    { success: false, error: known ? error.message : fallback },
    { status: known ? error.status : 500 },
  );
}
