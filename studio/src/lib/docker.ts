import Docker from "dockerode";
import {
  gotrueEnv,
  mergeEnvList,
  postgrestEnv,
  toEnvList,
  type Env,
  type ServiceConfig,
} from "@/lib/service-env";

// ---------------------------------------------------------------------------
// Docker client
//
// Local (default):  connects via Unix socket — used when running on the same
//                   host as the Docker daemon (e.g. self-hosted on Hetzner).
//
// Remote TLS:       connects via TCP with mutual TLS — used when Studio runs
//                   on a remote host such as Vercel.  Set these env vars:
//                     DOCKER_HOST        IP or hostname of the Docker daemon
//                     DOCKER_CA_CERT     PEM content of the CA certificate
//                     DOCKER_CLIENT_CERT PEM content of the client certificate
//                     DOCKER_CLIENT_KEY  PEM content of the client private key
// ---------------------------------------------------------------------------

const docker =
  process.env.DOCKER_HOST &&
  process.env.DOCKER_CA_CERT &&
  process.env.DOCKER_CLIENT_CERT &&
  process.env.DOCKER_CLIENT_KEY
    ? new Docker({
        host: process.env.DOCKER_HOST,
        port: 2376,
        protocol: "https",
        ca: process.env.DOCKER_CA_CERT.replace(/\\n/g, "\n"),
        cert: process.env.DOCKER_CLIENT_CERT.replace(/\\n/g, "\n"),
        key: process.env.DOCKER_CLIENT_KEY.replace(/\\n/g, "\n"),
      })
    : new Docker({ socketPath: "/var/run/docker.sock" });

export type ContainerStatus = "running" | "stopped" | "not_found";

// Fixed versions: "latest" could change a running product on a restart.
const GOTRUE_IMAGE = process.env.LITEBASE_GOTRUE_IMAGE ?? "supabase/gotrue:v2.158.1";
const POSTGREST_IMAGE = process.env.LITEBASE_POSTGREST_IMAGE ?? "postgrest/postgrest:v14.11";
// Docker bypasses host firewalls such as ufw, so never publish to every address.
const bindIp = () => process.env.LITEBASE_SERVICE_BIND_IP ?? "127.0.0.1";

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------

const GOTRUE_PORT_BASE = 9900;
const POSTGREST_PORT_BASE = 3100;
const PORT_RANGE = 99;

/** The first port pair no project uses. Counting projects would reuse a live port. */
export function nextFreePorts(
  used: readonly { readonly gotrue_port: number; readonly postgrest_port: number }[],
): { readonly gotruePort: number; readonly postgrestPort: number } {
  const taken = new Set(used.flatMap((p) => [p.gotrue_port, p.postgrest_port]));
  for (let i = 0; i < PORT_RANGE; i++) {
    const gotruePort = GOTRUE_PORT_BASE + i;
    const postgrestPort = POSTGREST_PORT_BASE + i;
    if (!taken.has(gotruePort) && !taken.has(postgrestPort)) return { gotruePort, postgrestPort };
  }
  throw new Error("No free service ports are left");
}

const gotrueContainerName = (project: string) => `litebase-gotrue-${project}`;
const postgrestContainerName = (project: string) => `litebase-postgrest-${project}`;

const statusCode = (error: unknown) => (error as { statusCode?: number } | null)?.statusCode;

async function ensureNetwork(): Promise<void> {
  const networks = await docker.listNetworks({ filters: { name: ["litebase"] } });
  if (!networks.some((n) => n.Name === "litebase")) {
    await docker.createNetwork({ Name: "litebase", Driver: "bridge" });
  }
}

async function ensureImage(image: string): Promise<void> {
  try {
    await docker.getImage(image).inspect();
    return;
  } catch (error) {
    if (statusCode(error) !== 404) throw error;
  }
  const stream = await docker.pull(image);
  await new Promise<void>((resolve, reject) => {
    docker.modem.followProgress(stream, (error) => (error ? reject(error) : resolve()));
  });
}

const CHECKS = 5;
const checkInterval = () => Number(process.env.LITEBASE_START_CHECK_MS ?? 1000);

