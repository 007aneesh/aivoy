# Deploying aivoy

Two supported paths: the Docker image, which runs anywhere, or Vercel with Neon and Clerk. Both need Postgres 14+ (16 with pgvector recommended) and a Clerk instance for console sign-in.

## Configuration

Every process reads the same variables. `.env.example` documents each one.

| Name | Required | Notes |
|---|---|---|
| `DATABASE_URL` | yes | Pooled connection string. TLS is used automatically for non-local hosts (`DATABASE_SSL=auto`). |
| `AIVOY_MASTER_KEY` | yes | 32 random bytes, base64: `openssl rand -base64 32`. Seals tenant LLM keys. |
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

If `AIVOY_MASTER_KEY` leaks: generate a new one, then re-encrypt every row in `provider_credentials` while both keys are available:

```ts
for (const row of provider_credentials) {
  const plaintext = openSecretWith(OLD_KEY, row.encrypted_key);
  row.encrypted_key = sealSecretWith(NEW_KEY, plaintext);
}
```

Then switch the variable to the new key and remove the old one. Envelope encryption with online rotation is planned in v2 (docs/architecture/v2.md §10.5).

## Cost notes

- Neon: the free tier (0.5 GB) holds until `usage_events` passes roughly 5M rows. Prune old events or upgrade.
- Clerk: free up to 10k MAU.

## Publishing the npm package

Publishing a GitHub release runs `.github/workflows/npm-publish.yml`, which typechecks, tests, builds and publishes `packages/aivoy` with npm provenance. Bump the version in `packages/aivoy/package.json` and update its CHANGELOG first. Requires the `npm_token` repository secret.
