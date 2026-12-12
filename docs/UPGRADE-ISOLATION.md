# Upgrading an existing installation: access and project isolation

This release closes serious access-control holes in Studio. It also gives each
new project its own database accounts. **Do the steps in this order**, and
practise on a restored copy first.

## What was wrong

- Pages and API routes only checked that a session cookie existed, not that it
  was valid. Many read routes had no other check.
- Project responses included the JWT secret, service role key and SMTP password.
- "Read-only" SQL checked only the first word, so data could still be changed.
  Every project's SQL ran as one shared database account.
- The demo username and password were in the README and the login page. They are
  still in git history, so treat that password as public.

## 1. Before anything else: limit who can reach Studio

Allow only administrators to reach Studio, for example with Cloudflare Access,
a VPN or an IP allowlist. Make sure it cannot be reached directly, around that
check. Remove `LITEBASE_DEMO_PASSWORD` to turn the demo account off.

If Studio was public, keep its access logs and review them before they expire.
Look for requests to `/api/studio/` that you do not recognise. No findings does
not prove nothing happened: the logs may be incomplete.

## 2. Back up, and prove the backup restores

Install [age](https://age-encryption.org) and create a key on **another**
machine. Only its public key belongs on the database server. Then run:

```bash
AGE_RECIPIENT=age1... scripts/backup.sh /var/backups/litebase
```

On a private machine with the private key and the same or a newer PostgreSQL:

```bash
AGE_IDENTITY=/path/to/key.txt scripts/restore-test.sh /path/to/backup
```

`backup.sh` needs a PostgreSQL superuser. It connects with `PGHOST`, `PGPORT`,
`PGUSER` and `PGPASSWORD`. It replaces the old script, which did not save
accounts and only worked with one container name, so **update any scheduled
job**: the old command now stops with an error. Docker volumes, container
settings added by hand and `.env` files are not included. Back those up too.

## 3. Update the metadata database

```bash
psql -v ON_ERROR_STOP=1 -d litebase_meta -f scripts/migrations/001_project_isolation.sql
```

- It stops, and changes nothing, if two projects share a port. Fix that first.
- Older versions saved some sign-in settings but never applied them. The first
  run records the values older versions always used: sign-up on, email
  auto-confirm **on**, and 3600-second tokens. This keeps products working as
  they do now. **Compare them with each GoTrue container's real environment**,
  because someone may have changed it by hand. Then decide whether to turn
  auto-confirm off for each product: that changes how its users sign up.
- Custom email templates saved earlier were not used either. Once
  `LITEBASE_TEMPLATE_BASE_URL` is set, saving a template starts using it. Other
  saved templates are not applied until you save them.

## 4. Close databases to other accounts

PostgreSQL lets every account connect to every database by default. New
projects cannot be created until LiteBase's databases are closed.

```bash
scripts/harden-isolation.sh
```

This shows the databases and accounts involved, and changes nothing. Find every
account that needs access, including replication, reporting and occasional jobs
that are not connected now. Then:

```bash
KEEP="account_a account_b" scripts/harden-isolation.sh --apply
```

Each account in `KEEP` keeps access to all the databases listed. If one needs
only some of them, grant it access by hand instead. Check every product
afterwards. Existing connections stay open, so a missing account may only show
up when it reconnects. To undo it for one database:

```sql
GRANT CONNECT, TEMPORARY ON DATABASE <name> TO PUBLIC;
```

PostgreSQL's `pg_hba.conf` must also allow the new `lb_*` accounts to connect
from Studio and from the Docker network, with `scram-sha-256`. Do not use
`trust`.

## 5. Update Studio

| Setting | Purpose |
| --- | --- |
| `STUDIO_PASSWORD` | Required. Without it, nobody can sign in. |
| `DOCKER_GID` | Required by `docker-compose.yml`: the output of `stat -c %g /var/run/docker.sock` on the server. Studio does not run as root, so without this group it cannot reach Docker. With `docker run`, use `--group-add <that number>`. Hosting panels may ignore this option: Coolify's documentation does not list it. Check the running container with `docker exec <studio> id`. |
| `LITEBASE_NETWORK` | Docker network for Studio's new services. Default `litebase`. |
| `LITEBASE_GOTRUE_PORT_BASE`, `LITEBASE_POSTGREST_PORT_BASE` | First port for each service. Defaults `9900` and `3100`. Each uses a range of 99 ports. |
| `LITEBASE_SERVICE_MEMORY_MB` | Memory limit for each new service. Default: none. |
| `SMTP_HOST` and the other `SMTP_*` settings | Optional mail server for new projects when none is saved in Studio. Never applied to existing projects. |
| `LITEBASE_API_TOKEN` | Optional. At least 32 random characters. Scripts that have it are administrators. |
| `LITEBASE_SERVICE_BIND_IP` | Address for new services' ports. Default `127.0.0.1`. |
| `LITEBASE_GOTRUE_NETWORKS` | Docker networks, separated by commas, that new GoTrue services join, such as `coolify`. Anything on these networks can reach GoTrue. |
| `SERVICE_PG_HOST`, `SERVICE_PG_PORT` | PostgreSQL's address as seen from the containers, if it differs from `PG_HOST`. Also used in the connection details Studio shows. |
| `LITEBASE_TEMPLATE_BASE_URL` | Studio's address as seen from GoTrue, for custom emails. If Studio is behind access control, GoTrue must still be able to reach `/api/public/email-templates/`. |

- Everyone has to sign in again. Sessions now last 12 hours.
- Ports bind to `127.0.0.1`, including Studio and PgBouncer in
  `docker-compose.yml`. Move anything that used them directly **before**
  updating. A proxy running in a container cannot reach the host's
  `127.0.0.1`; connect it to the service's Docker network instead.
- The login limit counts attempts by the last `X-Forwarded-For` address. Your
  proxy must set this header. The limit is kept in memory for each Studio
  process, so on Vercel it is weak. The access control in step 1 still matters.
- Existing containers are not changed until someone saves a sign-in setting or
  email template. Only GoTrue is then replaced, with a short interruption. Its
  image, ports, networks and settings added by hand are kept.

## 6. Replace exposed keys

If Studio could be reached by others, assume its keys may have been read. Plan a
replacement for each product. A new JWT secret signs out its users and changes
both API keys, so the product must be updated at the same time. Also replace the
Studio password, database passwords, SMTP passwords and Docker client
certificates that Studio used. Studio cannot change keys yet.

## Projects created by older versions

Older versions created GoTrue's tables by hand and marked its migrations as
done, so GoTrue never corrected them. With GoTrue v2.158.1, emailed sign-in
codes failed because a column was missing, and other columns differed too.
Their `auth.uid()` also used a setting that PostgREST no longer sends, so
row-level security could not tell who was signed in.

**New projects let GoTrue create everything. Existing projects are not changed.**
Before relying on one, test sign-in and row-level security with two users. If
something is wrong, do not edit the list of finished migrations. Create a new
project and move the data, after practising on a copy.

GoTrue's migrations need a role named `postgres`. If the server has none,
LiteBase creates one that cannot sign in.

## Two installations on one server

Each installation knows only its own projects. With the default settings, a
second one tries ports that the first already uses, so creating a project fails.
Its services would also share the first one's network. Set a different
`LITEBASE_NETWORK` and both port bases for the second one, and do not use the
same project name in both: container names are shared across the server.

## Limits

- **Existing projects still use the shared database account.** Their GoTrue and
  PostgREST services hold its password, and it can reach every project,
  **including new ones**. Full isolation requires moving those projects, or
  running sensitive products on a separate PostgreSQL server.
- Studio and its database hold every project's passwords and keys in plain
  text. Anyone who controls Studio, its database or its Docker access controls
  every project.
- PostgreSQL accounts exist across the whole server. A product that creates its
  own accounts must use different names in test and production, or separate
  servers. After adding an account, give it access to its own database:
  `GRANT CONNECT ON DATABASE <name> TO <account>;`
- New tables in `public` can still be read with the public API key until
  row-level security is turned on. This existing default has not changed.
- If Studio's PostgreSQL account is a superuser, changes to tables show up in a
  new project's API at once. Otherwise, and for older projects, run
  `NOTIFY pgrst, 'reload schema';` in that project's database after each change.
- PgBouncer does not know the new accounts. New projects connect directly.
- Public HTTPS addresses need a Traefik proxy or your own configuration. See
  [SERVICES-AND-ADOPTION.md](SERVICES-AND-ADOPTION.md).

## Tests

```bash
cd studio && PGBIN=/path/to/postgresql/bin pnpm test
```

This starts a temporary PostgreSQL server, runs the tests and removes it. It
covers access control for every API route, database accounts (as a superuser
and as a limited administrator), project creation and cleanup, and the upgrade,
access, backup and restore scripts.

**These tests simulate Docker and use age's JavaScript library.** They cannot
find problems in the real services. After changing the Docker, GoTrue or
PostgREST code or versions, also test on a machine with Docker: create two
projects and check that they cannot reach each other, sign in with an emailed
code, check row-level security with two users, change a setting, pause, resume
and delete. Then run a backup and restore test with the real `age` command.

This was last done on 2026-11-30, on an empty installation on arm64, with
PostgreSQL 16.16, GoTrue v2.158.1, PostgREST v14.11 and age 1.3.2. It was
also done as a second installation, with its own network, ports and memory
limits, on a machine where the default network and ports were in use. The upgrade
of an existing installation, PgBouncer, Docker Compose, a remote Docker server
and Google or Apple sign-in were not tested this way.
