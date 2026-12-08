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
