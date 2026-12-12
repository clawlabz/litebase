// How Studio reaches an adopted project's database: a private Docker network with
// only Studio and that database on it. The database gets no published port, and
// the project's own services, including its public gateway, cannot reach Studio.
import os from "node:os";
import { docker } from "@/lib/docker";
import type { Project } from "@/lib/types";

export const adminNetworkName = (project: string) => `litebase-admin-${project}`;
/** Only exists on that network, so it can never mean another project's database. */
export const adminHostName = (project: string) => `litebase-db-${project}`;

/** Studio's own container. Docker uses the short ID as the host name by default. */
const studioContainer = () => process.env.LITEBASE_STUDIO_CONTAINER?.trim() || os.hostname();

const isMissing = (error: unknown) => (error as { statusCode?: number } | null)?.statusCode === 404;

async function ensureNetwork(name: string): Promise<void> {
  try {
    const info = await docker.getNetwork(name).inspect();
    if (!info.Internal) throw new Error(`The network ${name} is not private. Nothing was changed.`);
    return;
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  await docker.createNetwork({
    Name: name,
    Driver: "bridge",
    Internal: true,
    // The server itself gets no address here, so neither side reaches it this way.
    Options: { "com.docker.network.bridge.gateway_mode_ipv4": "isolated" },
    Labels: { "litebase.adopted": name },
  });
}

async function join(network: string, containerRef: string, alias?: string): Promise<void> {
  const container = docker.getContainer(containerRef);
  const info = await container.inspect().catch((error: unknown) => {
    if (isMissing(error)) throw new Error(`There is no container named ${containerRef}`);
    throw error;
  });
  if (info.NetworkSettings.Networks[network]) return;
  await docker.getNetwork(network).connect({
    Container: info.Id,
    EndpointConfig: alias ? { Aliases: [alias] } : {},
  });
}

const CHECK_EVERY = 30_000;
const checked = new Map<string, number>();

export async function openAdminNetwork(project: string, databaseContainer: string): Promise<void> {
  const network = adminNetworkName(project);
  await ensureNetwork(network);
  await join(network, databaseContainer, adminHostName(project));
  await join(network, studioContainer());
}

/**
 * Connects again after Studio or the database container was replaced. Joining a
 * network does not restart a container or close its connections.
 */
export async function connectAdoptedDatabase(project: Project): Promise<void> {
  if (project.management !== "adopted" || !project.db_container_id) return;
  const last = checked.get(project.id) ?? 0;
  if (Date.now() - last < CHECK_EVERY) return;
  await openAdminNetwork(project.name, project.db_container_id);
  checked.set(project.id, Date.now());
}

/** Removes the network. The database container itself is left alone. */
export async function closeAdminNetwork(project: string): Promise<void> {
  const network = docker.getNetwork(adminNetworkName(project));
  try {
    const info = (await network.inspect()) as { Containers?: Record<string, unknown> };
    for (const id of Object.keys(info.Containers ?? {})) {
      await network.disconnect({ Container: id });
    }
    await network.remove();
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}
