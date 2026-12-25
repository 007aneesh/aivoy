import { loadConfig, redactUrl } from '@aivoy/config';
import { createDatabase, migrationStatus, schema } from '@aivoy/db';
import { createKeyProvider, identityKeyAad, rewrapAll } from '@aivoy/secrets';
import { and, eq } from 'drizzle-orm';
import type { Output } from '../ui';

/**
 * `aivoy secrets rewrap`: rewraps the data key of every provider credential
 * and identity signing key with the current AIVOY_MASTER_KEY, and converts
 * legacy v1 credentials to envelopes.
 * Old keys must still be listed in AIVOY_MASTER_KEYS_PREVIOUS. Safe to run
 * again; a second run changes nothing.
 */
export async function secrets({ out, sub, dryRun = false }: { out: Output; sub: string | undefined; dryRun?: boolean }): Promise<number> {
  if (sub !== 'rewrap') {
    out.status('fail', sub ? `unknown secrets command "${sub}"` : 'missing secrets command', 'usage: aivoy secrets rewrap [--dry-run]');
    return 64;
  }
  const config = loadConfig({ scope: 'secrets' });
  const keys = createKeyProvider(config.secrets);
  out.status('info', 'database', redactUrl(config.database.url));
  out.status('info', 'master key', `${keys.currentKeyId()}${config.secrets.previousMasterKeys.length ? `, ${config.secrets.previousMasterKeys.length} previous` : ''}`);

  const status = await migrationStatus(config.database);
  if (status.pending.length) {
    out.status('fail', `${status.pending.length} migration(s) pending`, 'run `pnpm aivoy migrate` first');
    return 1;
  }

  const database = createDatabase(config.database, { serverless: true, applicationName: 'aivoy-cli' });
  try {
    const { db } = database;
    const rows = await db.select().from(schema.providerCredentials);
    const report = await rewrapAll(
      keys,
      rows.map((r) => ({
        id: r.id,
        organizationId: r.organizationId,
        sealed: { ciphertext: r.encryptedKey, wrappedKey: r.wrappedKey, keyProvider: r.keyProvider, keyId: r.keyId },
      })),
      async (row, next) => {
        // Written only if nobody changed the row since it was read.
        const updated = await db
          .update(schema.providerCredentials)
          .set({ encryptedKey: next.ciphertext, wrappedKey: next.wrappedKey, keyProvider: next.keyProvider, keyId: next.keyId })
          .where(and(eq(schema.providerCredentials.id, row.id), eq(schema.providerCredentials.encryptedKey, row.sealed.ciphertext)))
          .returning({ id: schema.providerCredentials.id });
        return updated.length > 0;
      },
      { dryRun },
    );

    const verb = dryRun ? 'would convert' : 'converted';
    out.status('ok', `${report.scanned} credential(s) scanned`);
    out.status(report.legacyConverted ? 'ok' : 'info', `${verb} ${report.legacyConverted} legacy credential(s) to envelopes`);
    out.status(report.rewrapped ? 'ok' : 'info', `${dryRun ? 'would rewrap' : 'rewrapped'} ${report.rewrapped} data key(s) with ${keys.currentKeyId()}`);
    if (report.skipped) out.status('warn', `${report.skipped} credential(s) changed during the run and were left alone`, 'run the command again');
    for (const f of report.failed) out.status('fail', `credential ${f.id} (organization ${f.organizationId})`, f.error);

    // Identity signing keys (M3b) are always envelopes, bound to their organization and kid.
    const identityRows = await db.select().from(schema.identitySigningKeys);
    const identity = await rewrapAll(
      keys,
      identityRows.map((r) => ({
        id: r.id,
        organizationId: r.organizationId,
        aad: identityKeyAad(r.organizationId, r.kid),
        sealed: { ciphertext: r.encryptedSecret, wrappedKey: r.wrappedKey, keyProvider: r.keyProvider, keyId: r.keyId },
      })),
      async (row, next) => {
        const updated = await db
          .update(schema.identitySigningKeys)
          .set({ wrappedKey: next.wrappedKey!, keyProvider: next.keyProvider!, keyId: next.keyId! })
          .where(and(eq(schema.identitySigningKeys.id, row.id), eq(schema.identitySigningKeys.wrappedKey, row.sealed.wrappedKey!)))
          .returning({ id: schema.identitySigningKeys.id });
        return updated.length > 0;
      },
      { dryRun },
    );
    if (identity.scanned) {
      out.status(identity.rewrapped ? 'ok' : 'info', `${dryRun ? 'would rewrap' : 'rewrapped'} ${identity.rewrapped} of ${identity.scanned} identity key(s)`);
      if (identity.skipped) out.status('warn', `${identity.skipped} identity key(s) changed during the run and were left alone`, 'run the command again');
      for (const f of identity.failed) out.status('fail', `identity key ${f.id} (organization ${f.organizationId})`, f.error);
    }
    report.failed.push(...identity.failed);
    report.rewrapped += identity.rewrapped;

    if (report.failed.length) {
      out.line('\n  Add the master key these secrets were sealed with to AIVOY_MASTER_KEYS_PREVIOUS and run again.');
      return 1;
    }
    if (!dryRun && (report.legacyConverted || report.rewrapped)) {
      out.line('\n  Every stored secret now uses the current master key. Previous keys can be removed once every process runs with this configuration.');
    }
    return 0;
  } finally {
    await database.close();
  }
}
