import { loadConfig, redactUrl } from '@aivoy/config';
import { migrationStatus, runMigrations } from '@aivoy/db';
import type { Output } from '../ui';

export async function migrate({ out, statusOnly = false }: { out: Output; statusOnly?: boolean }): Promise<number> {
  const { database } = loadConfig({ scope: 'database' });
  out.status('info', 'database', redactUrl(database.url));

  const before = await migrationStatus(database);
  if (statusOnly) {
    out.status(before.pending.length ? 'warn' : 'ok', `${before.applied} applied, ${before.pending.length} pending`);
    for (const tag of before.pending) out.line(`    ${tag}`);
    return 0;
  }
  if (before.pending.length === 0) {
    out.status('ok', 'up to date', `${before.applied} migrations applied`);
    return 0;
  }
  await runMigrations(database);
  const after = await migrationStatus(database);
  if (after.pending.length > 0) {
    out.status('fail', 'migrations still pending after run', after.pending.join(', '));
    return 1;
  }
  out.status('ok', `applied ${before.pending.length} migration(s)`);
  for (const tag of before.pending) out.line(`    ${tag}`);
  return 0;
}
