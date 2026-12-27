/**
 * True when the dev auth provider is active: `AIVOY_AUTH_PROVIDER=dev` outside
 * production. NODE_ENV is fixed at build time, so a production build never
 * enables it, and configuration refuses `dev` when NODE_ENV=production.
 * No imports, so the edge middleware, server components and the provider
 * lookup all read the same rule without loading the container.
 */
export function devAuthEnabled(): boolean {
  return process.env.NODE_ENV !== 'production' && process.env.AIVOY_AUTH_PROVIDER === 'dev';
}

/** True when aivoy's own sign-in (`@aivoy/auth`) is active. */
export function ownAuthEnabled(): boolean {
  return process.env.AIVOY_AUTH_PROVIDER === 'aivoy';
}

const SESSION_COOKIES = ['__Secure-aivoy.session_token', 'aivoy.session_token'];

/**
 * Whether a browser brings a session cookie. A hint for redirects and links
 * only: `requireSession` checks the session itself.
 */
export function hasSessionCookie(cookies: { has(name: string): boolean }): boolean {
  return SESSION_COOKIES.some((name) => cookies.has(name));
}

/** Where to go after signing in: a path on this console, or the dashboard. */
export function safeReturnPath(path: string | null | undefined): string {
  return path && /^\/(?![/\\])[\w\-./?=&%~]*$/.test(path) && !path.startsWith('/api/') ? path : '/dashboard';
}