/** Started is not enough: a wrong password or failed migration stops it seconds later. */
async function waitUntilStable(container: Docker.Container, label: string): Promise<void> {
  for (let i = 0; i < CHECKS; i++) {
    await new Promise((resolve) => setTimeout(resolve, checkInterval()));
    const info = await container.inspect();
    if (!info.State.Running || info.RestartCount > 0) {
      throw new Error(`${label} stopped right after it started. Check its container logs.`);
    }
  }
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

async function startService(options: {
  readonly name: string;
  readonly image: string;
  readonly env: Env;
  readonly innerPort: number;
  readonly hostPort: number;
  readonly label: string;
  readonly extraNetworks: readonly string[];
}): Promise<string> {
  await ensureImage(options.image);
  const port = `${options.innerPort}/tcp`;
  const container = await docker.createContainer({
    Image: options.image,
    name: options.name,
    Env: toEnvList(options.env),
    ExposedPorts: { [port]: {} },
    HostConfig: {
      PortBindings: { [port]: [{ HostIp: bindIp(), HostPort: String(options.hostPort) }] },
      NetworkMode: "litebase",
      RestartPolicy: { Name: "unless-stopped" },
    },
  });
  for (const network of options.extraNetworks) {
    await docker.getNetwork(network).connect({ Container: container.id });
  }
  await container.start();
  await waitUntilStable(container, options.label);
  return container.id;
}

/**
 * Creates both services. A failure is thrown, never hidden: the caller cleans up.
 * Nothing is removed here, so a name that is already in use is left alone.
 */
export async function createProjectContainers(config: ServiceConfig): Promise<{
  readonly gotrueContainerId: string;
  readonly postgrestContainerId: string;
}> {
  await ensureNetwork();
  // Lets apps on these networks reach GoTrue by name, without a public port.
  const extraNetworks = (process.env.LITEBASE_GOTRUE_NETWORKS ?? "")
    .split(",").map((n) => n.trim()).filter(Boolean);
  const gotrueContainerId = await startService({
    name: gotrueContainerName(config.name),
    image: GOTRUE_IMAGE,
    env: gotrueEnv(config),
    innerPort: 9999,
    hostPort: config.gotruePort,
    label: "GoTrue",
    extraNetworks,
  });
  const postgrestContainerId = await startService({
    name: postgrestContainerName(config.name),
    image: POSTGREST_IMAGE,
    env: postgrestEnv(config),
    innerPort: 3000,
    hostPort: config.postgrestPort,
    label: "PostgREST",
    extraNetworks: [],
  });
  return { gotrueContainerId, postgrestContainerId };
}

/** Whether either name is taken, so creating a project never touches someone else's container. */
export async function projectContainersExist(projectName: string): Promise<boolean> {
  for (const name of [gotrueContainerName(projectName), postgrestContainerName(projectName)]) {
    if ((await getContainerStatus(name)) !== "not_found") return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Apply new sign-in settings
// ---------------------------------------------------------------------------

/**
 * Replaces GoTrue, because a restart does not read new settings. Its image,
 * ports, networks, labels and settings added by hand stay the same. If the new
 * container does not stay up, the old one is put back.
 */
export async function replaceGotrue(projectName: string, changes: Env): Promise<string> {
  const name = gotrueContainerName(projectName);
  const backupName = `${name}-previous`;
  const info = await docker.getContainer(name).inspect();
  // By ID: the name is about to belong to the replacement.
  const old = docker.getContainer(info.Id);
  if ((await getContainerStatus(backupName)) !== "not_found") {
    throw new Error(`${backupName} exists from an earlier change. Check it, then remove it.`);
  }
  const wasRunning = info.State.Running;
  const networks = info.NetworkSettings.Networks ?? {};
  const mainNetwork = info.HostConfig.NetworkMode;

  // Checked before anything is stopped.
  const env = mergeEnvList(info.Config.Env ?? [], changes);

  await old.rename({ name: backupName });
  let replacement: Docker.Container | null = null;
  try {
    if (wasRunning) await old.stop();
    replacement = await docker.createContainer({
      Image: info.Config.Image,
      name,
      Env: env,
      Cmd: info.Config.Cmd,
      Entrypoint: info.Config.Entrypoint,
      User: info.Config.User,
      WorkingDir: info.Config.WorkingDir,
      Labels: info.Config.Labels,
      ExposedPorts: info.Config.ExposedPorts,
      HostConfig: info.HostConfig,
    });
    for (const [network, settings] of Object.entries(networks)) {
      if (network === mainNetwork) continue;
      await docker.getNetwork(network).connect({
        Container: replacement.id,
        EndpointConfig: { Aliases: settings?.Aliases ?? undefined },
      });
    }
    if (wasRunning) {
      await replacement.start();
      await waitUntilStable(replacement, "GoTrue");
    }
  } catch (error) {
    await replacement?.remove({ force: true });
    await old.rename({ name });
    if (wasRunning) await old.start();
    throw error;
  }
  await old.remove();
  return replacement.id;
}

// ---------------------------------------------------------------------------
// Stop containers
// ---------------------------------------------------------------------------

export async function stopProjectContainers(
  projectName: string,
): Promise<void> {
  await safeStopContainer(gotrueContainerName(projectName));
  await safeStopContainer(postgrestContainerName(projectName));
}

async function safeStopContainer(name: string): Promise<void> {
  try {
    const container = docker.getContainer(name);
    await container.stop();
  } catch (error: unknown) {
    // 304: already stopped. 404: does not exist.
    if (statusCode(error) !== 304 && statusCode(error) !== 404) throw error;
  }
}

// ---------------------------------------------------------------------------
// Start containers
// ---------------------------------------------------------------------------

export async function startProjectContainers(
  projectName: string,
): Promise<void> {
  await safeStartContainer(gotrueContainerName(projectName));
  await safeStartContainer(postgrestContainerName(projectName));
}

async function safeStartContainer(name: string): Promise<void> {
  try {
    const container = docker.getContainer(name);
    await container.start();
  } catch (error: unknown) {
    // 304: already started. A missing container is a real failure.
    if (statusCode(error) !== 304) throw error;
  }
}

// ---------------------------------------------------------------------------
// Remove containers
// ---------------------------------------------------------------------------

export async function removeProjectContainers(
  projectName: string,
): Promise<void> {
  await safeRemoveContainer(gotrueContainerName(projectName));
  await safeRemoveContainer(postgrestContainerName(projectName));
}

async function safeRemoveContainer(name: string): Promise<void> {
  try {
    const container = docker.getContainer(name);
    // Force remove (stops + removes)
    await container.remove({ force: true });
  } catch (error: unknown) {
    if (statusCode(error) !== 404) throw error;
  }
}

// ---------------------------------------------------------------------------
// Get container status
// ---------------------------------------------------------------------------

export async function getContainerStatus(
  containerId: string,
): Promise<ContainerStatus> {
  try {
    const container = docker.getContainer(containerId);
    const info = await container.inspect();
    return info.State.Running ? "running" : "stopped";
  } catch (error: unknown) {
    if (statusCode(error) === 404) return "not_found";
    throw error;
  }
}

export { docker };
