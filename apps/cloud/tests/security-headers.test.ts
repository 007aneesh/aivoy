/** The console refuses to be framed; the widget's files, which other sites load, are left alone. */
// @ts-expect-error Next.js ships its own matcher without types.
import { pathToRegexp } from 'next/dist/compiled/path-to-regexp';
import { expect, it } from 'vitest';
import nextConfig from '../next.config';

async function headersFor(path: string): Promise<Record<string, string>> {
  const rules = (await nextConfig.headers?.()) ?? [];
  return Object.fromEntries(rules.filter((r) => pathToRegexp(r.source).test(path)).flatMap((r) => r.headers.map((h) => [h.key, h.value])));
}

it.each(['/', '/dashboard', '/dashboard/tokens', '/invite/abc', '/sign-in', '/docs', '/embedded'])('%s cannot be shown inside another site', async (path) => {
  expect(await headersFor(path)).toMatchObject({
    'Content-Security-Policy': "frame-ancestors 'none'",
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    // An invite link's token stays out of the Referer sent to other sites.
    'Referrer-Policy': 'strict-origin-when-cross-origin',
  });
});

it.each(['/embed/loader.js', '/embed/standalone.js', '/embed/v1/chat', '/embed/v2/session'])('%s keeps working from other sites', async (path) => {
  expect(await headersFor(path)).toEqual({ 'X-Content-Type-Options': 'nosniff' });
});
