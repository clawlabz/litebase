import type { Project, PublicProject } from "@/lib/types";

/**
 * What the API may return about a project. This lists the allowed fields, so a
 * new secret column stays private by default. Keys are available to
 * administrators on the connection page only.
 */
export function publicProject(project: Project): PublicProject {
  return {
    id: project.id,
    name: project.name,
    display_name: project.display_name,
    database_name: project.database_name,
    gotrue_port: project.gotrue_port,
    postgrest_port: project.postgrest_port,
    gotrue_url: project.gotrue_url,
    postgrest_url: project.postgrest_url,
    public_url: project.public_url,
    gateway_port: project.gateway_port,
    management: project.management,
    status: project.status,
    created_at: project.created_at,
    updated_at: project.updated_at,
  };
}
