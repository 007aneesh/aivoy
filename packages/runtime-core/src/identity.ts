import { schema, type Db } from '@aivoy/db';
import { decryptSecret, identityKeyAad, type KeyProvider } from '@aivoy/secrets';
import { lazyMeter } from '@aivoy/observability/metrics';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { decodeProtectedHeader, jwtVerify } from 'jose';
import { TtlCache } from './cache';
import { RuntimeError } from './context';

const rejected = lazyMeter('aivoy.runtime').createCounter('aivoy.identity.rejected', { description: 'Identity JWTs refused, by reason' });

/** Who the customer's backend says the end user is. */
export interface IdentityClaims {
  externalId: string;
  email: string | null;
  name: string | null;
  attributes: Record<string, unknown>;
}

/** Longest an identity JWT may live. Customers mint one per page load or session. */
export const IDENTITY_MAX_TTL_SECONDS = 24 * 60 * 60;
const MAX_ATTRIBUTES_BYTES = 4096;
const CLOCK_TOLERANCE_SECONDS = 30;

interface SigningKey {
  id: string;
  organizationId: string;
  environmentId: string;
  secret: Uint8Array;
}

/**
 * Verifies identity JWTs signed by a customer's backend (M3b): HS256 with a
 * per-environment secret selected by the `kid` header. The error never says
 * which check failed; the reason goes to metrics and the log.
 */
export class IdentityVerifier {
  private keys: TtlCache<string, SigningKey | null>;

  constructor(
    private readonly db: Db,
    private readonly provider: KeyProvider,
    private readonly now: () => number = Date.now,
    private readonly onReject: (reason: string) => void = () => {},
  ) {
    this.keys = new TtlCache('identity_key', { max: 2_000, ttlMs: 5 * 60_000 }, now);
  }

  async verify(token: string, environmentId: string): Promise<IdentityClaims> {
    let reason = 'malformed';
    try {
      const header = decodeProtectedHeader(token);
      if (header.alg !== 'HS256') throw (reason = 'algorithm');
      if (typeof header.kid !== 'string' || !header.kid) throw (reason = 'kid_missing');
      reason = 'kid_unknown';
      const key = await this.keys.getOrLoad(header.kid, () => this.load(header.kid as string));
      if (!key || key.environmentId !== environmentId) throw reason;

      reason = 'signature_or_claims';
      const { payload } = await jwtVerify(token, key.secret, {
        algorithms: ['HS256'],
        requiredClaims: ['sub', 'exp'],
        currentDate: new Date(this.now()),
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
      });
      if (payload.exp! - this.now() / 1000 > IDENTITY_MAX_TTL_SECONDS + CLOCK_TOLERANCE_SECONDS) throw (reason = 'lifetime');
      reason = 'claims';
      const sub = payload.sub!;
      if (typeof sub !== 'string' || sub.length < 1 || sub.length > 255) throw reason;
      const email = optionalString(payload.email, 320);
      const name = optionalString(payload.name, 200);
      const attributes = payload.attributes ?? {};
      if (typeof attributes !== 'object' || attributes === null || Array.isArray(attributes)) throw reason;
      if (Buffer.byteLength(JSON.stringify(attributes)) > MAX_ATTRIBUTES_BYTES) throw (reason = 'attributes_size');
      return { externalId: sub, email, name, attributes: attributes as Record<string, unknown> };
    } catch {
      rejected.add(1, { reason });
      this.onReject(reason);
      throw new RuntimeError('identity_invalid', 'The identity token is invalid or expired. Sign a new one on your server.', 401);
    }
  }

  private async load(kid: string): Promise<SigningKey | null> {
    const [row] = await this.db
      .select()
      .from(schema.identitySigningKeys)
      .where(and(eq(schema.identitySigningKeys.kid, kid), isNull(schema.identitySigningKeys.revokedAt)))
      .limit(1);
    if (!row) return null;
    const secret = await decryptSecret(
      this.provider,
      { ciphertext: row.encryptedSecret, wrappedKey: row.wrappedKey, keyProvider: row.keyProvider, keyId: row.keyId },
      identityKeyAad(row.organizationId, row.kid),
    );
    // Once per cache load, so at most every few minutes per key.
    void this.db
      .update(schema.identitySigningKeys)
      .set({ lastUsedAt: sql`now()` })
      .where(eq(schema.identitySigningKeys.id, row.id))
      .catch(() => {});
    // Customers pass the secret string to their JWT library as-is, which uses its UTF-8 bytes as the HMAC key.
    return { id: row.id, organizationId: row.organizationId, environmentId: row.environmentId, secret: new TextEncoder().encode(secret) };
  }

  /** The environment's signing keys changed (`ikey:<environment id>`). */
  invalidate(environmentId: string) {
    this.keys.deleteWhere((k) => k === null || k.environmentId === environmentId);
  }
}

function optionalString(v: unknown, max: number): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || v.length > max) throw new Error('bad claim');
  return v;
}
