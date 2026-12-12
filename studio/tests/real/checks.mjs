// Run by run.sh. Uses Studio's API, the real services and the real supabase-js.
import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const { createClient } = await import(pathToFileURL(require.resolve(process.env.SUPABASE_JS)).href);
const studio = "http://127.0.0.1:23000";
let failed = 0;
let passed = 0;
const check = (name, ok, detail) => {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === undefined ? "" : `: ${JSON.stringify(detail).slice(0, 400)}`}`);
};
const section = (name) => console.log(`\n${name}`);
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const attempt = (...args) => {
  try { return { ok: true, out: docker(...args) }; } catch (error) { return { ok: false, out: String(error.stderr) }; }
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(label, test, seconds = 60) {
  for (let i = 0; i < seconds * 2; i++) {
    const value = await Promise.resolve().then(test).catch(() => null);
    if (value) return value;
    await wait(500);
  }
  throw new Error(`Timed out: ${label}`);
}
async function api(method, path, body, base = studio) {
  const response = await fetch(`${base}/api/studio/projects${path}`, {
    method, headers: { authorization: `Bearer ${process.env.STUDIO_TOKEN}`, "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });
  return { status: response.status, ...(await response.json().catch(() => ({}))) };
}
const options = { auth: { persistSession: false, autoRefreshToken: false } };
const sql = async (id, text) => {
  const result = await api("POST", `/${id}/sql`, { sql: text });
  if (!result.success) throw new Error(result.error);
  return result.data;
};
async function mail(to) {
  return until(`an email to ${to}`, async () => {
    const list = await (await fetch(`http://127.0.0.1:18025/api/v1/search?query=${encodeURIComponent(`to:${to}`)}`)).json();
    return list.messages?.[0] && (await fetch(`http://127.0.0.1:18025/api/v1/message/${list.messages[0].ID}`)).json();
  });
}

await until("Studio", async () => (await fetch(`${studio}/login`)).ok);

if (process.env.OLD_STUDIO) {
  section("A project from before the upgrade");
  const ids = () => docker("inspect", "-f", "{{.Id}} {{.State.StartedAt}} {{.Config.Image}}", "litebase-gotrue-lbreal-older", "litebase-postgrest-lbreal-older");
  const atFirst = ids();
  const old = (await api("GET", "")).data.find((p) => p.name === "lbreal-older");
  check("is still listed and active", old?.status === "active", old);
  check("was not restarted", ids() === atFirst);
  const before = await (await fetch(`http://localhost:${old.gotrue_port}/health`)).json();
  await sql(old.id, "CREATE TABLE kept (id int); INSERT INTO kept VALUES (1)");
  const saved = await api("PATCH", `/${old.id}/auth/settings`, { auth_jwt_expiry: 1800 });
  const after = await (await fetch(`http://localhost:${old.gotrue_port}/health`)).json();
  check("its settings can be changed, and its GoTrue version stays", saved.success && before.version === after.version, [saved.error, before, after]);
  const grown = await api("POST", `/${old.id}/services`, { storage: true });
  check("storage can be added to it", grown.success, grown.error);
  const address = `http://localhost:${grown.data?.gateway_port}`;
  const env = docker("inspect", "-f", "{{range .Config.Env}}{{println .}}{{end}}", "litebase-storage-lbreal-older");
  const key = /^SERVICE_KEY=(.*)$/m.exec(env)?.[1];
  const client = createClient(address, key, options);
  const made = await client.storage.createBucket("b");
  check("and works with its older GoTrue", !made.error && !(await client.auth.admin.listUsers()).error && (await client.from("kept").select()).data?.length === 1, made.error?.message);
  check("it can be paused, resumed and deleted", (await api("POST", `/${old.id}/pause`)).success && (await api("POST", `/${old.id}/resume`)).success && (await api("DELETE", `/${old.id}`)).success);
}

