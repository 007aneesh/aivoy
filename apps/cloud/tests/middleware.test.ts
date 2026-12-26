/** Clerk guards the console and stays away from the widget's API, whose tokens are not Clerk's. */
import { NextRequest, type NextFetchEvent } from 'next/server';
import { expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = `pk_test_${Buffer.from('example.clerk.accounts.dev$').toString('base64')}`;
  process.env.CLERK_SECRET_KEY = 'sk_test_not_a_real_key';
  delete process.env.AIVOY_AUTH_PROVIDER;
});
const { default: middleware } = await import('../middleware');

const send = async (path: string, init: { method?: string; headers?: Record<string, string> } = {}) =>
  (await middleware(new NextRequest(`https://console.test${path}`, init), { waitUntil() {} } as unknown as NextFetchEvent)) as Response;
const passedOn = (res: Response) => res.headers.get('x-middleware-next') === '1';

// Clerk decodes any token with three parts and throws when it is not a JWT.
it.each(['forged.token.value', 'pk_live_key', 'a.b.c'])('hands a widget request with the token %s to its route', async (token) => {
  const res = await send('/embed/v2/conversations', { method: 'POST', headers: { authorization: `Bearer ${token}` } });
  expect(passedOn(res)).toBe(true);
  expect([...res.headers.keys()].filter((k) => k.startsWith('x-clerk'))).toEqual([]);
});

it('answers a widget preflight itself', async () => {
  const res = await send('/embed/v2/session', { method: 'OPTIONS', headers: { origin: 'https://shop.example' } });
  expect(res.status).toBe(204);
  expect(res.headers.get('access-control-allow-origin')).toBe('https://shop.example');
});

it.each(['/dashboard', '/dashboard/tokens', '/invite/abc', '/embedded/../dashboard'])('still keeps signed-out visitors out of %s', async (path) => {
  expect(passedOn(await send(path))).toBe(false);
});
