import { connectAdoptedDatabase } from "@/lib/adopted-network";
import { createProjectPool } from "@/lib/db";
import { getContainerStatus } from "@/lib/docker";
import { publicProject } from "@/lib/project-view";
import type { Project, ProjectWithStats, ServiceStatus } from "@/lib/types";

const status = async (container: string | null): Promise<ServiceStatus> =>
  container ? getContainerStatus(container) : "not_found";

async function stats(project: Project) {
  try {
    await connectAdoptedDatabase(project);
    const pool = createProjectPool(project);
    try {
      const tables = await pool.query(
        "SELECT COUNT(*)::int AS cnt FROM information_schema.tables WHERE table_schema = 'public'",
      );
      const users = await pool.query("SELECT COUNT(*)::int AS cnt FROM auth.users");
      const size = await pool.query(
        "SELECT pg_size_pretty(pg_database_size(current_database())) AS size",
      );
      return {
        table_count: (tables.rows[0] as { cnt: number }).cnt,
        user_count: (users.rows[0] as { cnt: number }).cnt,
        db_size: (size.rows[0] as { size: string }).size,
      };
    } finally {
      await pool.end();
    }
  } catch {
    // The database might not exist yet, or be unreachable.
    return { table_count: 0, user_count: 0, db_size: "0 bytes" };
  }
}

/** A project for the API: no secrets, with its size and what is running. */
export async function describeProject(project: Project): Promise<ProjectWithStats> {
  const [numbers, gotrue, postgrest, storage, gateway] = await Promise.all([
    stats(project),
    status(project.gotrue_container_id),
    status(project.postgrest_container_id),
    project.storage_container_id ? status(project.storage_container_id) : null,
    project.gateway_container_id ? status(project.gateway_container_id) : null,
  ]);
  return {
    ...publicProject(project),
    ...numbers,
    gotrue_status: gotrue,
    postgrest_status: postgrest,
    storage_status: storage,
    gateway_status: gateway,
  };
}
