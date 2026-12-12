#!/usr/bin/env node
// Creates a project and saves its connection details to a private file.
// Secrets are never printed, so they do not end up in logs.
//
//   LITEBASE_URL=https://studio.example.com LITEBASE_API_TOKEN=... \
//     node scripts/create-project.mjs my-app "My app" ./my-app.env \
//     [--site-url=https://my-app.example.com] [--public-url=https://db.example.com] \
//     [--storage] [--gateway] [--auth-url=https://auth.example.com]
//
// --storage adds file storage. --gateway gives sign-in, data and files one
// address, which --public-url makes public. Both others include the gateway.
import { open } from "node:fs/promises";

const [name, displayName, file, ...options] = process.argv.slice(2);
const base = process.env.LITEBASE_URL;
const token = process.env.LITEBASE_API_TOKEN;

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (!name || !displayName || !file) fail("usage: create-project.mjs <name> <display name> <output file> [options]");
if (!base || !token) fail("Set LITEBASE_URL and LITEBASE_API_TOKEN");
const url = new URL("/api/studio/projects", base);
const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
if (url.protocol !== "https:" && !local) fail("LITEBASE_URL must use https: the answer contains secrets");

const switches = { "--storage": "storage", "--gateway": "gateway" };
const flags = { "--site-url": "siteUrl", "--public-url": "publicUrl", "--auth-url": "gotrueUrl", "--api-url": "postgrestUrl" };
const body = { name, displayName };
for (const option of options) {
  if (switches[option]) {
    body[switches[option]] = true;
    continue;
  }
  const at = option.indexOf("=");
  const key = flags[option.slice(0, at)];
  if (at < 0 || !key) fail(`Unknown option: ${option}`);
  body[key] = option.slice(at + 1);
}

// Opened first: the keys must have somewhere to go. "wx" never overwrites a file.
const output = await open(file, "wx", 0o600).catch((error) => fail(`Cannot create ${file}: ${error.message}`));
try {
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.success) {
    throw new Error(`${result.error ?? response.status} (${file} was left empty)`);
  }

  const p = result.data;
  const address = p.public_url ?? (p.gateway_port && `http://localhost:${p.gateway_port}`);
  const values = {
    // For supabase-js, together with ANON_KEY.
    ...(address ? { SUPABASE_URL: address } : {}),
    DATABASE_URL: p.database_url,
    AUTH_URL: p.gotrue_url ?? `http://localhost:${p.gotrue_port}`,
    // For apps on a network listed in LITEBASE_GOTRUE_NETWORKS.
    AUTH_INTERNAL_URL: `http://litebase-gotrue-${p.name}:9999`,
    REST_URL: p.postgrest_url ?? `http://localhost:${p.postgrest_port}`,
    ANON_KEY: p.anon_key,
    SERVICE_ROLE_KEY: p.service_role_key,
  };
  await output.writeFile(Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(""));
  console.log(`Created ${p.name} (${p.id}). Connection details: ${file}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await output.close();
}
