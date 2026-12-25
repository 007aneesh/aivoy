import { decodeProtectedHeader, jwtVerify } from 'jose';
import { describe, expect, it } from 'vitest';
import { signIdentityToken } from './index';

const secret = 'isk_test_secret_value_0123456789abcdef';
const key = new TextEncoder().encode(secret);

describe('signIdentityToken', () => {
  it('signs the user as HS256 with the kid, verifiable with the secret', async () => {
    const token = await signIdentityToken({ secret, kid: 'ik_abc', user: { id: 'cust-1', email: 'a@b.c', name: 'A', attributes: { plan: 'gold' } }, expiresIn: '15m' });
    expect(decodeProtectedHeader(token)).toEqual({ alg: 'HS256', typ: 'JWT', kid: 'ik_abc' });
    const { payload } = await jwtVerify(token, key, { algorithms: ['HS256'] });
    expect(payload).toMatchObject({ sub: 'cust-1', email: 'a@b.c', name: 'A', attributes: { plan: 'gold' } });
    expect(payload.exp! - payload.iat!).toBe(900);
  });

  it('leaves out claims the user does not have, and defaults to one hour', async () => {
    const { payload } = await jwtVerify(await signIdentityToken({ secret, kid: 'ik_abc', user: { id: 'u' } }), key);
    expect(Object.keys(payload).sort()).toEqual(['exp', 'iat', 'sub']);
    expect(payload.exp! - payload.iat!).toBe(3600);
  });

  it('refuses options the runtime would reject', async () => {
    const base = { secret, kid: 'ik_abc', user: { id: 'u' } };
    await expect(signIdentityToken({ ...base, expiresIn: '2d' })).rejects.toThrow(/24 hours/);
    await expect(signIdentityToken({ ...base, expiresIn: 'soon' })).rejects.toThrow(/expiresIn/);
    await expect(signIdentityToken({ ...base, user: { id: '' } })).rejects.toThrow(/user.id/);
    await expect(signIdentityToken({ ...base, kid: '' })).rejects.toThrow(/kid/);
    await expect(signIdentityToken({ ...base, user: { id: 'u', attributes: { x: 'y'.repeat(5000) } } })).rejects.toThrow(/4 KB/);
  });
});
