import { describe, expect, it } from 'vitest';
import { SESSION_TTL_SECONDS, SessionSigner } from './session';

const masterA = Buffer.alloc(32, 1).toString('base64');
const masterB = Buffer.alloc(32, 2).toString('base64');
const claims = { organizationId: 'org', environmentId: 'env', keyId: 'key', origin: 'https://shop.example', endUserId: null };

describe('SessionSigner', () => {
  it('round-trips its claims', async () => {
    const signer = new SessionSigner(masterA);
    const { token, claims: issued, expiresAt } = await signer.issue(claims);
    expect(await signer.verify(token)).toEqual(issued);
    expect(issued.sessionId).toMatch(/^ses_/);
    expect(expiresAt.getTime() - Date.now()).toBeGreaterThan((SESSION_TTL_SECONDS - 5) * 1000);
  });

  it('rejects a token signed under another master key', async () => {
    const { token } = await new SessionSigner(masterB).issue(claims);
    await expect(new SessionSigner(masterA).verify(token)).rejects.toMatchObject({ code: 'invalid_session', status: 401 });
  });

  it('rejects a token whose claims were edited', async () => {
    const signer = new SessionSigner(masterA);
    const { token } = await signer.issue(claims);
    const [h, p, s] = token.split('.');
    const payload = JSON.parse(Buffer.from(p!, 'base64url').toString());
    const forged = Buffer.from(JSON.stringify({ ...payload, org: 'someone-else' })).toString('base64url');
    await expect(signer.verify(`${h}.${forged}.${s}`)).rejects.toMatchObject({ code: 'invalid_session' });
  });

  it('rejects an unsigned token', async () => {
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify({ sub: 's', org: 'o', env: 'e', key: 'k', iss: 'aivoy', aud: 'aivoy-runtime', exp: 9_999_999_999 })).toString('base64url');
    await expect(new SessionSigner(masterA).verify(`${header}.${body}.`)).rejects.toMatchObject({ code: 'invalid_session' });
  });

  it('says when a session expired', async () => {
    let now = Date.now();
    const signer = new SessionSigner(masterA, () => now);
    const { token } = await signer.issue(claims);
    now += (SESSION_TTL_SECONDS + 1) * 1000;
    await expect(signer.verify(token)).rejects.toMatchObject({ message: 'Session expired. Start a new session.' });
  });

  it('carries the end user of an identified session', async () => {
    const signer = new SessionSigner(masterA);
    const { token } = await signer.issue({ ...claims, endUserId: 'user-1' });
    expect((await signer.verify(token)).endUserId).toBe('user-1');
  });

  it('accepts an expired token for refresh, but still checks its signature', async () => {
    let now = Date.now();
    const signer = new SessionSigner(masterA, () => now);
    const { token, claims: issued } = await signer.issue(claims);
    now += 6 * 60 * 60 * 1000;
    await expect(signer.verify(token)).rejects.toMatchObject({ code: 'invalid_session' });
    await expect(signer.verify(token, { allowExpired: true })).resolves.toEqual(issued);
    const { token: other } = await new SessionSigner(masterB, () => now).issue(claims);
    await expect(signer.verify(other, { allowExpired: true })).rejects.toMatchObject({ code: 'invalid_session' });
    const [h, p, s] = token.split('.');
    const payload = JSON.parse(Buffer.from(p!, 'base64url').toString());
    const forged = Buffer.from(JSON.stringify({ ...payload, iat: payload.iat + 3600 })).toString('base64url');
    await expect(signer.verify(`${h}.${forged}.${s}`, { allowExpired: true })).rejects.toMatchObject({ code: 'invalid_session' });
  });
});
