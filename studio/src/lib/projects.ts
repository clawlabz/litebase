// Creating, starting and deleting a project. Each step either finishes or
// reports an error; a project is "active" only when its services are running.
import crypto from "node:crypto";
import type { PoolClient } from "pg";
import { createLocalPool, createProjectPool, metaPool, query, queryOne, queryProjectDb, withTransaction } from "@/lib/db";
import {
  checkServiceSettings,
  createGatewayContainer,
  createProjectContainers,
  createStorageContainer,
  getContainerStatus,
  nextFreeGatewayPort,
  nextFreePorts,
  projectContainersExist,
  removeProjectContainers,
  startProjectContainers,
  stopProjectContainers,
} from "@/lib/docker";
import { ProjectError } from "@/lib/errors";
import { EMAIL_TEMPLATE_TYPES } from "@/lib/email-templates";
import { checkPublicUrl } from "@/lib/gateway";
import { getGlobalSmtpConfig } from "@/lib/global-config";
import { generateProjectKeys } from "@/lib/jwt";
import {
  createProjectDatabase,
  createStorageAccount,
  dropProjectDatabase,
  newPasswords,
  newSecret,
  projectRoles,
  type DbPasswords,
} from "@/lib/provision";
import type { ServiceConfig } from "@/lib/service-env";
import type { AddServicesRequest, AuthProviders, Project, SmsHook, SmtpConfig } from "@/lib/types";

export { ProjectError };

