# Files, public addresses, text messages and adopted projects

## Upgrading to this version

1. Back up, and check that the backup restores.
2. Update the metadata database. This can be repeated safely and does not touch
   any project:

   ```bash
   psql -v ON_ERROR_STOP=1 -d litebase_meta -f scripts/migrations/002_services_and_adoption.sql
   psql -v ON_ERROR_STOP=1 -d litebase_meta -f scripts/migrations/003_logs.sql
   ```

3. Replace Studio.

Existing projects are not changed or restarted. New projects use GoTrue v2.199.0;
existing ones keep their version. To go back, start the previous Studio again: it
works with the updated metadata database, and cannot delete or pause an adopted
project. Projects that were given storage or a gateway keep running, but the
previous Studio neither shows nor removes those services. It also does not know
where an adopted project's database is: its table and SQL pages look for a database
of that name on LiteBase's own server. Do not use them for adopted projects.

## Files and one address for everything

A project can have file storage (`supabase/storage-api`, files on this server)
and a gateway: one address with the same paths as Supabase, to use as the
Supabase URL in `supabase-js`. Turn them on when creating a project, or later
under Settings. Addresses in use keep working. Storage needs PostgreSQL 16 or
newer, and a project that has its own database accounts.

| Setting | Purpose |
| --- | --- |
| `LITEBASE_PROXY_NETWORK` | Docker network of your Traefik proxy, `coolify` with Coolify. A gateway with a public address then joins it and Traefik gets its certificate. Empty: gateways only listen on `127.0.0.1`, and you point your own proxy at them. |
| `LITEBASE_PROXY_CERT_RESOLVER`, `LITEBASE_PROXY_HTTP_ENTRYPOINT`, `LITEBASE_PROXY_HTTPS_ENTRYPOINT` | Names in your Traefik configuration. Defaults `letsencrypt`, `http` and `https`. |
| `LITEBASE_CLIENT_IP_HEADER` | Header in which your proxy sends the visitor's address. Default `X-Real-IP`. Sign-in limits use it, so your proxy must set it itself and not pass on a visitor's own value. Cloudflare's header is only believed for requests from Cloudflare. |
| `LITEBASE_GATEWAY_PORT_BASE` | First port for gateways. Default `8800`. |
| `LITEBASE_GOTRUE_IMAGE`, `LITEBASE_STORAGE_IMAGE`, `LITEBASE_GATEWAY_IMAGE` | Use other versions. Test them first, as described below. |

Point the domain's DNS at the server before saving a public address. Only the
gateway joins the proxy's network; sign-in, data and storage stay private. Uploads
are limited to 50 MB. There is no image resizing, realtime or edge functions.

## Text messages

Under Auth, "Phone sign-in" uses GoTrue's *Send SMS hook*: GoTrue sends each code
to an `https` address of yours, signed with a secret in the form `v1,whsec_...`.
Your service checks the signature and sends the message.

## Adopting a project that already runs

LiteBase can show, query and back up a project that something else created, such
as your own Docker Compose file. It needs containers for PostgreSQL, GoTrue and
PostgREST, and optionally storage and a gateway, on the same server as Studio.

```bash
export LITEBASE_URL=http://localhost:3000 LITEBASE_API_TOKEN=...
node scripts/adopt-project.mjs my-shop "My shop" \
  --database=shop-db --auth=shop-auth --rest=shop-rest \
  --storage=shop-storage --gateway=shop-gateway
```

This only checks that the containers belong together: the same database on a network
they share, JWT secret and keys. Run it again with `--apply` to adopt the project.
It then also checks that the services' own accounts work in that database.

**What changes.** LiteBase saves a record, with the keys it read from the
containers. It creates the private network `litebase-admin-<name>`, with only
Studio and that database on it. No container is restarted, recreated or given a
port, and open connections stay open. Nothing in the database changes.

**What Studio can do.** Show the project and its settings, edit rows and users,
and run SQL as the role that owns the app's tables. It refuses to delete, pause
or reconfigure the project, drop its tables and columns, or change its extensions. The metadata database
refuses too, so neither an older Studio nor a mistake there can do it. SQL that
you type in the editor is not limited in this way.

**Upgrades** stay where the containers are defined. If one is replaced under the
same name, Studio connects to it again within 30 seconds. If its keys or
passwords change, stop managing the project and adopt it again.

**To undo it**, choose "Stop managing" under Settings, or run
`node scripts/adopt-project.mjs --release <project id>`. This removes the record
and the private network. The project keeps running.

**Never remove the network `litebase-admin-<name>` by hand while the database
container is stopped**, also not with `docker network prune`. Docker then refuses to
start that container until `docker network disconnect` or a new container.
Studio disconnects the container first.

**Risks.** Studio's database now also holds this project's administrator password
and keys, so protect Studio and its backups as well as the project itself. Anyone
who controls Studio controls every project in it. Use a separate LiteBase
installation for projects that must not share that risk.

## Testing with the real services

```bash
cd studio && docker build -t litebase-studio:dev .
SUPABASE_JS=/path/to/node_modules/@supabase/supabase-js tests/real/run.sh
```

Use an empty, disposable Docker server: set `DOCKER_HOST`. The script refuses a
server that runs other containers. It tests everything described here and in
[BACKUPS.md](BACKUPS.md) with real containers, then removes them. Set
`OLD_STUDIO` to an image of the previous version to test the upgrade and going
back as well.

Last run on 2026-12-12 on arm64, with PostgreSQL 17, GoTrue v2.199.0, PostgREST
v14.11, storage-api v1.109.2, nginx 1.29 and Traefik 3.6. Not tested: real
certificates, a Docker server on another machine, and Google or Apple sign-in.
