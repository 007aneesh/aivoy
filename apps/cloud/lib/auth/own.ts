import 'server-only';
import { createHash } from 'node:crypto';
import { AUTH_BASE_PATH, createAuth, isServedAuthPath, type Auth } from '@aivoy/auth';
import type { OwnAuthConfig } from '@aivoy/config';
import { clientIp } from '@aivoy/net/client-address';
import { createRateLimiter, type RateLimiter } from '@aivoy/runtime-core';
import { getContainer } from '@/lib/container';
import { previewInvite } from '@/lib/services';
import { countSignIn, type SignInOutcome } from './metrics';

/** Attempts per minute from one address (an IPv6 network counts as one), and for one account from anywhere. */
export const IP_PER_MINUTE = 20;
export const EMAIL_PER_MINUTE = 5;
const MAX_BODY_BYTES = 10_000;

const holder = globalThis as unknown as { __aivoyAuth?: { auth: Auth; limiter: RateLimiter } };

/** Vercel gives every preview its own addresses; NEXT_PUBLIC_APP_URL is production's. */
function origin(publicUrl: string): string | { hosts: string[] } {
  if (process.env.VERCEL_ENV !== 'preview') return publicUrl;
  return { hosts: [process.env.VERCEL_URL, process.env.VERCEL_BRANCH_URL].filter((h): h is string => !!h) };
}

export function ownAuthConfig(): OwnAuthConfig {
  const { auth } = getContainer().config;
  if (auth.provider !== 'aivoy') throw new Error("aivoy's own sign-in is not active (AIVOY_AUTH_PROVIDER).");
  return auth;
}

function services() {
  if (!holder.__aivoyAuth) {
    const { config, database, db, logger } = getContainer();
    holder.__aivoyAuth = {
      limiter: createRateLimiter(config.redis?.url, database),
      auth: createAuth({
        auth: ownAuthConfig(),
        database: config.database,
        masterKey: config.secrets.masterKey,
        origin: origin(config.app.publicUrl),
        isOpenInvite: async (token) => (await previewInvite(db, token)) !== null,
        onError: (message, details) => logger.error('auth.error', { message, error: details.find((d) => d instanceof Error) }),
        poolMax: process.env.VERCEL ? 1 : 5,
      }),
    };
  }
  return holder.__aivoyAuth;
}

export const getOwnAuth = (): Auth => services().auth;

/** One visitor can use a whole IPv6 /64, so those count together. */
export function addressGroup(ip: string | null): string {
  if (!ip?.includes(':') || ip.includes('.')) return ip ?? 'unknown';
  const [head = '', tail] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${groups.slice(0, 4).map((g) => parseInt(g || '0', 16).toString(16)).join(':')}::/64`;
}

/** Refusals are the visitor's to sort out. Any other code on a failed GitHub or Google sign-in is a fault. */
const REFUSED = new Set(['access_denied', 'account_not_linked', 'email_not_found', 'email_not_verified', 'signup_disabled', 'state_mismatch', 'state_not_found', 'please_restart_the_process', 'invalid_callback_request', 'no_code']);

export function outcomeOf(res: Response): SignInOutcome {
  if (res.status >= 500) return 'error';
  if (res.status >= 400) return 'refused';
  const error = new URL(res.headers.get('location') ?? '/', 'http://console').searchParams.get('error')?.toLowerCase();
  return !error ? 'ok' : REFUSED.has(error) ? 'refused' : 'error';
}

function tooMany(retryAfterSec: number): Response {
  return Response.json({ code: 'TOO_MANY_ATTEMPTS', message: 'Too many attempts.' }, { status: 429, headers: { 'Retry-After': String(retryAfterSec) } });
}

async function handle(req: Request, path: string): Promise<Response> {
  const { auth, limiter } = services();
  if (req.method === 'POST' && path !== '/sign-out') {
    const { trustProxy } = getContainer().config.runtime;
    const address = addressGroup(clientIp(req.headers.get('x-forwarded-for'), null, trustProxy));
    const byAddress = await limiter.take(`signin:ip:${address}`, { perMinute: IP_PER_MINUTE });
    if (!byAddress.allowed) return tooMany(byAddress.retryAfterSec);

    const body = await req.text();
    if (body.length > MAX_BODY_BYTES) return Response.json({ message: 'Request too large.' }, { status: 413 });
    let email: unknown;
    try {
      email = (JSON.parse(body || '{}') as { email?: unknown } | null)?.email;
    } catch {
      return Response.json({ message: 'Send JSON.' }, { status: 400 });
    }
    if (typeof email === 'string') {
      const account = createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
      const byAccount = await limiter.take(`signin:email:${account}`, { perMinute: EMAIL_PER_MINUTE });
      if (!byAccount.allowed) return tooMany(byAccount.retryAfterSec);
    }
    return auth.handler(new Request(req.url, { method: 'POST', headers: req.headers, body: body || '{}' }));
  }
  return auth.handler(req);
}

/** `/api/auth/*`: limits attempts, serves the few endpoints the console uses, and counts how they end. */
export async function serveAuth(req: Request): Promise<Response> {
  const path = new URL(req.url).pathname.slice(AUTH_BASE_PATH.length);
  if (!isServedAuthPath(req.method, path)) return Response.json({ message: 'Not found.' }, { status: 404 });
  try {
    const res = await handle(req, path);
    countSignIn(outcomeOf(res));
    return res;
  } catch (error) {
    countSignIn('error');
    getContainer().logger.error('auth.failed', { path, error });
    return Response.json({ message: 'Signing in does not work right now.' }, { status: 503 });
  }
}
