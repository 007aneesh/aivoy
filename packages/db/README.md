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

The journal for the first five migrations was rebuilt in v2 M1, because `meta/` used to be gitignored. Their `when` values are set in November 2023, before the migrations were written. The Drizzle migrator applies only entries newer than the last applied migration, so databases migrated with the original journal do not re-run them. New migrations get real timestamps from `drizzle-kit generate`.

`migrations/meta/0004_snapshot.json` was generated from `src/schema.ts`. A fresh database migrated with 0000 to 0004 matches it exactly (verified with `drizzle-kit push`, which reported no changes).
