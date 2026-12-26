import { randomBytes } from 'node:crypto';
import { encryptSecret, needsRewrap, rewrapSecret, type SealedSecret } from './envelope';
import type { KeyProvider } from './provider';

/**
 * Associated data for provider credentials: binds each ciphertext to its
 * organization, so a value copied to another organization's row does not
 * decrypt. One definition, shared by the console and the CLI.
 */
export function credentialAad(organizationId: string): string {
  return `org:${organizationId}`;
}

/**
 * Associated data for identity signing keys: binds each secret to its
 * organization and `kid`, so a value copied to another row does not decrypt.
 */
export function identityKeyAad(organizationId: string, kid: string): string {
  return `identity:${organizationId}:${kid}`;
}

/**
 * A new identity signing key (M3b): the `kid` customers put in the JWT
 * header, the secret shown once in the console, and the secret sealed for
 * storage. 32 random bytes; the customer's JWT library signs with the
 * secret's UTF-8 bytes, which carry the same 256 bits.
 */
export async function generateIdentityKey(provider: KeyProvider, organizationId: string): Promise<{ kid: string; secret: string; sealed: SealedSecret }> {
  const kid = `ik_${randomBytes(9).toString('base64url')}`;
  const secret = `isk_${randomBytes(32).toString('base64url')}`;
  return { kid, secret, sealed: await encryptSecret(provider, secret, identityKeyAad(organizationId, kid)) };
}

export interface StoredSecret {
  id: string;
  organizationId: string;
  sealed: SealedSecret;
  /** Associated data the secret is bound to. Default: the provider credential AAD for `organizationId`. */
  aad?: string;
  /** `sealed.ciphertext` is the readable secret itself: encrypt it. */
  plaintext?: boolean;
}

export interface RewrapReport {
  scanned: number;
  rewrapped: number;
  legacyConverted: number;
  /** Readable secrets that are now encrypted. */
  encrypted: number;
  /** Rows changed by someone else between read and write; left as they are. */
  skipped: number;
  failed: { id: string; organizationId: string; error: string }[];
}

/**
 * Brings every stored secret up to the provider's current key. Legacy rows
 * become envelopes. `save` writes one row and returns false when the row
 * changed since it was read. Idempotent: a second run changes nothing.
 */
export async function rewrapAll(
  keys: KeyProvider,
  rows: StoredSecret[],
  save: (row: StoredSecret, next: SealedSecret) => Promise<boolean>,
  opts: { dryRun?: boolean } = {},
): Promise<RewrapReport> {
  const report: RewrapReport = { scanned: rows.length, rewrapped: 0, legacyConverted: 0, encrypted: 0, skipped: 0, failed: [] };
  for (const row of rows) {
    if (!needsRewrap(keys, row.sealed)) continue;
    try {
      const aad = row.aad ?? credentialAad(row.organizationId);
      const next = row.plaintext ? await encryptSecret(keys, row.sealed.ciphertext, aad) : await rewrapSecret(keys, row.sealed, aad);
      if (!next) continue;
      if (!opts.dryRun && !(await save(row, next))) {
        report.skipped++;
        continue;
      }
      if (row.plaintext) report.encrypted++;
      else if (row.sealed.wrappedKey === null) report.legacyConverted++;
      else report.rewrapped++;
    } catch (e) {
      report.failed.push({ id: row.id, organizationId: row.organizationId, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return report;
}

/** How many secrets are legacy, and how many are wrapped with a key other than the current one. */
export function rewrapStatus(keys: KeyProvider, sealed: Pick<SealedSecret, 'wrappedKey' | 'keyProvider' | 'keyId'>[]): { legacy: number; oldKey: number } {
  let legacy = 0;
  let oldKey = 0;
  for (const s of sealed) {
    if (s.wrappedKey === null) legacy++;
    else if (s.keyProvider !== keys.name || s.keyId !== keys.currentKeyId()) oldKey++;
  }
  return { legacy, oldKey };
}