// ---------------------------------------------------------------------------
section("A new project with storage and a gateway");
const full = await api("POST", "", { name: "lbreal-full", displayName: "Full", storage: true, siteUrl: "https://app.example.com" });
check("is created", full.success, full.error);
if (!full.success) process.exit(1);
const plain = await api("POST", "", { name: "lbreal-plain", displayName: "Plain" });
check("a project without them is created", plain.success, plain.error);
const A = full.data;
const B = plain.data;
const url = `http://localhost:${A.gateway_port}`;
check("the server is PostgreSQL 17", /^17\./.test((await sql(A.id, "SHOW server_version")).rows[0][0]));
check("GoTrue is the current version", docker("inspect", "-f", "{{.Config.Image}}", "litebase-gotrue-lbreal-full") === "supabase/gotrue:v2.199.0");
const health = await fetch(`${url}/auth/v1/health`);
check("the gateway reaches sign-in", health.ok, health.status);

await sql(A.id, `
  CREATE TABLE notes (id int PRIMARY KEY, user_id uuid REFERENCES auth.users(id) DEFAULT auth.uid(), body text);
  ALTER TABLE notes ENABLE ROW LEVEL SECURITY;
  CREATE POLICY mine ON notes TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
  CREATE POLICY own_files ON storage.objects TO authenticated
    USING (bucket_id = 'private' AND owner_id = auth.uid()::text) WITH CHECK (bucket_id = 'private' AND owner_id = auth.uid()::text)`);
check("the app's own account can write policies for files", true);

