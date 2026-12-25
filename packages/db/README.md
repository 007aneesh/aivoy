# @aivoy/db

Drizzle schema, migrations and the database factory shared by every aivoy process.

```ts
import { createDatabase, schema } from '@aivoy/db';
const database = createDatabase(config.database); // nothing connects until the first query
```

## Migrations

```bash
pnpm aivoy migrate                       # apply pending migrations
pnpm --filter @aivoy/db generate         # write a migration after editing src/schema.ts
pnpm --filter @aivoy/db check            # validate the migration folder
```

`migrations/meta/` is committed. Drizzle needs `_journal.json` to apply migrations and the latest `*_snapshot.json` to generate the next one correctly.

### Journal timestamps for 0000 to 0004

The journal for the first five migrations was rebuilt in v2 M1, because `meta/` used to be gitignored. Their `when` values are set in November 2023, before the migrations were written. The Drizzle migrator applies only entries newer than the last applied migration, so databases migrated with the original journal do not re-run them. Every later migration must be dated after May 10, 2026 (1778390892392, the last v1 migration in the original journal), or v1 databases skip it. `drizzle-kit generate` does this; a test checks it.

0005 to 0007 first carried 2023 dates too and were corrected before release. A development database that stopped at 0005, 0006 or 0007 would run them again and fail; the attempt rolls back. Create a new database for it.

`migrations/meta/0004_snapshot.json` was generated from `src/schema.ts`. A fresh database migrated with 0000 to 0004 matches it exactly (verified with `drizzle-kit push`, which reported no changes).
