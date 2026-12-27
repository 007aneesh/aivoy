/** Sign-in guards the console and stays away from the widget's API, whose tokens are not its own. */
import { NextRequest } from 'next/server';
import { expect, it } from 'vitest';

delete process.env.AIVOY_AUTH_PROVIDER;
const { default: middleware } = await import('../middleware');

const send = async (path: string, init: { method?: string; headers?: Record<string, string> } = {}) =>
  (await middleware(new NextRequest(`https://console.test${path}`, init))) as Response;
const passedOn = (res: Response) => res.headers.get('x-middleware-next') === '1';

it.each(['forged.token.value', 'pk_live_key', 'a.b.c'])('hands a widget request with the token %s to its route', async (token) => {
  const res = await send('/embed/v2/conversations', { method: 'POST', headers: { authorization: `Bearer ${token}` } });
  expect(passedOn(res)).toBe(true);
});

it('answers a widget preflight itself', async () => {
  const res = await send('/embed/v2/session', { method: 'OPTIONS', headers: { origin: 'https://shop.example' } });
  expect(res.status).toBe(204);
  expect(res.headers.get('access-control-allow-origin')).toBe('https://shop.example');
});

it.each(['/dashboard', '/dashboard/tokens', '/invite/abc', '/embedded/../dashboard'])('still keeps signed-out visitors out of %s', async (path) => {
  expect(passedOn(await send(path))).toBe(false);
});