async function signIn(email) {
  const client = createClient(url, A.anon_key, options);
  const { error } = await client.auth.signInWithOtp({ email });
  if (error) throw error;
  const message = await mail(email);
  const link = /https?:\/\/[^"\s)]+/.exec(message.Text)?.[0] ?? "";
  return { client, message, link };
}
const ann = await signIn("ann@example.com");
check("links in emails go through the gateway", ann.link.startsWith(`${url}/auth/v1/verify?token=`), ann.link.replace(/token=[^&]+/, "token=..."));
const followed = await fetch(ann.link, { redirect: "manual" });
const session = new URLSearchParams(new URL(followed.headers.get("location") ?? "http://x").hash.slice(1));
check("the link signs the person in and returns to the site", followed.status === 303 && followed.headers.get("location").startsWith("https://app.example.com") && session.has("access_token"), [followed.status]);
const annClient = createClient(url, A.anon_key, { ...options, accessToken: async () => session.get("access_token") });

const admin = createClient(url, A.service_role_key, options);
const bob = await admin.auth.admin.createUser({ email: "bob@example.com", password: "a-long-password", email_confirm: true });
check("the service key manages users", !bob.error, bob.error?.message);
const bobClient = createClient(url, A.anon_key, options);
const bobIn = await bobClient.auth.signInWithPassword({ email: "bob@example.com", password: "a-long-password" });
check("password sign-in works", !bobIn.error, bobIn.error?.message);

check("a person writes their own row", !(await annClient.from("notes").insert({ id: 1, body: "hi" })).error);
check("and reads it", (await annClient.from("notes").select()).data?.length === 1);
check("another person does not see it", (await bobClient.from("notes").select()).data?.length === 0);

section("Logs");
const noLogs = await api("GET", `/${A.id}/logs`);
const noStats = await api("GET", `/${A.id}/logs/stats`);
check("the Logs page of a new project loads", noLogs.data?.totalCount === 0 && noStats.data?.total === 0, [noLogs, noStats]);
const logged = await api("POST", `/${A.id}/logs`, { level: "error", category: "system", message: "real check", metadata: { a: 1 } });
const entry = await until("the saved log entry", async () => (await api("GET", `/${A.id}/logs?level=error&search=real`)).data.logs[0], 10).catch(() => null);
check("a saved entry is shown and counted", logged.success && entry?.metadata.a === 1 && (await api("GET", `/${A.id}/logs/stats`)).data?.recentErrors === 1, [logged, entry]);
check("another project does not show it", (await api("GET", `/${B.id}/logs`)).data?.totalCount === 0);

section("Files");
for (const [name, isPublic] of [["private", false], ["public", true]]) {
  const made = await admin.storage.createBucket(name, { public: isPublic });
  check(`a ${name} bucket is created`, !made.error, made.error?.message);
}
const file = new Blob([Buffer.alloc(2_000_000, 7)], { type: "application/octet-stream" });
const up = await annClient.storage.from("private").upload("ann/a.bin", file);
check("a person uploads a 2 MB file", !up.error, up.error?.message);
const down = await annClient.storage.from("private").download("ann/a.bin");
check("and downloads the same file", !down.error && Buffer.from(await down.data.arrayBuffer()).equals(Buffer.alloc(2_000_000, 7)), down.error?.message);
check("another person cannot download it", Boolean((await bobClient.storage.from("private").download("ann/a.bin")).error));
check("a visitor cannot upload", Boolean((await createClient(url, A.anon_key, options).storage.from("private").upload("x", file)).error));
const signed = await annClient.storage.from("private").createSignedUrl("ann/a.bin", 60);
const viaLink = await fetch(signed.data?.signedUrl ?? url);
check("a signed link works", viaLink.ok && signed.data.signedUrl.startsWith(`${url}/storage/v1/`), [viaLink.status, signed.error?.message]);
check("a changed signed link does not", !(await fetch(`${signed.data?.signedUrl}x`)).ok);
await admin.storage.from("public").upload("logo.txt", new Blob(["logo"]));
check("a public file opens without a key", (await (await fetch(admin.storage.from("public").getPublicUrl("logo.txt").data.publicUrl)).text()) === "logo");

section("The gateway");
const preflight = await fetch(`${url}/rest/v1/notes`, { method: "OPTIONS", headers: { origin: "https://app.example.com", "access-control-request-method": "POST", "access-control-request-headers": "apikey,x-custom" } });
check("browsers on other sites are allowed", preflight.status === 204 && preflight.headers.get("access-control-allow-headers") === "apikey,x-custom");
check("there is one CORS header, not two", (await fetch(`${url}/rest/v1/notes`, { headers: { apikey: A.anon_key, origin: "https://x" } })).headers.get("access-control-allow-origin") === "*");
check("other paths are refused", (await fetch(`${url}/`)).status === 404 && (await fetch(`${url}/auth/v2/x`)).status === 404);
const log = docker("logs", "litebase-gateway-lbreal-full");
check("its log has no tokens or keys", log.includes("/auth/v1/verify") && !/token=|eyJ/.test(log));

section("Isolation between projects");
const url2 = `http://localhost:${B.postgrest_port}`;
check("one project's key is refused by another", (await fetch(`${url2}/`, { headers: { Authorization: `Bearer ${A.service_role_key}` } })).status === 401);
const env = (name) => Object.fromEntries(JSON.parse(docker("inspect", "-f", "{{json .Config.Env}}", name)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
for (const [service, setting] of [["storage", "DATABASE_URL"], ["gotrue", "GOTRUE_DB_DATABASE_URL"], ["postgrest", "PGRST_DB_URI"]]) {
  const uri = new URL(env(`litebase-${service}-lbreal-full`)[setting]);
  uri.search = "";
  check(`${service}'s account reaches its own database`, attempt("exec", "lbreal-pg", "psql", uri.href, "-XAtc", "SELECT 1").ok);
  for (const other of ["litebase_lbreal_plain", "litebase_meta"]) {
    uri.pathname = `/${other}`;
    const result = attempt("exec", "lbreal-pg", "psql", uri.href, "-XAtc", "SELECT 1");
    check(`and not ${other}`, !result.ok && /permission denied for database/.test(result.out), result.out);
  }
}
const ports = docker("ps", "--filter", "name=lbreal-full", "--format", "{{.Names}} {{.Ports}}").split("\n");
check("no port is open to other machines", !ports.some((p) => /0\.0\.0\.0|\[::\]/.test(p)), ports);
check("only the gateway is on the proxy's network", !docker("network", "inspect", "lbreal-proxy", "-f", "{{range .Containers}}{{.Name}} {{end}}").match(/storage-lbreal|gotrue-lbreal|postgrest-lbreal/));

section("Text messages");
const meta = (text) => docker("exec", "lbreal-pg", "psql", "-U", "litebase", "-d", "litebase_meta", "-XAtqc", text);
// Studio only accepts https addresses. GoTrue allows http on localhost, so the
// receiver shares its network, and the test swaps the address while it is saved.
meta(`CREATE FUNCTION litebase.lbreal_hook() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  IF NEW.auth_sms_hook->>'url' = 'https://sms.example.com/hook' THEN
    NEW.auth_sms_hook := jsonb_set(NEW.auth_sms_hook, '{url}', '"http://localhost:7777/sms"'); END IF;
  RETURN NEW; END $$;
  CREATE TRIGGER lbreal_hook BEFORE UPDATE ON litebase.projects FOR EACH ROW EXECUTE FUNCTION litebase.lbreal_hook()`);
const secret = `v1,whsec_${Buffer.alloc(32, 9).toString("base64")}`;
const hooked = await api("PATCH", `/${A.id}/auth/settings`, { auth_sms_hook: { enabled: true, url: "https://sms.example.com/hook", secret } });
check("the hook is saved and GoTrue starts with it", hooked.success && hooked.data.applied, hooked.error);
docker("run", "-d", "--name", "lbreal-sms", "--network", "container:litebase-gotrue-lbreal-full", "node:22-alpine", "node", "-e", `
  const crypto = require("crypto");
  require("http").createServer((req, res) => { let body = ""; req.on("data", (d) => body += d).on("end", () => {
    const signed = crypto.createHmac("sha256", Buffer.alloc(32, 9)).update(req.headers["webhook-id"] + "." + req.headers["webhook-timestamp"] + "." + body).digest("base64");
    const data = JSON.parse(body);
    console.log(JSON.stringify({ ok: req.headers["webhook-signature"].split(" ").includes("v1," + signed), phone: data.user.phone, otp: data.sms.otp }));
    res.writeHead(200, { "content-type": "application/json" }).end("{}"); }); }).listen(7777, "127.0.0.1");`);
await wait(1500);
const phoneClient = createClient(url, A.anon_key, options);
const texted = await phoneClient.auth.signInWithOtp({ phone: "+15555550100" });
check("GoTrue sends a text through the hook", !texted.error, texted.error?.message);
const received = JSON.parse((docker("logs", "lbreal-sms").split("\n")[0]) || "{}");
check("with a valid signature", received.ok === true && /^\d{6}$/.test(received.otp ?? ""));
const phoneIn = await phoneClient.auth.verifyOtp({ phone: "+15555550100", token: received.otp ?? "", type: "sms" });
check("the code signs the person in", Boolean(phoneIn.data.session), phoneIn.error?.message);
const shown = await api("GET", `/${A.id}/auth/settings`);
check("Studio never shows the hook's secret", shown.data?.auth_sms_hook?.has_secret && !JSON.stringify(shown).includes("whsec_"));
docker("rm", "-f", "lbreal-sms");

// ---------------------------------------------------------------------------
section("Adding services to a running project");
await sql(B.id, "CREATE TABLE kept (id int); INSERT INTO kept VALUES (1)");
const added = await api("POST", `/${B.id}/services`, { storage: true, publicUrl: "https://db.lbreal.example" });
check("storage and a public address are added", added.success && added.data.public_url === "https://db.lbreal.example", added.error);
check("its data is still there", (await sql(B.id, "SELECT id FROM kept")).rows.length === 1);
check("its old address still works", (await fetch(`${url2}/kept`, { headers: { Authorization: `Bearer ${B.service_role_key}` } })).ok);
docker("run", "-d", "--name", "lbreal-traefik", "--network", "lbreal-proxy", "-p", "127.0.0.1:28443:443", "-p", "127.0.0.1:28080:80",
  "-v", "/var/run/docker.sock:/var/run/docker.sock:ro", "traefik:v3.6", "--providers.docker=true", "--providers.docker.exposedbydefault=false",
  "--entrypoints.web.address=:80", "--entrypoints.websecure.address=:443");
const viaProxy = (path, ...args) => execFileSync("curl", ["-sk", "--noproxy", "*", "--resolve", "db.lbreal.example:28443:127.0.0.1", "-o", "/dev/null", "-w", "%{http_code}", ...args, `https://db.lbreal.example:28443${path}`], { encoding: "utf8" });
await until("Traefik", () => viaProxy("/auth/v1/health") === "200", 30).catch(() => {});
for (const path of ["/auth/v1/health", "/storage/v1/status", "/rest/v1/kept"]) {
  check(`the public address serves ${path}`, viaProxy(path, "-H", `apikey: ${B.service_role_key}`) === "200", viaProxy(path));
}
check("http is sent to https", execFileSync("curl", ["-s", "--noproxy", "*", "-o", "/dev/null", "-w", "%{http_code} %{redirect_url}", "-H", "Host: db.lbreal.example", "http://127.0.0.1:28080/"], { encoding: "utf8" }).match(/^30\d https:\/\/db\.lbreal\.example/));

section("Pause, resume and delete");
const states = (name) => docker("ps", "-a", "--filter", `name=^/litebase-[a-z]+-${name}$`, "--format", "{{.State}}").split("\n").filter(Boolean);
const paused = await api("POST", `/${A.id}/pause`);
check("pausing stops all four services", paused.success && states("lbreal-full").length === 4 && states("lbreal-full").every((s) => s === "exited"), [paused.error, states("lbreal-full")]);
const resumed = await api("POST", `/${A.id}/resume`);
check("resuming starts them", resumed.success && states("lbreal-full").every((s) => s === "running"), [resumed.error, states("lbreal-full")]);
const again = await until("the file after resuming", async () => { const r = await annClient.storage.from("private").download("ann/a.bin"); return !r.error && r; }, 30).catch(() => null);
check("files are still there", Boolean(again));
const removed = await api("DELETE", `/${B.id}`);
check("a project is deleted", removed.success, removed.error);
check("with its services, files, database and accounts", states("lbreal-plain").length === 0 &&
  !docker("volume", "ls", "-q").includes("litebase-storage-lbreal-plain") &&
  meta("SELECT (SELECT count(*) FROM pg_database WHERE datname = 'litebase_lbreal_plain') + (SELECT count(*) FROM pg_roles WHERE rolname LIKE '%lbreal_plain%')") === "0",
  [states("lbreal-plain"), meta("SELECT rolname FROM pg_roles WHERE rolname LIKE '%lbreal_plain%'")]);

// ---------------------------------------------------------------------------
section("Adopting a project that already runs");
const shop = ["db", "auth", "rest", "storage", "gateway"].map((s) => `lbreal-shop-${s}`);
const snapshot = () => shop.map((name) => docker("inspect", "-f", "{{.Id}} {{.State.StartedAt}} {{.RestartCount}} {{json .Config}} {{json .HostConfig}} {{json .Mounts}}", name)).join("\n");
const networksOf = (name) => Object.keys(JSON.parse(docker("inspect", "-f", "{{json .NetworkSettings.Networks}}", name))).sort().join(" ");
const shopSql = (text) => docker("exec", "lbreal-shop-db", "psql", "-U", "shopadmin", "-d", "shop", "-XAtqc", text);
await until("the other stack", () => shopSql("SELECT to_regclass('auth.users') IS NOT NULL AND to_regclass('storage.objects') IS NOT NULL") === "t");
await wait(3000);
const before = snapshot();
const networksBefore = shop.map(networksOf).join("|");
const structure = () => docker("exec", "lbreal-shop-db", "sh", "-c", "pg_dump -U shopadmin shop | grep -v restrict | sha256sum; pg_dumpall -U shopadmin --roles-only | grep -v restrict | sha256sum");
const dumpBefore = structure();
// Connections that were open before must still be open afterwards.
const connections = () => shopSql("SELECT string_agg(pid || ' ' || backend_start, ',' ORDER BY pid) FROM pg_stat_activity WHERE usename IN ('authenticator', 'supabase_auth_admin')");
const open = connections();
const request = { name: "lbreal-shop", displayName: "Shop", containers: { database: shop[0], auth: shop[1], rest: shop[2], storage: shop[3], gateway: shop[4] } };
const wrong = await api("POST", "/adopt", { ...request, containers: { ...request.containers, auth: "litebase-gotrue-lbreal-full" } });
check("a mix of two stacks is refused", wrong.status === 409, wrong);
const dry = await api("POST", "/adopt", { ...request, dryRun: true });
check("a dry run reports what it found", dry.success && dry.data.database_name === "shop" && dry.data.public_url === "https://db.shop.example", dry);
check("without any secret", ![process.env.JWT_SECRET, process.env.ADMIN_PW, process.env.SERVICE].some((s) => JSON.stringify(dry).includes(s)));
check("and changes nothing", !docker("network", "ls").includes("litebase-admin-") && meta("SELECT count(*) FROM litebase.projects WHERE name = 'lbreal-shop'") === "0");
const adopted = await api("POST", "/adopt", request);
check("the project is adopted", adopted.success && adopted.data.tables === 1 && /^17\./.test(adopted.data.postgres_version), adopted);
if (!adopted.success) { console.log(`\n${passed} passed, ${failed} failed`); process.exit(1); }
const shopId = adopted.data.project_id;
check("no container was restarted, recreated or changed", snapshot() === before);
check("data, structure and accounts are identical", structure() === dumpBefore);
check("open connections stayed open", open !== "" && connections() === open, [open, connections()]);
check("only the database joined one more network", shop.map(networksOf).join("|") === networksBefore.replace("lbreal-shop-internal", "lbreal-shop-internal litebase-admin-lbreal-shop").split(" ").sort().join(" ") ||
  (networksOf(shop[0]) === "lbreal-shop-internal litebase-admin-lbreal-shop" && shop.slice(1).map(networksOf).join("|") === networksBefore.split("|").slice(1).join("|")));
check("the database publishes no port", docker("port", shop[0]) === "");

const rows = await sql(shopId, "SELECT count(*) AS n, current_user AS me, public.total() AS total FROM orders");
check("the SQL editor works as the table owner", rows.rows[0].map(String).join() === "250,postgres,250", rows.rows[0]);
const detail = await api("GET", `/${shopId}`);
check("Studio shows every service", ["gotrue_status", "postgrest_status", "storage_status", "gateway_status"].every((k) => detail.data?.[k] === "running"), detail);
for (const path of ["tables", "dashboard", "dashboard/usage", "database/stats", "database/connections", "auth/users", "auth/settings", "auth/templates", "api-docs", "tables/orders", "tables/orders/rows"]) {
  const result = await api("GET", `/${shopId}/${path}`);
  check(`its ${path} page loads`, result.success, result);
}
const user = await api("POST", `/${shopId}/auth/users`, { email: "eve@example.com", password: "a-long-password" });
check("adding a user works through its own service or is refused clearly", user.success || user.status === 409, user);

section("An adopted project cannot be damaged by accident");
for (const [name, method, path, body] of [
  ["delete", "DELETE", ""], ["pause", "POST", "/pause"], ["resume", "POST", "/resume"],
  ["add services", "POST", "/services", { storage: true }], ["change sign-in settings", "PATCH", "/auth/settings", { auth_jwt_expiry: 60 }],
  ["drop a table", "DELETE", "/tables/orders"],
]) {
  const result = await api(method, `/${shopId}${path}`, body);
  check(`Studio refuses to ${name}`, result.status === 409 || result.status === 403, result);
}
const raw = attempt("exec", "lbreal-pg", "psql", "-U", "litebase", "-d", "litebase_meta", "-c", "DELETE FROM litebase.projects WHERE name = 'lbreal-shop'");
check("so does the metadata database", !raw.ok && /adopted/.test(raw.out), raw.out);
check("still nothing was restarted or changed", snapshot() === before);

section("Its public side cannot reach LiteBase");
const studioIps = Object.values(JSON.parse(docker("inspect", "-f", "{{json .NetworkSettings.Networks}}", "lbreal-studio"))).map((n) => n.IPAddress).filter(Boolean);
for (const ip of studioIps) {
  for (const from of [shop[4], shop[1]]) {
    const result = attempt("run", "--rm", "--network", `container:${from}`, "nginx:1.29-alpine", "wget", "-qO-", "-T", "3", `http://${ip}:3000/login`);
    check(`${from} cannot open Studio`, !result.ok, result.out.slice(0, 80));
  }
}
const lb = JSON.parse(docker("inspect", "-f", "{{json .NetworkSettings.Networks}}", "lbreal-pg")).lbreal.IPAddress;
check("nor LiteBase's database", !attempt("run", "--rm", "--network", `container:${shop[0]}`, "postgres:17-bookworm", "pg_isready", "-h", lb, "-t", "3").ok);

section("Upgrades and restarts");
docker("restart", "lbreal-studio");
await until("Studio after a restart", async () => (await fetch(`${studio}/login`)).ok);
check("a restarted Studio still reaches it", (await sql(shopId, "SELECT count(*) FROM orders")).rows[0][0] == 250);
docker("rm", "-f", "lbreal-studio");
execFileSync("bash", [process.env.START_STUDIO, "lbreal-studio", process.env.STUDIO_IMAGE, "23000"]);
await until("the new Studio", async () => (await fetch(`${studio}/login`)).ok);
check("a replaced Studio connects itself again", (await sql(shopId, "SELECT count(*) FROM orders")).rows[0][0] == 250);
check("the adopted containers did not notice", snapshot() === before);
execFileSync("bash", [process.env.COMPOSE, "--progress", "quiet", "up", "-d", "--force-recreate", "--no-deps", "--wait", "db"]);
await wait(1000);
const replaced = await until("the replaced database", async () => (await sql(shopId, "SELECT count(*) FROM orders")).rows[0][0] == 250, 60).catch((e) => e);
check("a database replaced by its own Compose file is found again", replaced === true, String(replaced));

section("Backups");
// Paused on purpose: its files must still be saved.
await api("POST", `/${A.id}/pause`);
// Rows keep arriving while the backup runs.
shopSql("CREATE TABLE public.busy (id int GENERATED ALWAYS AS IDENTITY, at timestamptz DEFAULT clock_timestamp())");
docker("exec", "-d", "lbreal-shop-db", "sh", "-c", "while :; do echo 'INSERT INTO public.busy DEFAULT VALUES;'; done | psql -U shopadmin -d shop -q");
const shopAdmin = { apikey: process.env.SERVICE, Authorization: `Bearer ${process.env.SERVICE}`, "content-type": "application/json" };
const put = (path, body) => docker("run", "--rm", "--network", "lbreal-shop-internal", "node:22-alpine", "node", "-e",
  `fetch("http://lbreal-shop-storage:5000${path}", { method: "POST", headers: ${JSON.stringify(shopAdmin)}, body: ${JSON.stringify(body)} }).then(async (r) => { if (!r.ok) throw await r.text(); })`);
put("/bucket", JSON.stringify({ id: "pics", name: "pics", public: false }));
put("/object/pics/a%20b/one.json", "{}");
const backups = spawnSync("docker", ["exec", "lbreal-host", "bash", "/backups.sh"], { encoding: "utf8" });
for (const line of backups.stdout.trim().split("\n")) {
  const [result, name] = line.split("\t");
  if (name) check(name, result === "ok", backups.stderr.slice(-1500));
}
check("every backup check ran", backups.status === 0, backups.stderr.slice(-1500));
attempt("exec", "lbreal-shop-db", "pkill", "-f", "psql -U shopadmin -d shop -q");
await wait(500); // Lets fetch notice that its idle connection was closed meanwhile.
await api("POST", `/${A.id}/resume`);

if (process.env.OLD_STUDIO) {
  section("Going back to the previous Studio");
  execFileSync("bash", [process.env.START_STUDIO, "lbreal-old", process.env.OLD_STUDIO, "23001"]);
  const old = "http://127.0.0.1:23001";
  await until("the old Studio", async () => (await fetch(`${old}/login`)).ok);
  const mark = snapshot();
  const list = await api("GET", "", undefined, old);
  check("it starts and lists projects", list.success, list);
  for (const [method, path] of [["DELETE", ""], ["POST", "/pause"]]) {
    const result = await api(method, `/${shopId}${path}`, undefined, old);
    check(`it cannot ${path.slice(1) || "delete"} the adopted project`, !result.success, result);
  }
  check("and the adopted containers are untouched", snapshot() === mark && shopSql("SELECT count(*) FROM orders") === "250");
  docker("rm", "-f", "lbreal-old");
}

section("Releasing it");
const mark = snapshot();
const released = await api("DELETE", `/${shopId}/adoption`);
check("the record is removed", released.success && (await api("GET", `/${shopId}`)).status === 404, released);
check("so is the private network", !docker("network", "ls").includes("litebase-admin-"));
check("the project keeps running as before", snapshot() === mark && shopSql("SELECT count(*) FROM orders") === "250" && networksOf(shop[0]) === "lbreal-shop-internal");

// Docker cannot start a container that refers to a network that is gone.
const second = await api("POST", "/adopt", request);
docker("stop", shop[0]);
const whileStopped = await api("DELETE", `/${second.data?.project_id}/adoption`);
docker("start", shop[0]);
const back = await until("the database after releasing it while it was stopped", () => shopSql("SELECT count(*) FROM orders") === "250", 30).catch(() => false);
check("a database that was stopped when it was released starts again", whileStopped.success && back && networksOf(shop[0]) === "lbreal-shop-internal", { second, whileStopped });

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