/** Adopted projects are watched, never changed. The database enforces this too. */
export function requireManaged(project: Pick<Project, "management" | "display_name">): void {
  if (project.management !== "adopted") return;
  throw new ProjectError(
    `${project.display_name} was adopted, so LiteBase does not change it. Make this change where its containers are managed.`,
    409,
  );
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

/** The account the app uses. Older projects use the shared one. */
export function ownerAccount(project: Project) {
  const passwords = projectPasswords(project);
  return passwords
    ? { user: projectRoles(project.name).owner, password: passwords.owner }
    : undefined;
}

/** Who the SQL editor is. In an adopted project, the role that owns its tables. */
export function sqlAccount(project: Project) {
  if (project.management !== "adopted") return ownerAccount(project);
  return project.db_owner_role ? { role: project.db_owner_role } : undefined;
}

/** Adds a table or column. An adopted project's app must own what it uses. */
export async function changeTables(project: Project, sql: string): Promise<void> {
  if (project.management !== "adopted") {
    await queryProjectDb(project, sql);
    return;
  }
  const pool = createProjectPool(project, sqlAccount(project));
  try {
    await pool.query(sql);
  } finally {
    await pool.end();
  }
}

/** One public address can only lead to one project. Call it while holding the projects lock. */
export async function requireFreeAddress(client: PoolClient, publicUrl: string | null, projectId: string | null): Promise<void> {
  if (!publicUrl) return;
  const other = await client.query<{ name: string }>(
    "SELECT name FROM projects WHERE public_url = $1 AND id IS DISTINCT FROM $2", [publicUrl, projectId],
  );
  if (other.rows[0]) throw new ProjectError(`${publicUrl} already belongs to the project ${other.rows[0].name}`, 409);
}

interface AuthRow extends Project, SmtpConfig {
  readonly site_url: string | null;
  readonly auth_enable_signup: boolean;
  readonly auth_autoconfirm: boolean;
  readonly auth_jwt_expiry: number;
  readonly auth_redirect_urls: string[] | null;
  readonly auth_providers: AuthProviders | null;
  readonly auth_sms_hook: SmsHook | null;
}

/** Everything the services need, from the database. Project SMTP settings win over the defaults. */
export async function loadServiceConfig(id: string): Promise<ServiceConfig> {
  const row = await queryOne<AuthRow>("SELECT * FROM projects WHERE id = $1", [id]);
  if (!row) throw new ProjectError("Project not found", 404);
  requireManaged(row);
  const passwords = projectPasswords(row);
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
    passwords: passwords && { ...passwords, storage: row.db_storage_password },
    jwtSecret: row.jwt_secret,
    anonKey: row.anon_key,
    serviceRoleKey: row.service_role_key,
    gotruePort: row.gotrue_port!,
    postgrestPort: row.postgrest_port!,
    gatewayPort: row.gateway_port,
    publicUrl: row.public_url,
    gotrueUrl: row.gotrue_url ?? `http://localhost:${row.gotrue_port}`,
    siteUrl: row.site_url,
    enableSignup: row.auth_enable_signup,
    autoconfirm: row.auth_autoconfirm,
    jwtExpiry: row.auth_jwt_expiry,
    redirectUrls: row.auth_redirect_urls ?? [],
    providers: row.auth_providers ?? {},
    smsHook: row.auth_sms_hook,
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
  readonly services?: NewServices;
}

export interface NewServices {
  readonly storage: boolean;
  readonly gateway: boolean;
  readonly publicUrl: string | null;
}

/** Storage and a public address both need the gateway. */
export function readServices(body: AddServicesRequest): NewServices {
  for (const key of ["storage", "gateway"] as const) {
    if (body[key] !== undefined && typeof body[key] !== "boolean") {
      throw new ProjectError(`${key} must be true or false`, 400);
    }
  }
  const publicUrl = cleanUrl(body.publicUrl, "Public address");
  if (publicUrl) checkPublicUrl(publicUrl);
  const storage = body.storage === true;
  return { storage, publicUrl, gateway: storage || body.gateway === true || publicUrl !== null };
}

/**
 * GoTrue creates its tables when it starts. Without them nobody can sign in, and
 * the app cannot refer to users yet.
 */
async function waitForTable(dbName: string, table: string, service: string): Promise<void> {
  const interval = Number(process.env.LITEBASE_START_CHECK_MS ?? 1000);
  const pool = createLocalPool(dbName);
  try {
    for (let i = 0; i < 30; i++) {
      const found = await pool.query<{ ready: boolean }>(
        "SELECT to_regclass($1) IS NOT NULL AS ready",
        [table],
      );
      if (found.rows[0]?.ready) return;
      await new Promise((resolve) => setTimeout(resolve, interval));
    }
  } finally {
    await pool.end();
  }
  throw new Error(`${service} did not create its tables. Check its container logs.`);
}

export type UsedName = Pick<Project, "name" | "gotrue_port" | "postgrest_port" | "gateway_port">;

const NO_SERVICES: NewServices = { storage: false, gateway: false, publicUrl: null };

export async function createProject(input: NewProject): Promise<Project> {
  const services = input.services ?? NO_SERVICES;
  if (services.gateway && (input.gotrueUrl || input.postgrestUrl)) {
    throw new ProjectError("With a gateway, set only the public address", 400);
  }
  checkServiceSettings();
  const dbName = `litebase_${input.name.replace(/-/g, "_")}`;
  const passwords = newPasswords();
  const jwtSecret = crypto.randomBytes(32).toString("hex");
  const { anonKey, serviceRoleKey } = generateProjectKeys(jwtSecret);

  // Reserve the name and ports first. The lock lets one request choose at a time.
  const project = await withTransaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('litebase.projects'))");
    const used = await client.query<UsedName>(
      "SELECT name, gotrue_port, postgrest_port, gateway_port FROM projects",
    );
    if (used.rows.some((p) => p.name === input.name)) {
      throw new ProjectError("A project with this name already exists", 409);
    }
    await requireFreeAddress(client, services.publicUrl, null);
    // Cleanup after a failure must only ever remove things this request created.
    if ((await databaseExists(dbName)) || (await rolesExist(input.name)) ||
        (await projectContainersExist(input.name))) {
      throw new ProjectError(
        "A database, account or container with this name already exists. Nothing was changed.",
        409,
      );
    }
    const ports = nextFreePorts(used.rows);
    const gateway = services.gateway ? gatewayColumns(nextFreeGatewayPort(used.rows), services.publicUrl) : null;
    const result = await client.query<Project>(
      `INSERT INTO projects (
         name, display_name, database_name, jwt_secret, anon_key, service_role_key,
         gotrue_port, postgrest_port, gotrue_url, postgrest_url, site_url,
         db_owner_password, db_auth_password, db_rest_password,
         gateway_port, public_url, db_storage_password, auth_autoconfirm, status
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,false,'creating')
       RETURNING *`,
      [
        input.name, input.displayName, dbName, jwtSecret, anonKey, serviceRoleKey,
        ports.gotruePort, ports.postgrestPort, gateway?.gotrueUrl ?? input.gotrueUrl,
        gateway?.postgrestUrl ?? input.postgrestUrl, input.siteUrl,
        passwords.owner, passwords.auth, passwords.rest,
        gateway?.port ?? null, gateway?.publicUrl ?? null, services.storage ? newSecret() : null,
      ],
    );
    return result.rows[0]!;
  });

  try {
    await createProjectDatabase(metaPool, createLocalPool, project.name, dbName, passwords);
    const config = await loadServiceConfig(project.id);
    const ids = await createProjectContainers(config);
    await waitForTable(dbName, "auth.users", "GoTrue");
    const storageId = services.storage ? await startStorage(config) : null;
    const gatewayId = services.gateway ? await createGatewayContainer(config) : null;
    const active = await queryOne<Project>(
      `UPDATE projects SET status = 'active', gotrue_container_id = $2,
         postgrest_container_id = $3, storage_container_id = $4, gateway_container_id = $5,
         updated_at = now() WHERE id = $1 RETURNING *`,
      [project.id, ids.gotrueContainerId, ids.postgrestContainerId, storageId, gatewayId],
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

export function gatewayColumns(port: number, publicUrl: string | null) {
  const base = publicUrl ?? `http://localhost:${port}`;
  return { port, publicUrl, gotrueUrl: `${base}/auth/v1`, postgrestUrl: `${base}/rest/v1` };
}

export async function startStorage(config: ServiceConfig): Promise<string> {
  await createStorageAccount(metaPool, createLocalPool, config.name, config.dbName, config.passwords!.storage!);
  const id = await createStorageContainer(config);
  await waitForTable(config.dbName, "storage.objects", "The storage service");
  return id;
}

async function removeResources(project: Project): Promise<void> {
  await removeProjectContainers(project.name);
  await dropProjectDatabase(metaPool, project.name, project.database_name);
}

/** On failure the project stays listed as "error", so deleting can be tried again. */
export async function deleteProject(project: Project): Promise<void> {
  requireManaged(project);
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

/** Throws unless every service is really stopped. */
export async function pauseProject(project: Project): Promise<Project> {
  requireManaged(project);
  if (project.status !== "active") throw new ProjectError("Only an active project can be paused", 409);
  await stopProjectContainers(project.name);
  return (await queryOne<Project>(
    "UPDATE projects SET status = 'paused', updated_at = now() WHERE id = $1 RETURNING *",
    [project.id],
  ))!;
}

export async function resumeProject(project: Project): Promise<Project> {
  requireManaged(project);
  if (project.status !== "paused") {
    throw new ProjectError("Only a paused project can be resumed", 409);
  }
  const optional = [project.storage_container_id, project.gateway_container_id].filter((cid) => cid !== null);
  const statuses = await Promise.all(
    [project.gotrue_container_id, project.postgrest_container_id, ...optional].map((cid) =>
      cid ? getContainerStatus(cid) : "not_found",
    ),
  );
  if (statuses.includes("not_found")) {
    throw new ProjectError("A service container is missing. It was not recreated automatically.", 409);
  }
  await startProjectContainers(project);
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
