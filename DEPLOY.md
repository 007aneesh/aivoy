# Deploying aivoy

Two supported paths: the Docker image, which runs anywhere, or Vercel with Neon and Clerk. Both need Postgres 14+ (16 with pgvector recommended) and a Clerk instance for console sign-in.

## Configuration

Every process reads the same variables. `.env.example` documents each one.

| Name | Required | Notes |
|---|---|---|
| `DATABASE_URL` | yes | Pooled connection string. TLS is used automatically for non-local hosts (`DATABASE_SSL=auto`). |
| `AIVOY_MASTER_KEY` | yes | 32 random bytes, base64: `openssl rand -base64 32`. Wraps the data keys that seal provider API keys. |
| `AIVOY_MASTER_KEYS_PREVIOUS` | no | Comma-separated old master keys, kept during a rotation. See [Master-key rotation](#master-key-rotation). |
| `AIVOY_AUTH_PROVIDER` | no | `clerk` (default) or `dev`. `dev` is for local work only; configuration rejects it when `NODE_ENV=production`. |
| `CLERK_SECRET_KEY` | yes | Clerk dashboard, API keys. |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | yes | Compiled into the browser bundle: a build-time value. |
| `NEXT_PUBLIC_APP_URL` | yes | Public URL of the console, e.g. `https://aivoy.example.com`. |
| `NEXT_PUBLIC_CLERK_SIGN_IN_URL` etc. | no | Defaults: `/sign-in`, `/sign-up`, `/dashboard`. |
| `LOG_LEVEL` | no | `debug`, `info` (default), `warn`, `error`. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | no | OTLP/HTTP collector. Tracing is off when unset. |
| `DATABASE_POOL_MAX` | no | Defaults to 10, or 1 on Vercel. |

Configuration is validated when a process starts. A missing or invalid value stops it with every problem listed. Run `aivoy doctor` (or the image's `doctor` role) to check a deployment's configuration and dependencies.

## Docker

```bash
docker build -t aivoy \
  --build-arg NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_live_... \
  --build-arg NEXT_PUBLIC_APP_URL=https://aivoy.example.com .

docker run --rm --env-file .env aivoy migrate     # apply migrations, then exit
docker run --rm --env-file .env aivoy doctor      # optional: check everything
docker run -d -p 3030:3030 --env-file .env aivoy  # console + embed API
```

| Role | Does |
|---|---|
| `console` (default) | Next.js console and the public `/embed/*` API on `$PORT` (3030) |
| `migrate` | Applies pending migrations and exits. Run it before each new `console` version. |
| `doctor` | Checks configuration, database, pgvector and migrations. Exits 1 on a problem. |
| `cli <args>` | Any `aivoy` CLI command |

The image runs as a non-root user, uses `tini` as PID 1, and has a `HEALTHCHECK` on `/api/live`. Point your load balancer's readiness check at `/api/health` (503 when the database is unreachable).

To try the whole stack locally:

```bash
docker compose --profile app up --build   # Postgres, migrate, console
```

On Kubernetes, run `migrate` as a Job (or init container) per release and `console` as a Deployment with `/api/live` as the liveness probe and `/api/health` as the readiness probe.

## Vercel + Neon + Clerk

1. Create a Neon database and run migrations against it once:
   ```bash
   DATABASE_URL='postgres://...neon...' pnpm aivoy migrate
   ```
2. Import the repo into Vercel with root directory `apps/cloud`. `vercel.json` installs from the repo root and builds with `turbo run build --filter=@aivoy/cloud`, which builds the widget bundle first.
3. Add the variables from the table above and deploy.

Streaming chats are long-lived function invocations. Hobby's execution limit is too small for production; use Pro.

Run `pnpm aivoy migrate` against the production database whenever `packages/db/migrations` gains a file, before deploying the code that needs it.

## Migrations

```bash
pnpm aivoy migrate            # apply
pnpm aivoy migrate --status   # list pending without applying
```

`packages/db/migrations/meta/` is committed: Drizzle needs `_journal.json` to apply migrations. Databases migrated before v2 M1 are recognized as up to date (see `packages/db/README.md`).

## Smoke test after deploy

```bash
curl https://YOUR-HOST/api/live
curl https://YOUR-HOST/api/health
curl -I https://YOUR-HOST/embed/loader.js
curl -I https://YOUR-HOST/embed/standalone.js
```

All four should return 200.

## Master-key rotation

Each provider credential is sealed with its own data key, and the master key wraps that data key. Rotation rewraps the data keys and leaves the sealed API keys untouched.

1. Generate a new key: `openssl rand -base64 32`.
2. Set `AIVOY_MASTER_KEY` to the new key and add the old one to `AIVOY_MASTER_KEYS_PREVIOUS`. Deploy. Every process can now read both.
3. Run `pnpm aivoy secrets rewrap` (Docker: `docker run --rm --env-file .env aivoy cli secrets rewrap`). Use `--dry-run` first to see the counts. The command is safe to run again.
4. `pnpm aivoy doctor` reports `credentials use the current master key` when nothing is left. Remove the old key from `AIVOY_MASTER_KEYS_PREVIOUS` and deploy again.

## Upgrading from v1

Migration `0005_v2_organizations` converts v1 data in place when `aivoy migrate` runs:

- Tenants become organizations. Personal tenants get their Clerk user as owner. Members of Clerk team organizations are added on their next sign-in: `org:admin` becomes admin, any other role becomes editor, and the first admin becomes owner.
- Each organization gets Development and Production environments. The current assistant, model and enabled tools become version 1, live in both, so chat keeps answering exactly as before.
- Existing tokens serve Production.

v1 credentials stay readable with the same master key. Run `pnpm aivoy secrets rewrap` afterwards to convert them to envelopes. `aivoy doctor` warns until you do.

## Cost notes

- Neon: the free tier (0.5 GB) holds until `usage_events` passes roughly 5M rows. Prune old events or upgrade.
- Clerk: free up to 10k MAU.

## Publishing the npm package

Publishing a GitHub release runs `.github/workflows/npm-publish.yml`, which typechecks, tests, builds and publishes `packages/aivoy` with npm provenance. Bump the version in `packages/aivoy/package.json` and update its CHANGELOG first. Requires the `npm_token` repository secret.
