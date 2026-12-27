import { hkdfSync, randomUUID } from 'node:crypto';
import { RuntimeError } from '@aivoy/runtime-core';
import { decodeJwt, errors, jwtVerify, SignJWT } from 'jose';

/** What a session token proves: which key, environment and anonymous session the bearer is. */
export interface SessionClaims {
  sessionId: string;
  organizationId: string;
  environmentId: string;
  keyId: string;
  /** The page origin the session was created from. Later requests must come from it. Null for server-to-server. */
  origin: string | null;
  /** The identified end user (`end_users.id`), or null for an anonymous session. */
  endUserId: string | null;
}

const ISSUER = 'aivoy';
const AUDIENCE = 'aivoy-runtime';
export const SESSION_TTL_SECONDS = 15 * 60;

/**
 * Short-lived session tokens for the v2 API (m3-plan.md, "Session auth in
 * M3a"). HS256 with a key derived from the master key by HKDF, so a
 * deployment needs no new secret, and the derived key is useless for
 * anything else. Each token names a `sessions` row (M3b), which is what
 * refresh, revocation and the per-session message limit check.
 */
export class SessionSigner {
  private readonly key: Uint8Array;

  constructor(
    masterKeyBase64: string,
    private readonly now: () => number = Date.now,
  ) {
    const master = Buffer.from(masterKeyBase64, 'base64');
    this.key = new Uint8Array(hkdfSync('sha256', master, Buffer.from('aivoy'), Buffer.from('aivoy-session-token-v1'), 32));
  }

  async issue(claims: Omit<SessionClaims, 'sessionId'> & { sessionId?: string }): Promise<{ token: string; claims: SessionClaims; expiresAt: Date }> {
    const sessionId = claims.sessionId ?? `ses_${randomUUID()}`;
    const iat = Math.floor(this.now() / 1000);
    const exp = iat + SESSION_TTL_SECONDS;
    const token = await new SignJWT({ org: claims.organizationId, env: claims.environmentId, key: claims.keyId, origin: claims.origin, ...(claims.endUserId ? { uid: claims.endUserId } : {}) })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setSubject(sessionId)
      .setIssuedAt(iat)
      .setExpirationTime(exp)
      .sign(this.key);
    return { token, claims: { ...claims, sessionId }, expiresAt: new Date(exp * 1000) };
  }

  /**
   * Verifies signature, issuer, audience and expiry. Throws `invalid_session`
   * (401) otherwise. `allowExpired` is for refresh: the signature and claims
   * are still checked, as of the token's own issue time; the caller then
   * checks the session row's absolute expiry.
   */
  async verify(token: string, opts: { allowExpired?: boolean } = {}): Promise<SessionClaims> {
    try {
      let currentDate = new Date(this.now());
      if (opts.allowExpired) {
        const iat = decodeJwt(token).iat;
        if (typeof iat !== 'number') throw new Error('missing iat');
        currentDate = new Date(Math.min(this.now(), iat * 1000 + 1000));
      }
      const { payload } = await jwtVerify(token, this.key, { issuer: ISSUER, audience: AUDIENCE, algorithms: ['HS256'], currentDate });
      const { sub, org, env, key, origin, uid } = payload as Record<string, unknown>;
      if (typeof sub !== 'string' || typeof org !== 'string' || typeof env !== 'string' || typeof key !== 'string') throw new Error('missing claims');
      return {
        sessionId: sub,
        organizationId: org,
        environmentId: env,
        keyId: key,
        origin: typeof origin === 'string' ? origin : null,
        endUserId: typeof uid === 'string' ? uid : null,
      };
    } catch (error) {
      const expired = error instanceof errors.JWTExpired;
      throw new RuntimeError('invalid_session', expired ? 'Session expired. Start a new session.' : 'Invalid session token', 401);
    }
  }
}
