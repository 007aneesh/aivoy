import { hkdfSync } from 'node:crypto';
import { isLocalDatabaseUrl, type DatabaseConfig, type OwnAuthConfig } from '@aivoy/config';
import { betterAuth } from 'better-auth';
import { APIError } from 'better-auth/api';
import { Pool } from 'pg';

export const AUTH_BASE_PATH = '/api/auth';
/** Holds an invite link's token while its visitor signs in. */
export const INVITE_COOKIE = 'aivoy_invite';
const MIN_PASSWORD_LENGTH = 12;
/** Sessions end this long after signing in, used or not. */
const SESSION_DAYS = 14;

/**
 * The only better-auth endpoints the console serves. Anything else, now or
 * after an upgrade, answers 404 (`isServedAuthPath`).
 */
const SERVED: Record<string, readonly string[]> = {
  GET: ['/callback/github', '/callback/google'],
  POST: ['/sign-in/social', '/sign-in/email', '/sign-up/email', '/sign-out', '/revoke-sessions', '/change-password'],
};

export function isServedAuthPath(method: string, path: string): boolean {
  return SERVED[method]?.includes(path) ?? false;
}

export interface AuthOptions {
  auth: OwnAuthConfig;
  database: Pick<DatabaseConfig, 'url' | 'ssl'>;
  /** Signs cookies with a key derived from it. Changing it signs everyone out. */
  masterKey: string;
  /** The console's public URL, or for a deployment with several addresses, each `https` host it answers on. */
  origin: string | { hosts: string[] };
  /** Whether an invite link's token is open. Asked only when sign-up is by invitation. */
  isOpenInvite(token: string): Promise<boolean>;
  onError?(message: string, details: unknown[]): void;
  poolMax?: number;
}

function cookieValue(header: string | null | undefined, name: string): string | null {
  for (const part of header?.split(';') ?? []) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return null;
}

/** aivoy's own sign-in: better-auth on the `auth_*` tables of migration 0011. */
export function createAuth(opts: AuthOptions) {
  const { auth: config, database } = opts;
  const tls = database.ssl === 'require' || (database.ssl === 'auto' && !isLocalDatabaseUrl(database.url));
  const pool = new Pool({ connectionString: database.url, ssl: tls ? { rejectUnauthorized: false } : false, max: opts.poolMax ?? 5, application_name: 'aivoy-auth' });
  // Without a listener, an idle connection that drops would end the process.
  pool.on('error', (error) => opts.onError?.('auth.connection_lost', [error]));

  const noTokens = { accessToken: null, refreshToken: null, idToken: null, accessTokenExpiresAt: null, refreshTokenExpiresAt: null };

  /** Throws unless this person may open an account. */
  async function checkSignUp(user: { email: string; emailVerified: boolean }, ctx: { path?: string; headers?: Headers } | null) {
    const social = ctx?.path !== '/sign-up/email';
    // Anyone can type someone else's address at a provider that does not check it.
    if (social && !user.emailVerified) throw new APIError('FORBIDDEN', { message: 'email_not_verified', code: 'EMAIL_NOT_VERIFIED' });
    if (config.signUp === 'open') return;
    if (user.emailVerified && config.signUpEmails.includes(user.email.toLowerCase())) return;
    const token = cookieValue(ctx?.headers?.get('cookie'), INVITE_COOKIE);
    if (token && (await opts.isOpenInvite(token))) return;
    throw new APIError('FORBIDDEN', { message: 'signup_disabled', code: 'SIGNUP_DISABLED' });
  }

  const auth = betterAuth({
    appName: 'aivoy',
    baseURL: typeof opts.origin === 'string' ? new URL(opts.origin).origin : { allowedHosts: opts.origin.hosts, protocol: 'https' },
    basePath: AUTH_BASE_PATH,
    secret: Buffer.from(hkdfSync('sha256', Buffer.from(opts.masterKey, 'base64'), Buffer.from('aivoy'), Buffer.from('aivoy-console-session-v1'), 32)).toString('base64'),
    database: pool,
    telemetry: { enabled: false },
    // The console limits sign-ins with aivoy's shared buckets before it calls this.
    rateLimit: { enabled: false },
    advanced: {
      cookiePrefix: 'aivoy',
      // On by default, except under a test runner. Said here so that the tests cover what runs.
      disableOriginCheck: false,
      disableCSRFCheck: false,
      database: { generateId: 'uuid' },
      ipAddress: { disableIpTracking: true },
    },
    logger: { level: 'error', log: (_level, message, ...details) => opts.onError?.(message, details) },
    emailAndPassword: { enabled: true, minPasswordLength: MIN_PASSWORD_LENGTH, maxPasswordLength: 128 },
    socialProviders: {
      ...(config.github ? { github: config.github } : {}),
      ...(config.google ? { google: { ...config.google, prompt: 'select_account' as const } } : {}),
    },
    user: {
      modelName: 'auth_users',
      fields: { emailVerified: 'email_verified', createdAt: 'created_at', updatedAt: 'updated_at' },
    },
    account: {
      modelName: 'auth_accounts',
      fields: {
        userId: 'user_id',
        providerId: 'provider_id',
        accountId: 'account_id',
        accessToken: 'access_token',
        refreshToken: 'refresh_token',
        idToken: 'id_token',
        accessTokenExpiresAt: 'access_token_expires_at',
        refreshTokenExpiresAt: 'refresh_token_expires_at',
        createdAt: 'created_at',
        updatedAt: 'updated_at',
      },
      updateAccountOnSignIn: false,
      // One address, one way in. Joining two by address is how accounts get taken over.
      accountLinking: { enabled: false, disableImplicitLinking: true },
    },
    session: {
      modelName: 'auth_sessions',
      fields: { userId: 'user_id', expiresAt: 'expires_at', ipAddress: 'ip_address', userAgent: 'user_agent', createdAt: 'created_at', updatedAt: 'updated_at' },
      expiresIn: SESSION_DAYS * 24 * 60 * 60,
      disableSessionRefresh: true,
    },
    verification: {
      modelName: 'auth_verifications',
      fields: { expiresAt: 'expires_at', createdAt: 'created_at', updatedAt: 'updated_at' },
    },
    onAPIError: { errorURL: '/sign-in' },
    databaseHooks: {
      user: { create: { before: async (user, ctx) => checkSignUp(user, ctx as Parameters<typeof checkSignUp>[1]) } },
      account: {
        create: { before: async (account) => ({ data: { ...account, ...noTokens } }) },
        update: { before: async (account) => ({ data: { ...account, ...noTokens } }) },
      },
      session: { create: { before: async (session) => ({ data: { ...session, ipAddress: null, userAgent: null } }) } },
    },
  });

  return {
    /** Serves a request under `AUTH_BASE_PATH`. Check it with `isServedAuthPath` first. */
    handler: (req: Request): Promise<Response> => auth.handler(req),
    /** Who the request's session cookie belongs to. Asks the database every time, so revoking works at once. */
    async currentUser(headers: Headers): Promise<{ id: string; email: string; name: string | null } | null> {
      const found = await auth.api.getSession({ headers });
      return found && { id: found.user.id, email: found.user.email, name: found.user.name || null };
    },
    /** Whether the signed-in person has a password, and not only GitHub or Google. */
    async hasPassword(headers: Headers): Promise<boolean> {
      if (!(await auth.api.getSession({ headers }))) return false;
      return (await auth.api.listUserAccounts({ headers })).some((a) => a.providerId === 'credential');
    },
    close: () => pool.end(),
  };
}

export type Auth = ReturnType<typeof createAuth>;
