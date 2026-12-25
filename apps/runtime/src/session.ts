import { hkdfSync, randomUUID } from 'node:crypto';
import { RuntimeError } from '@aivoy/runtime-core';
import { errors, jwtVerify, SignJWT } from 'jose';

/** What a session token proves: which key, environment and anonymous session the bearer is. */
export interface SessionClaims {
  sessionId: string;
  organizationId: string;
  environmentId: string;
  keyId: string;
  /** The page origin the session was created from. Later requests must come from it. Null for server-to-server. */
  origin: string | null;
}

const ISSUER = 'aivoy';
const AUDIENCE = 'aivoy-runtime';
export const SESSION_TTL_SECONDS = 15 * 60;

/**
 * Short-lived session tokens for the v2 API (m3-plan.md, "Session auth in
 * M3a"). HS256 with a key derived from the master key by HKDF, so a
 * deployment needs no new secret, and the derived key is useless for
 * anything else. M3b adds per-environment signing keys and rotation.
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
    const token = await new SignJWT({ org: claims.organizationId, env: claims.environmentId, key: claims.keyId, origin: claims.origin })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setSubject(sessionId)
      .setIssuedAt(iat)
      .setExpirationTime(exp)
      .sign(this.key);
    return { token, claims: { ...claims, sessionId }, expiresAt: new Date(exp * 1000) };
  }

  /** Verifies signature, issuer, audience and expiry. Throws `invalid_session` (401) otherwise. */
  async verify(token: string): Promise<SessionClaims> {
    try {
      const { payload } = await jwtVerify(token, this.key, {
        issuer: ISSUER,
        audience: AUDIENCE,
        algorithms: ['HS256'],
        currentDate: new Date(this.now()),
      });
      const { sub, org, env, key, origin } = payload as Record<string, unknown>;
      if (typeof sub !== 'string' || typeof org !== 'string' || typeof env !== 'string' || typeof key !== 'string') throw new Error('missing claims');
      return { sessionId: sub, organizationId: org, environmentId: env, keyId: key, origin: typeof origin === 'string' ? origin : null };
    } catch (error) {
      const expired = error instanceof errors.JWTExpired;
      throw new RuntimeError('invalid_session', expired ? 'Session expired. Start a new session.' : 'Invalid session token', 401);
    }
  }
}
