#!/usr/bin/env node
// Puts a project that already runs, such as a Docker Compose stack, under
// LiteBase. Its containers, data and keys stay exactly as they are.
// Only checks and reports, unless --apply is given. Prints no secrets.
//
//   LITEBASE_URL=http://localhost:3000 LITEBASE_API_TOKEN=... \
//     node scripts/adopt-project.mjs my-shop "My shop" \
//     --database=shop-db --auth=shop-auth --rest=shop-rest \
//     [--storage=shop-storage] [--gateway=shop-gateway] [--apply]
//
// Without a storage container, set ANON_KEY and SERVICE_ROLE_KEY as well.
// To undo: node scripts/adopt-project.mjs --release <project id>
const args = process.argv.slice(2);
const base = process.env.LITEBASE_URL;
const token = process.env.LITEBASE_API_TOKEN;

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (!base || !token) fail("Set LITEBASE_URL and LITEBASE_API_TOKEN");
const local = ["localhost", "127.0.0.1", "[::1]"].includes(new URL(base).hostname);
if (!base.startsWith("https://") && !local) fail("LITEBASE_URL must use https: the request contains a token");

async function call(method, path, body) {
  const response = await fetch(new URL(path, base), {
    method,
    redirect: "error",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body && JSON.stringify(body),
  }).catch((error) => fail(`Cannot reach LiteBase: ${error.message}`));
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.success) fail(result.error ?? `LiteBase answered ${response.status}`);
  return result.data;
}

if (args[0] === "--release") {
  if (!/^[0-9a-f-]{36}$/.test(args[1] ?? "")) fail("Give the project's id");
  await call("DELETE", `/api/studio/projects/${args[1]}/adoption`);
  console.log("Released. LiteBase no longer knows this project. It keeps running.");
  process.exit(0);
}

const [name, displayName, ...options] = args;
if (!name || !displayName || name.startsWith("-") || displayName.startsWith("-")) {
  fail("usage: adopt-project.mjs <name> <display name> --database= --auth= --rest= [--storage=] [--gateway=] [--apply]");
}
const containers = {};
let apply = false;
for (const option of options) {
  const match = /^--(database|auth|rest|storage|gateway)=(.+)$/.exec(option);
  if (match) containers[match[1]] = match[2];
  else if (option === "--apply") apply = true;
  else fail(`Unknown option: ${option}`);
}

const report = await call("POST", "/api/studio/projects/adopt", {
  name, displayName, containers, dryRun: !apply,
  anonKey: process.env.ANON_KEY, serviceRoleKey: process.env.SERVICE_ROLE_KEY,
});
console.log(`Database: ${report.database_name}`);
console.log(`Public address: ${report.public_url ?? "none found"}`);
for (const c of report.containers) console.log(`  ${c.service.padEnd(9)} ${c.name} (${c.image})`);
if (apply) {
  console.log(`Adopted ${report.name} (${report.project_id}): PostgreSQL ${report.postgres_version}, ${report.tables} tables, ${report.users} users.`);
} else {
  console.log("These belong together. Nothing was changed. Run again with --apply to adopt them.");
}
