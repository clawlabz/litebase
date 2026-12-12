import { connectAdoptedDatabase } from "@/lib/adopted-network";
import { queryOne } from "@/lib/db";
import type { Project } from "@/lib/types";

/**
 * Finds a project and makes sure Studio can reach its database. Throws
 * "Project not found". The result has secrets: never return it from the API.
 */
export async function getProjectDb(projectId: string): Promise<Project> {
  const project = await queryOne<Project>("SELECT * FROM projects WHERE id = $1", [projectId]);
  if (!project) throw new Error("Project not found");
  await connectAdoptedDatabase(project);
  return project;
}
