# Contributing to aivoy

Thanks for helping. This guide covers setup, the checks your change must pass and how to open a pull request.

## Setup

Needs Node 22.12+, pnpm 9 and Docker (or your own Postgres 16 with pgvector).

```bash
pnpm install
pnpm aivoy init     # writes .env with a new master key
pnpm aivoy dev      # Postgres, migrations, console on :3030, chat runtime on :3040, worker, widget in watch mode
```

`pnpm aivoy doctor` explains what is missing when something does not start.

## Repository layout

| Path | What |
|---|---|
| `apps/cloud` | Next.js console, landing page and docs. Serves the widget. |
| `apps/runtime` | The chat service: v2 API and v1 compatibility |
| `apps/worker` | Background jobs: documents and website crawls |
| `apps/cli` | The `aivoy` CLI |
| `packages/aivoy` | The widget, published to npm |
| `packages/runtime-core`, `packages/llm`, `packages/knowledge` | Answering, model providers, search in documents |
| `packages/db` | Drizzle schema, migrations and the database factory |

The [README](README.md#repository) lists every package.

The docs that customers read are in `apps/cloud/app/docs`. Update them in the same pull request as the behavior they describe.

Read [docs/architecture/v2.md](docs/architecture/v2.md) before larger changes. Significant decisions get an ADR in [docs/architecture/adr](docs/architecture/adr/README.md).

## Checks

```bash
pnpm typecheck
pnpm test                                   # unit tests
TEST_DATABASE_URL=postgres://aivoy:aivoy@localhost:5433/aivoy pnpm test   # plus database tests
pnpm build
```

CI runs all of these, applies migrations with the CLI, checks that `packages/db/src/schema.ts` matches the committed migrations, and builds and smoke-tests the Docker image.

- Every change to production code comes with a test that fails without it.
- Schema changes: edit `packages/db/src/schema.ts`, run `pnpm db:generate`, commit the SQL and `migrations/meta/`. Explain the migration and its rollback in the PR.
- No module may connect, read env or start timers at import time. Add services to `packages/container`.

## Pull requests

- Branch from `main`: `feat/<short-name>` or `fix/<short-name>`.
- Keep a PR to one change. Describe what changed, why, and how you tested it.
- Sign off your commits (`git commit -s`) to certify the [Developer Certificate of Origin](https://developercertificate.org/).

## License

By contributing you agree that your contributions are licensed under the [Apache License 2.0](LICENSE).
