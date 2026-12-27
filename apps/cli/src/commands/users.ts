import { generatePassword, hashPassword } from '@aivoy/auth/password';
import { loadConfig, redactUrl } from '@aivoy/config';
import { createDatabase, migrationStatus, schema } from '@aivoy/db';
import { and, eq } from 'drizzle-orm';
import type { Output } from '../ui';

const { authAccounts, authSessions, authUsers } = schema;

/**
 * `aivoy users reset-password <email>`: sets a new random password, prints it
 * once and signs the person out everywhere. aivoy sends no email, so this is
 * the way back in for someone who forgot theirs.
 */
export async function users({ out, sub, email }: { out: Output; sub: string | undefined; email: string | undefined }): Promise<number> {
  if (sub !== 'reset-password' || !email) {
    out.status('fail', sub && sub !== 'reset-password' ? `unknown users command "${sub}"` : 'missing arguments', 'usage: aivoy users reset-password <email>');
    return 64;
  }
  const config = loadConfig({ scope: 'database' });
  out.status('info', 'database', redactUrl(config.database.url));
  const status = await migrationStatus(config.database);
  if (status.pending.length) {
    out.status('fail', `${status.pending.length} migration(s) pending`, 'run `pnpm aivoy migrate` first');
    return 1;
  }

  const database = createDatabase(config.database, { serverless: true, applicationName: 'aivoy-cli' });
  try {
    const password = generatePassword();
    const hash = await hashPassword(password);
    const reset = await database.db.transaction(async (tx) => {
      const [user] = await tx.select({ id: authUsers.id }).from(authUsers).where(eq(authUsers.email, email.trim().toLowerCase()));
      if (!user) return 'unknown' as const;
      const updated = await tx
        .update(authAccounts)
        .set({ password: hash, updatedAt: new Date() })
        .where(and(eq(authAccounts.userId, user.id), eq(authAccounts.providerId, 'credential')))
        .returning({ id: authAccounts.id });
      if (!updated.length) return 'no-password' as const;
      await tx.delete(authSessions).where(eq(authSessions.userId, user.id));
      return 'done' as const;
    });
    if (reset === 'unknown') {
      out.status('fail', `no account with the address ${email}`);
      return 1;
    }
    if (reset === 'no-password') {
      out.status('fail', `${email} signs in with GitHub or Google and has no password`);
      return 1;
    }
    out.status('ok', `new password for ${email}, shown once`, password);
    out.line('  They are signed out everywhere. Ask them to change it under their account in the console.');
    return 0;
  } finally {
    await database.close();
  }
}
