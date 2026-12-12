// Adding file storage or a gateway to a project that is already running.
import { saveAndApply } from "@/lib/auth-settings";
import { createLocalPool, metaPool, query, queryOne, withTransaction } from "@/lib/db";
import {
  checkServiceSettings,
  createGatewayContainer,
  nextFreeGatewayPort,
  removeService,
  storageVolumeExists,
} from "@/lib/docker";
import {
  gatewayColumns,
  loadServiceConfig,
  ProjectError,
  projectPasswords,
  requireFreeAddress,
  requireManaged,
  startStorage,
  type NewServices,
  type UsedName,
} from "@/lib/projects";
import { dropStorageAccount, newSecret, projectRoles } from "@/lib/provision";
import type { Project } from "@/lib/types";

/**
 * Adds storage or a gateway to a project, or changes its public address. Sign-in
 * and data stay where they are, so apps that use the old addresses keep working.
 * A failure removes what this request added.
 */
export async function addServices(project: Project, wanted: NewServices): Promise<Project> {
  requireManaged(project);
  checkServiceSettings();
  // One at a time: undoing a second request would remove what the first one added.
  const client = await metaPool.connect();
  const key = `litebase.services.${project.id}`;
  try {
    const lock = await client.query<{ ok: boolean }>("SELECT pg_try_advisory_lock(hashtext($1)) AS ok", [key]);
    if (!lock.rows[0]!.ok) throw new ProjectError("Services of this project are being changed right now", 409);
    try {
      const current = await queryOne<Project>("SELECT * FROM projects WHERE id = $1", [project.id]);
      if (!current) throw new ProjectError("Project not found", 404);
      return await changeServices(current, wanted);
    } finally {
      await client.query("SELECT pg_advisory_unlock(hashtext($1))", [key]);
    }
  } finally {
    client.release();
  }
}

async function changeServices(project: Project, wanted: NewServices): Promise<Project> {
  if (project.status !== "active") throw new ProjectError("The project is not active", 409);
  if (!projectPasswords(project)) {
    throw new ProjectError("Projects made by older versions cannot use these services. Create a new project and move the data.", 409);
  }
  if (!wanted.gateway) throw new ProjectError("Choose a gateway, a public address or storage", 400);
  const addStorage = wanted.storage && !project.storage_container_id;
  const publicUrl = wanted.publicUrl ?? project.public_url;
  // The gateway keeps nothing, so a new one replaces it when its settings change.
  const newGateway = addStorage || !project.gateway_container_id || publicUrl !== project.public_url;
  if (!newGateway) return project;

  // Cleanup must only ever remove things this request created.
  if (addStorage) {
    const role = projectRoles(project.name).storage;
    const taken = await metaPool.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
    const schema = createLocalPool(project.database_name);
    try {
      const found = await schema.query("SELECT 1 FROM pg_namespace WHERE nspname = 'storage'");
      if (taken.rowCount || found.rowCount || (await storageVolumeExists(project.name))) {
        throw new ProjectError("Storage for this project already exists in part. Nothing was changed.", 409);
      }
    } finally {
      await schema.end();
    }
  }

  const before = project;
  const columns = [
    "gateway_port", "public_url", "gotrue_url", "postgrest_url", "db_storage_password",
    "storage_container_id", "gateway_container_id",
  ] as const;
  const write = (values: readonly unknown[]) => query(
    `UPDATE projects SET ${columns.map((c, i) => `${c} = $${i + 2}`).join(", ")}, updated_at = now() WHERE id = $1`,
    [project.id, ...values],
  );
  let storageStarted = false;
  let gatewayReplaced = false;
  await saveAndApply(
    project.id,
    async () => {
      await withTransaction(async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtext('litebase.projects'))");
        await requireFreeAddress(client, publicUrl, project.id);
        const used = await client.query<UsedName>(
          "SELECT name, gotrue_port, postgrest_port, gateway_port FROM projects",
        );
        const gateway = gatewayColumns(project.gateway_port ?? nextFreeGatewayPort(used.rows), publicUrl);
        await client.query(
          `UPDATE projects SET gateway_port = $2, public_url = $3, gotrue_url = $4, postgrest_url = $5,
             db_storage_password = COALESCE(db_storage_password, $6) WHERE id = $1`,
          [project.id, gateway.port, gateway.publicUrl, gateway.gotrueUrl, gateway.postgrestUrl,
            addStorage ? newSecret() : null],
        );
      });
      const config = await loadServiceConfig(project.id);
      if (addStorage) {
        storageStarted = true;
        await query("UPDATE projects SET storage_container_id = $2 WHERE id = $1", [project.id, await startStorage(config)]);
      }
      gatewayReplaced = true;
      await removeService(project.name, "gateway");
      await query("UPDATE projects SET gateway_container_id = $2 WHERE id = $1", [project.id, await createGatewayContainer(config)]);
    },
    async () => {
      if (storageStarted) {
        await removeService(project.name, "storage");
        await dropStorageAccount(metaPool, createLocalPool, project.name, project.database_name);
      }
      await write(columns.map((c) => before[c]));
      if (!gatewayReplaced) return;
      await removeService(project.name, "gateway");
      if (before.gateway_container_id) {
        const id = await createGatewayContainer(await loadServiceConfig(project.id));
        await query("UPDATE projects SET gateway_container_id = $2 WHERE id = $1", [project.id, id]);
      }
    },
  );
  return (await queryOne<Project>("SELECT * FROM projects WHERE id = $1", [project.id]))!;
}
