// Applies saved sign-in settings to the running GoTrue service.
import { query } from "@/lib/db";
import { replaceGotrue } from "@/lib/docker";
import { loadServiceConfig, ProjectError } from "@/lib/projects";
import { gotrueSettingsEnv, type Env } from "@/lib/service-env";

/** Only what this change affects, so settings added to GoTrue by hand survive. */
export function changedEnv(before: Env, after: Env): Env {
  const changes: Record<string, string> = {};
  for (const [key, value] of Object.entries(after)) {
    if (before[key] !== value) changes[key] = value;
  }
  for (const key of Object.keys(before)) {
    if (key in after) continue;
    // GoTrue needs a site URL. For the others, empty means "use the default".
    changes[key] =
      key === "GOTRUE_SITE_URL"
        ? (process.env.GOTRUE_SITE_URL ?? "http://localhost:3000")
        : "";
  }
  return changes;
}

/**
 * Saves a change, then applies it. If GoTrue cannot start with it, the old
 * service keeps running and the saved values go back to match it.
 * Returns false when nothing in GoTrue had to change.
 */
export async function saveAndApply(
  projectId: string,
  save: () => Promise<void>,
  undo: () => Promise<void>,
): Promise<boolean> {
  const before = gotrueSettingsEnv(await loadServiceConfig(projectId));
  try {
    await save();
    const config = await loadServiceConfig(projectId);
    const changes = changedEnv(before, gotrueSettingsEnv(config));
    if (Object.keys(changes).length === 0) return false;
    const containerId = await replaceGotrue(config.name, changes);
    await query(
      "UPDATE projects SET gotrue_container_id = $2, updated_at = now() WHERE id = $1",
      [projectId, containerId],
    );
    return true;
  } catch (error) {
    await undo();
    const reason = error instanceof Error ? error.message : "Unknown error";
    throw new ProjectError(`The change was not applied and was undone: ${reason}`, 502);
  }
}
