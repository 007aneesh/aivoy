import { SignJWT } from 'jose';

/** The signed-in visitor, as your system knows them. */
export interface IdentityUser {
  /** Your stable user id. Conversations follow this id across browsers and devices. */
  id: string;
  email?: string;
  name?: string;
  /** Extra facts your tools need, such as a plan or a region. Sent to your tool webhooks, never to the model. At most 4 KB as JSON. */
  attributes?: Record<string, unknown>;
}

export interface SignIdentityTokenOptions {
  /** The identity key secret from the console (Keys, Identity keys). Keep it on your server. */
  secret: string;
  /** The identity key id shown next to it, such as `ik_...`. */
  kid: string;
  user: IdentityUser;
  /** Lifetime: seconds, or a string such as `'15m'` or `'1h'`. Default 1 hour. aivoy refuses tokens that live longer than 24 hours. */
  expiresIn?: number | string;
}

const MAX_TTL_SECONDS = 24 * 60 * 60;

/** Seconds for `'90s'`, `'15m'`, `'1h'`, `'1d'` or a number of seconds. */
function seconds(expiresIn: number | string): number {
  if (typeof expiresIn === 'number') return expiresIn;
  const m = /^(\d+)\s*(s|m|h|d)$/.exec(expiresIn.trim());
  if (!m) throw new Error(`expiresIn must be a number of seconds or a string like '15m' or '1h', got '${expiresIn}'`);
  return Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[m[2] as 's' | 'm' | 'h' | 'd'];
}

/**
 * Signs an identity token for a signed-in visitor. Pass the token to the
 * widget, which exchanges it for an identified chat session. HS256, with
 * your identity key's id in the `kid` header.
 *
 * ```ts
 * const user = await signIdentityToken({ secret: process.env.AIVOY_IDENTITY_SECRET!, kid: 'ik_...', user: { id: me.id, email: me.email } });
 * ```
 */
export async function signIdentityToken(opts: SignIdentityTokenOptions): Promise<string> {
  const { user } = opts;
  if (!opts.secret) throw new Error('secret is required');
  if (!opts.kid) throw new Error('kid is required');
  if (!user?.id || user.id.length > 255) throw new Error('user.id is required and must be at most 255 characters');
  const ttl = seconds(opts.expiresIn ?? 3600);
  if (!(ttl > 0) || ttl > MAX_TTL_SECONDS) throw new Error('expiresIn must be more than 0 and at most 24 hours');
  if (user.attributes !== undefined && new TextEncoder().encode(JSON.stringify(user.attributes)).length > 4096) {
    throw new Error('user.attributes must be at most 4 KB as JSON');
  }
  const now = Math.floor(Date.now() / 1000);
  const claims: Record<string, unknown> = {};
  if (user.email !== undefined) claims.email = user.email;
  if (user.name !== undefined) claims.name = user.name;
  if (user.attributes !== undefined) claims.attributes = user.attributes;
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT', kid: opts.kid })
    .setSubject(user.id)
    .setIssuedAt(now)
    .setExpirationTime(now + ttl)
    .sign(new TextEncoder().encode(opts.secret));
}
