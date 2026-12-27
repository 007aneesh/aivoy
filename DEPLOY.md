# Deploying aivoy

Two supported paths: the Docker image, which runs anywhere, or Vercel with Neon and Clerk. Both need Postgres 14+ with pgvector 0.8 or later (16 recommended) and a Clerk instance for console sign-in.

Since v2 M3a, chat runs in a separate **runtime** service ([ADR 0001](./docs/architecture/adr/0001-runtime-as-separate-service.md)). Every deployment runs three processes from the same image: `console`, `runtime` and, since M5a, `worker`, which ingests knowledge. The console's `/embed/*` chat routes forward to the runtime, so existing embeds keep their URLs. Without a runtime they answer 502. The console itself answers `/embed/v1/config`, so the chat button shows while the runtime starts. Without a worker, uploads and crawls wait; chat is unaffected.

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
| `OTEL_EXPORTER_OTLP_ENDPOINT` | no | OTLP/HTTP collector. When set, the runtime, worker and console export traces and push metrics every 15 s. Off when unset. |
| `AIVOY_METRICS_PORT` | no | Runtime and worker. Serves Prometheus metrics at `http://<host>:<port>/metrics`. Off when unset. Keep the port on the private network. |
| `DATABASE_POOL_MAX` | no | Defaults to 10, or 1 on Vercel. |
| `AIVOY_RUNTIME_URL` | console | Where the console reaches the runtime. Default `http://localhost:3040`. |
| `AIVOY_RUNTIME_PORT` | no | Port the runtime listens on. Default 3040. |
| `AIVOY_RUNTIME_DRAIN_MS` | no | On SIGTERM, how long in-flight runs may finish before they are stopped. Default 25000. Keep it below your orchestrator's grace period. |
| `AIVOY_RUN_MAX_MS` | no | Longest a single run may take. Default 120000. |
| `REDIS_URL` | no | When set, runtime instances notify each other through Redis pub/sub instead of Postgres `LISTEN/NOTIFY`, and rate-limit buckets live in Redis instead of an unlogged Postgres table. The console must use the same value: it publishes cache invalidations on the same channel. |
| `AIVOY_SESSION_MAX_HOURS` | no | How long a chat session can be refreshed after it starts. Default 24. |
| `AIVOY_TRUST_PROXY` | no | Number of proxies in front of this service that append to `X-Forwarded-For`. The console and the runtime each count their own. Default 0 (1 for a console on Vercel): the header is ignored. Set it to 1 behind one load balancer. Too high a value lets clients choose their own address. See [Client addresses](#client-addresses). |
| `AIVOY_AUTH_PROVIDER` | no | Who signs people in to the console: `clerk` (default), `aivoy` ([aivoy's own sign-in](#sign-in-without-clerk)) or `dev` (local only). |
| `AIVOY_GITHUB_CLIENT_ID`, `_SECRET`; `AIVOY_GOOGLE_CLIENT_ID`, `_SECRET` | with `aivoy` | Sign-in with GitHub and Google. Set both values of a pair. |
| `AIVOY_AUTH_PASSWORD` | no | `true` or `false`. Sign-in with an email address and a password. On by default only without GitHub and Google. |
| `AIVOY_SIGN_UP`, `AIVOY_SIGN_UP_EMAILS` | no | `open` (default) lets anyone create an account. `invite` needs an invite link, or an address on the comma-separated list, checked by GitHub or Google. |
| `AIVOY_WEBHOOK_ALLOW_PRIVATE` | no | `true` lets tool webhooks reach private and loopback addresses. Default off. Anyone who can edit tools could then read what the runtime can reach. Set it on the console and the runtime. |
| `AIVOY_LIMIT_*` | no | Instance rate-limit defaults: `IP_PER_MIN` (60), `SESSION_PER_MIN` (20), `MESSAGES_PER_SESSION` (200), `KEY_SESSIONS_PER_MIN` (120), `KEY_PER_MIN` (600), `ORG_PER_MIN` (1200), `ORG_CONCURRENT_RUNS` (100). Keys and organizations override them in the console. |
| `AIVOY_CONVERSATION_RETENTION_DAYS` | no | Conversations, their messages and v1 runs older than this are deleted. Default 90. |
| `AIVOY_RUN_STEPS_RETENTION_DAYS` | no | Run event logs (used to resume streams) older than this are dropped by month. Default 30. |
| `AIVOY_WORKER_PORT` | no | Port of the worker's `/api/live` and `/api/health`. Default 3050. |
| `AIVOY_WORKER_METRICS_PORT` | no | Used by the worker instead of `AIVOY_METRICS_PORT`, for a runtime and a worker on one machine. |
| `AIVOY_WORKER_CONCURRENCY` | no | Documents one worker ingests at once. Default 4. |
| `AIVOY_WORKER_DRAIN_MS` | no | On SIGTERM, how long running jobs may finish. Default 25000. An unfinished job is retried by another worker. |
| `AIVOY_CRAWL_ALLOW_PRIVATE` | no | `true` lets the crawler reach private and loopback addresses. Default off. Anyone who can edit knowledge could then read what the worker can reach. Set it on the console and the worker. |
| `AIVOY_S3_BUCKET`, `_ENDPOINT`, `_REGION`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY` | no | An S3-compatible bucket for knowledge files, in place of Postgres. Set the same values on the console and the worker. Files stored before stay readable in Postgres. Region defaults to `us-east-1`. |

The runtime and the worker need `DATABASE_URL` and `AIVOY_MASTER_KEY` (it decrypts provider keys), but no Clerk keys or `NEXT_PUBLIC_*` values.

Configuration is validated when a process starts. A missing or invalid value stops it with every problem listed. Run `aivoy doctor` (or the image's `doctor` role) to check a deployment's configuration and dependencies.

## Sign-in without Clerk

Set `AIVOY_AUTH_PROVIDER=aivoy` on the console. Accounts and sessions then live in aivoy's own database, and Clerk's keys are not needed at runtime. The image build still asks for `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` until Clerk is removed.

- **GitHub:** Settings > Developer settings > OAuth Apps > New. Set the callback URL to `https://YOUR-CONSOLE/api/auth/callback/github`.
- **Google:** Google Cloud console > APIs & Services > Credentials > Create OAuth client ID, type Web application. Set the redirect URI to `https://YOUR-CONSOLE/api/auth/callback/google`. The consent screen needs only the `email`, `profile` and `openid` scopes. Publish the app, or only its test users can sign in.
- **Passwords** need neither. aivoy sends no email: if someone forgets theirs, run `pnpm aivoy users reset-password person@example.com` (or the image's `cli` role). It prints a new password once and signs them out everywhere.
- **Invited people only:** set `AIVOY_SIGN_UP=invite`. For the first account, list your own address in `AIVOY_SIGN_UP_EMAILS` and sign in with GitHub or Google. With passwords, create the first account while sign-up is open, then change it.
- **Set `AIVOY_TRUST_PROXY`** correctly. Otherwise all visitors share one limit of 20 sign-in attempts a minute.
- **People who used Clerk** get a new account and do not see their old organizations. Do not switch a console with users yet; moving them comes next ([plan](./docs/architecture/own-sign-in-plan.md)).
- **A new `AIVOY_MASTER_KEY`** signs everyone out.

## Docker

```bash
docker build -t aivoy \
  --build-arg NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_live_... \
  --build-arg NEXT_PUBLIC_APP_URL=https://aivoy.example.com .

docker run --rm --env-file .env aivoy migrate                  # apply migrations, then exit
docker run -d -p 3040:3040 --env-file .env aivoy runtime       # chat runtime
docker run -d --stop-timeout 35 --env-file .env aivoy worker    # knowledge jobs
docker run -d -p 3030:3030 --env-file .env \
  -e AIVOY_RUNTIME_URL=http://RUNTIME_HOST:3040 aivoy            # console
docker run --rm --env-file .env aivoy doctor                   # optional: check everything
```

| Role | Does |
|---|---|
| `console` (default) | Next.js console and the widget bundles on `$PORT` (3030). Chat under `/embed/*` forwards to the runtime. |
| `runtime` | Chat runtime on `AIVOY_RUNTIME_PORT` (3040): the v2 API (`/v2/*`) and the v1 embed API. Scale it on its own. |
| `worker` | Ingests documents and crawls websites. Run one or more; they share the jobs. Serves only health checks, on `AIVOY_WORKER_PORT` (3050): do not expose it. |
| `services` | Applies pending migrations, then runs `runtime` and `worker` in one container, for small deployments. Run one instance. If either process ends, the container stops so that the host restarts both. |
| `migrate` | Applies pending migrations, prepares the job queue and exits. Run it before each new `console` version. |
| `doctor` | Checks configuration, database, pgvector, migrations, the event bus and runtime reachability. Exits 1 on a problem. |
| `cli <args>` | Any `aivoy` CLI command |

The image runs as a non-root user, uses `tini` as PID 1, and has a `HEALTHCHECK` on `/api/live` of the role it runs. Point your load balancer's readiness check at `/api/health` (503 when the database, or for the runtime the event bus, is unreachable).

On SIGTERM the runtime stops accepting connections, lets in-flight runs finish for up to `AIVOY_RUNTIME_DRAIN_MS`, then ends the rest with a `shutdown` error the widget shows as retryable. Give the container a stop timeout longer than the drain (`docker stop -t 30`, or `terminationGracePeriodSeconds: 30` on Kubernetes). A client whose stream was cut reconnects to any instance with `Last-Event-ID`.

Runs are spread across runtime instances by the load balancer. No sticky sessions are needed: every run's events are in Postgres, and the event bus tells the instance a client is connected to when new ones arrive.

To try the whole stack locally:

```bash
docker compose --profile app up --build   # Postgres, migrate, runtime, worker, console
```

On Kubernetes, run `migrate` as a Job (or init container) per release, and `console`, `runtime` and `worker` as separate Deployments, each with `/api/live` as the liveness probe and `/api/health` as the readiness probe.

## Vercel + Neon + Clerk

1. Create a Neon database and run migrations against it once:
   ```bash
   DATABASE_URL='postgres://...neon...' pnpm aivoy migrate
   ```
2. Import the repo into Vercel with root directory `apps/cloud`. `vercel.json` installs from the repo root and builds with `turbo run build --filter=@aivoy/cloud`, which builds the widget bundle first.
3. Run the `runtime` and `worker` containers on a host for long-lived processes (Fly.io, Render, Railway, ECS, Kubernetes) with the same `DATABASE_URL` and `AIVOY_MASTER_KEY`.
4. Add the variables from the table above to Vercel, with `AIVOY_RUNTIME_URL` set to the runtime's URL, and deploy.

Vercel forwards `/embed/v1/chat` to the runtime, so each chat is still one long-lived function invocation on Vercel. A function may run for 300 seconds, on Hobby too, and aivoy stops a run after 120 (`AIVOY_RUN_MAX_MS`).

Vercel refuses request bodies over 4.5 MB, so larger knowledge uploads need the console on another host.

Run `pnpm aivoy migrate` against the production database whenever `packages/db/migrations` gains a file, before deploying the code that needs it.

## Render

`deploy/render/staging.yaml` is a [Render Blueprint](https://render.com/docs/blueprint-spec) for a staging copy on Render's free plan. It runs two services from this repository's Dockerfile: the console, and `services`, which is the runtime and the worker in one container. Deploys start by hand.

1. Make a database for it. With Neon, create a branch from production: a copy to rehearse the upgrade on. Do not point staging at the production database: the first start applies all pending migrations.
2. Copy the branch's **direct** connection string. Neon's default string goes through a connection pooler (`-pooler` in the host), which does not support `LISTEN/NOTIFY`. The runtime would start and look healthy, but instances would miss each other's events and cache invalidations.
3. In Render, choose New > Blueprint, this repository and the branch to test, and set the Blueprint path to `deploy/render/staging.yaml`.
4. Enter the secrets Render asks for. `AIVOY_MASTER_KEY` must be the key of the copied database, or its provider keys cannot be read.
5. Run the [smoke test](#smoke-test-after-deploy).

- **Free services sleep** after 15 minutes without requests and take a minute or more to wake. Opening a page with the widget wakes the runtime service. A message sent before it is up shows "Waking up" and goes out once it is; after three minutes the visitor sees an error. A collection's page in the console wakes it too, and keeps it awake while documents are processing and the page is open. Scheduled crawls wait until something wakes it. Render says not to use free services for production.
- **Client addresses:** the Blueprint sets `AIVOY_TRUST_PROXY=3` on both services. See [Client addresses](#client-addresses).
- **Neon compute:** while the worker runs, the database does not suspend. Neon counts compute per project, across branches, so staging uses the same free allowance as production. Do not keep the service awake with an uptime monitor.
- **For production** on Render, use paid services instead: separate `runtime` and `worker` services, and `migrate` as the runtime's pre-deploy command.

### Client addresses

The per-address rate limit needs the visitor's own address. The widget calls the console, which forwards to the runtime. The console reads the address from `X-Forwarded-For` and sends it along in `X-Aivoy-Client-Address`, signed with a key derived from `AIVOY_MASTER_KEY`. The runtime believes that header only when the signature is right and less than five minutes old. For requests that do not come through the console, it reads `X-Forwarded-For` itself.

So each service needs `AIVOY_TRUST_PROXY` set to the number of proxies in front of **it**:

| Service on | `AIVOY_TRUST_PROXY` | |
|---|---|---|
| Vercel (console) | 1, the default there | Vercel [replaces the header](https://vercel.com/docs/headers/request-headers) with one entry |
| Render | 3 | Measured on 25 December 2026. Render does not document it |
| One load balancer of your own | 1 | |

With too low a number, visitors share one limit. With too high a number, a visitor can make an address up.

To measure another host, set the runtime's number to 6 and send `POST /v2/session` straight to it with nine made-up addresses in `X-Forwarded-For`. Then read the newest `ip:` key in `rate_limit_buckets`. If it is the made-up address in place `n`, the host appends `n - 4`. If it is your own address, it appends 6.

## Beta

A second copy of aivoy for invited testers, next to the live site and sharing nothing with it: its own Neon project, Clerk application, master key, Vercel project and Render service. All of them fit free plans. Both hosts deploy the `beta` branch.

1. **Neon:** create a new project in AWS US East 1 (N. Virginia), near the runtime. If Vercel manages your Neon account, Neon's "New project" button is disabled: use Storage > Create Storage > Neon in Vercel instead, and do not connect the database to a project. Set its compute size to 0.25 CU, minimum and maximum: the free plan's 100 CU-hours then last 400 hours a month. Copy the **direct** connection string (without `-pooler`) and the pooled one.
2. **Clerk:** create a new application and set its access mode to Invite-only. A development instance allows 100 users.
3. **Master key:** run `openssl rand -base64 32` and store the result in a password manager. Vercel and Render cannot show it again, and without it every stored provider key is lost.
4. **Render:** New > Blueprint, this repository, branch `beta`, Blueprint path `deploy/render/beta.yaml`. Enter the direct connection string, the master key and Clerk's publishable key. The first start creates the tables.
5. **Vercel:** import this repository again as `aivoy-beta`, with root directory `apps/cloud`. Add these for the **Production** environment only, so that previews cannot reach the beta's database:

   | Variable | Value |
   |---|---|
   | `DATABASE_URL` | The pooled connection string |
   | `AIVOY_MASTER_KEY` | The same key as on Render |
   | `CLERK_SECRET_KEY`, `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | From the new Clerk application |
   | `NEXT_PUBLIC_APP_URL` | The project's address, such as `https://aivoy-beta.vercel.app` |
   | `AIVOY_RUNTIME_URL` | The Render service's address |

   Then set the production branch to `beta` and deploy that branch. The import itself deploys `main`, which is v1 and does not work on this database.
6. Run the [smoke test](#smoke-test-after-deploy), then invite testers in Clerk.

- **To update it,** merge into `beta`. Start the Render deploy by hand first: it applies the migrations that the console needs. Then promote or redeploy on Vercel if its build finished earlier.
- **It stops for the rest of the month** when Neon's 400 hours or Render's 750 (shared with staging) are used up. The runtime keeps the database awake, and both sleep after about 15 minutes without visitors.
- **Tell testers** that the first message after a quiet time takes 20 to 60 seconds, and not to send personal data through a free Gemini key: Google's reviewers may read it.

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
curl https://RUNTIME-HOST/api/health
curl https://YOUR-HOST/embed/v1/ready
curl -i https://YOUR-HOST/embed/v1/config
```

The first five should return 200. The sixth should return `{"ready":true}`: that proves the console reaches the runtime. `false` means it does not, or that the runtime is still starting; ask again after a minute, then check `AIVOY_RUNTIME_URL`. The last should return `401` (`Missing or malformed Authorization header`): that proves the console reaches the database.

## Master-key rotation

Each provider credential, identity signing key and webhook signing secret is sealed with its own data key, and the master key wraps that data key. Rotation rewraps the data keys and leaves the sealed values untouched.

1. Generate a new key: `openssl rand -base64 32`.
2. Set `AIVOY_MASTER_KEY` to the new key and add the old one to `AIVOY_MASTER_KEYS_PREVIOUS`. Deploy. Every process can now read both.
3. Run `pnpm aivoy secrets rewrap` (Docker: `docker run --rm --env-file .env aivoy cli secrets rewrap`). Use `--dry-run` first to see the counts. The command is safe to run again.
   It covers provider credentials, identity signing keys and webhook signing secrets.
4. `pnpm aivoy doctor` reports `credentials use the current master key` and `webhook secrets use the current master key` when nothing is left. Remove the old key from `AIVOY_MASTER_KEYS_PREVIOUS` and deploy again.

## Partitions and retention

`messages` and `run_steps` are partitioned by month (migration `0007_v2_identity_limits`). Each runtime runs a maintenance pass every 10 minutes; one instance at a time does the work under a Postgres advisory lock. It creates partitions three months ahead, drops whole months past retention, and deletes expired conversations, v1 runs, sessions and idle rate-limit buckets in batches. A failed pass logs `maintenance.failed`; `maintenance.default_partition_rows` means rows landed outside the monthly partitions, which should not happen.

Migration 0007 converts both tables in place: it copies every row into the partitioned table in one transaction. Large installations should run it in a quiet period, after a backup. The migration's header lists the manual rollback steps.

## Knowledge

The console stores an uploaded file and queues a job in one transaction. A worker parses the file, splits it into passages, embeds them with the collection's credential and replaces the document's passages in one step. Jobs live in Postgres, in the `pgboss` schema.

- **Retries:** a job that fails for a passing reason (provider down, rate limit) runs up to five times over several minutes, then the document shows `Failed` with the reason. A file aivoy cannot read, or a refused key, fails at once. The previous version of a document stays in use until a new one is ready.
- **Worker crash:** another worker picks the job up after its heartbeat stops, within about two minutes.
- **Files:** a replaced or deleted file is removed from storage within 10 minutes. Files of an organization that is deleted directly in SQL stay in S3: remove `aivoy/<organization id>/` from the bucket.
- **Crawler:** it only connects to public addresses, checked again on every connection and redirect, follows `robots.txt`, stays on one host and reads at most 500 pages per website. Restrict the worker's outbound network as well if your platform allows it.

### Answering from knowledge

Choose collections (at most five) and when to search on the Assistant page, then publish. A published version pins which collections it searches, not their content: a document that finishes processing is used at once.

- **Cost:** automatic search makes one embedding call per message and embedding model, and adds up to 4,000 input tokens to it. Those tokens count toward the key's limits.
- **Speed:** the visitor waits for the embedding call (2 s at most, no retries) and the database query. `aivoy_knowledge_search_ms` records both, by `stage`.
- **What visitors see:** the title and heading of each cited source, and a link for crawled pages. Uploaded files cannot be downloaded, but their titles are visible, so name them accordingly. Anything in a chosen collection can end up in an answer.
- **Privacy:** the visitor's message, with the start of their previous one, goes to the collection's embedding provider.
- **Size:** collections up to 10,000 passages are compared exactly, larger ones through the vector index. Keyword search in one collection of 49,000 passages took up to 270 ms for very common words; plan for a dedicated search service well before a million.

## Metrics and alerts

The runtime records chat runs, model calls, rate-limit and identity rejections, knowledge searches and citations, cache hits and maintenance passes; the worker records knowledge jobs, documents, embedding calls and queue delay. Export them with `AIVOY_METRICS_PORT` (Prometheus scrapes both) or `OTEL_EXPORTER_OTLP_ENDPOINT` (pushed to your collector). The console pushes its metrics over OTLP only.

`deploy/prometheus/aivoy-alerts.yml` holds the alert rules, and `deploy/prometheus/prometheus.example.yml` a scrape config: the rules expect jobs called `aivoy-runtime` and `aivoy-worker`. Route the alerts to a person or a channel with Alertmanager. Every rule has a unit test (`promtool test rules deploy/prometheus/aivoy-alerts.test.yml`), and CI fails if a rule uses a metric the code no longer records.

Each process reports the counters behind the most sensitive alerts as 0 when it starts, so the first failure after a restart raises an alert. Prometheus has to scrape (or your collector receive) that 0 first: a single failure within the first 15 seconds or so after a start can still go unnoticed.

| Alert | Severity | What to do |
|---|---|---|
| `AivoyRuntimeDown` | critical | The instance does not answer scrapes. Check the process, `/api/health` and its logs. |
| `AivoyRunFailureRateHigh` | critical | Over 5 % of runs fail. Search the logs for `run.failed` and `llm.call_failed`; check the provider's status and your credentials. |
| `AivoyModelCredentialRejected` | critical | A provider refused a key (revoked, expired, out of credit). Replace it under Credentials. |
| `AivoyMaintenanceNotRunning` | critical | No runtime ran partition maintenance for an hour. New months get no partitions and retention stops. See `maintenance.failed`. |
| `AivoyRunsLost` | warning | A runtime stopped mid-run. Look for restarts and OOM kills; keep `AIVOY_RUNTIME_DRAIN_MS` below the orchestrator's grace period. |
| `AivoyFirstTokenSlow` | warning | p95 time to first token is over 8 s. Compare with `aivoy_llm_first_event_ms` to tell the provider from aivoy. |
| `AivoyRunsStuckInFlight` | warning | Runs are executing on an instance and none finished in 15 minutes. Restart it and report the hang. |
| `AivoyModelErrorRateHigh` | warning | Over 20 % of one provider's calls fail. The `outcome` label says how. |
| `AivoyCircuitBreakerOpen` | warning | A provider failed repeatedly; calls go to fallback credentials where configured. |
| `AivoyMaintenanceFailing` | warning | Two failed maintenance passes in 30 minutes. See `maintenance.failed`. |
| `AivoyRateLimitRejectionsHigh` | warning | Over 1 refusal per second for one limit scope. Abuse from one IP or key, or limits too low for real traffic. |
| `AivoyIdentityRejectionsHigh` | warning | Identity tokens are refused. Usually a revoked or rotated identity key still used by your server, or clock skew. |
| `AivoyWebhookBlocked` | warning | A tool pointed at a private address and was refused. `webhook.blocked` in the runtime logs names the tool. If it is yours, see `AIVOY_WEBHOOK_ALLOW_PRIVATE`; if not, check who edited it under Audit. |
| `AivoyClientAddressUnverified` | warning | The runtime refused addresses that were not signed with its master key. Check that the console and the runtime have the same `AIVOY_MASTER_KEY` and correct clocks. If they do, someone is sending forged headers, which has no effect. |
| `AivoyClientAddressUnknown` | warning | `AIVOY_TRUST_PROXY` on the console is higher than the number of proxies in front of it. |
| `AivoyRuntimeNotWaking` | critical | The console asked for minutes and the runtime never answered; visitors see an error. Check the runtime service and `AIVOY_RUNTIME_URL`. See `runtime.not_ready` in the console's logs. The console pushes this metric over OTLP, so it needs a collector. |
| `AivoySignInFailing` | critical | Signing in to the console fails for reasons of ours. Look for `auth.error` and `auth.failed` in the console's logs. Check the database, and that the GitHub and Google client secrets and callback addresses are right. Pushed over OTLP, so it needs a collector. |
| `AivoyCacheInvalidationFailing` | warning | The console could not tell runtimes about a change; they serve the old value until their cache expires (at most 5 minutes). Check the bus. |
| `AivoyWorkerDown` | critical | Uploads and crawls wait. Check the process, `/api/health` and its logs. |
| `AivoyEmbeddingCredentialRejected` | critical | A provider refused the key a collection uses. Fix it, then press Try again on the failed documents. Until then answers use keyword search only. |
| `AivoyKnowledgeSearchFailing` | critical | Assistants answer without their documents. Look for `knowledge.search_failed` and check the database. |
| `AivoyKnowledgeKeywordsOnly` | warning | Over 10 % of searches run without the embedding model. Look for `knowledge.search_degraded`; check the provider's status, key and speed. |
| `AivoyKnowledgeSearchSlow` | warning | p95 of the search queries is over 1 s. Check database load, and that the vector index fits in memory. |
| `AivoyIngestionFailureRateHigh` | warning | Over 20 % of document jobs fail. Look for `job.failed` in the worker logs. |
| `AivoyKnowledgeQueueStalled` | warning | A job has waited over 10 minutes. Add workers or raise `AIVOY_WORKER_CONCURRENCY`. |
| `AivoyKnowledgeUpkeepFailing` | warning | Scheduled crawls or file cleanup fail repeatedly. See `job.failed`. |
| `AivoyKnowledgeUpkeepNotRunning` | warning | Scheduled crawls or file cleanup have not run for an hour. Restart the workers. |

## Load testing

`packages/loadtest/run.sh` runs k6 against a runtime with a mock model server, so it measures aivoy and not a provider. See `packages/loadtest/README.md` and the baseline in `docs/architecture/m3c-baseline.md`. CI runs it for one minute on every pull request.

## Upgrading to signed visitor addresses

Set `AIVOY_TRUST_PROXY` on the console too, and on the runtime count only the runtime's own proxies. If you had added the console's proxies to the runtime's number, lower it once both services are upgraded. Until then the old value keeps working. Both services need the same `AIVOY_MASTER_KEY`, as before. No migration.

## Upgrading to guarded webhooks

Tool webhooks no longer reach private or loopback addresses (`localhost`, `10.x`, `192.168.x`, a Docker service name). If your tools run inside your network, set `AIVOY_WEBHOOK_ALLOW_PRIVATE=true` on the console and the runtime before upgrading. Otherwise those calls fail, `webhook.blocked` appears in the runtime logs and `AivoyWebhookBlocked` fires. Replies over 1 MB are now an error. No migration.

## Upgrading to M5b

Run `aivoy migrate` before you start the new version: it adds one nullable column, `assistants.knowledge`. Published versions keep working unchanged, and assistants search nothing until you choose collections and publish.

To undo: roll environments back to a version without knowledge, deploy the previous release, then `ALTER TABLE assistants DROP COLUMN knowledge`.

## Upgrading to M5a

1. **pgvector 0.8 or later is now required**, also if you do not use knowledge. `aivoy doctor` checks it. Neon, RDS, Cloud SQL and Supabase offer it; self-hosted Postgres needs the extension package installed (the `pgvector/pgvector:pg16` image has it).
2. Run `aivoy migrate` with a role that may create extensions and schemas. It enables `vector`, adds five empty tables and creates the `pgboss` schema. No existing table changes. If your role may not create extensions, have an administrator run `CREATE EXTENSION vector` first.
3. Start at least one `worker`.

To undo: drop the `kb_*` tables and the `pgboss` schema (the migration's header has the statements). Knowledge content is lost; nothing else depends on it.

## Upgrading to M3c

- Nothing changes for existing embeds: the widget still speaks protocol v1 unless the page opts in with `data-protocol="v2"` (see the README).
- The console forwards `/embed/v2/*` to the runtime's `/v2/*`, and its CORS preflight now allows `GET` and `Last-Event-ID`.

## Upgrading to M3b

- A key with no allowed origins is now server-to-server only: the runtime refuses requests that carry an `Origin` header. Before, it accepted any origin. `aivoy doctor` lists such keys; add your site origins under Keys if a page embeds them.
- Sessions started before the upgrade end; the widget starts a new one.

## Upgrading from v1

Migration `0005_v2_organizations` converts v1 data in place when `aivoy migrate` runs:

- Tenants become organizations. Personal tenants get their Clerk user as owner. Members of Clerk team organizations are added on their next sign-in: `org:admin` becomes admin, any other role becomes editor, and the first admin becomes owner.
- Each organization gets Development and Production environments. The current assistant, model and enabled tools become version 1, live in both, so chat keeps answering exactly as before.
- Existing tokens serve Production.

v1 credentials stay readable with the same master key. Run `pnpm aivoy secrets rewrap` afterwards to convert them to envelopes. `aivoy doctor` warns until you do.

**Webhook signing secrets** are encrypted from migration 0010 on. The runtime encrypts existing ones within seconds of its first start. Their values do not change, so your customers' servers need nothing. Update every runtime and the console to this release before relying on webhooks: an older one reads the encrypted value as if it were the secret and signs with it. To go back to an older v2 release, stop the runtime, run `pnpm aivoy secrets unseal-webhooks`, then start the older release.

### Releasing v2 so that you can go back

Migration 0005 renames v1's tables, so v1 cannot run on an upgraded database: every request fails with `relation "integration_tokens" does not exist`. Upgrade a copy and leave the original alone.

1. In Neon, create a branch from production. This copy becomes the v2 database.
2. Start the runtime on the copy, with its direct connection string. It applies the migrations.
3. In Vercel, set the Production values of `DATABASE_URL`, `AIVOY_MASTER_KEY` and `AIVOY_RUNTIME_URL` for v2. The running v1 deployment keeps the values it was built with.
4. Merge the whole stack into `main` in **one** merge. Change the base of the last PR to `main` and merge only that one. Vercel's Hobby plan can only go back to the deployment before the current one, so a second production deployment removes the way back to v1.
5. Run the [smoke test](#smoke-test-after-deploy).

**To go back,** use Instant Rollback in Vercel. It restores the v1 deployment with its old settings, which still point to the original database. Anything written after step 1 stays in the copy. Vercel then stops putting new deployments live until you promote one.

Anything v1 writes between steps 1 and 4 is missing from the copy, so keep that time short and change nothing in the console during it.

We rehearsed this on local databases with both versions: v1 worked before, failed on the upgraded copy, the v2 runtime answered v1 widgets on the copy, and v1 worked again on the original. The Neon and Vercel steps themselves have not been rehearsed.

## Cost notes

- Neon: the free tier (0.5 GB) holds until `usage_events` passes roughly 5M rows. Prune old events or upgrade.
- Clerk: free up to 10k MAU.

## Publishing the npm package

Publishing a GitHub release runs `.github/workflows/npm-publish.yml`, which typechecks, tests, builds and publishes `packages/aivoy` with npm provenance. Bump the version in `packages/aivoy/package.json` and update its CHANGELOG first. Requires the `npm_token` repository secret.
