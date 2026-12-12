import { ownerAccount } from "@/lib/projects";
import type { Project } from "@/lib/types";

/**
 * The app's database address. Older projects still use the shared account. Empty
 * for adopted projects: only Studio is on that private network.
 */
export function databaseUrl(project: Project): string {
  if (project.management === "adopted") return "";
  const account = ownerAccount(project);
  const user = account?.user ?? process.env.PG_USER ?? "postgres";
  const password = account?.password ?? process.env.PG_PASSWORD ?? "postgres";
  const host = process.env.SERVICE_PG_HOST ?? process.env.PG_HOST ?? "localhost";
  const port = process.env.SERVICE_PG_PORT ?? process.env.PG_PORT ?? "5432";
  return `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${project.database_name}`;
}
