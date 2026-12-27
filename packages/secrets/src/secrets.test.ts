import { createCipheriv, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { LocalKeyProvider, SecretsError, credentialAad, decryptSecret, generateIdentityKey, identityKeyAad, encryptSecret, needsRewrap, rewrapAll, rewrapSecret, rewrapStatus, openWebhookSecret, sealWebhookSecret, sealedWebhookSecret, webhookSecretAad, type SealedSecret } from './index';

const keyA = Buffer.alloc(32, 1).toString('base64');
const keyB = Buffer.alloc(32, 2).toString('base64');
const keyC = Buffer.alloc(32, 3).toString('base64');

/** Seals a value the way v1 `apps/cloud/lib/crypto.ts` did. */
function sealV1(masterKey: string, plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(masterKey, 'base64'), iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([Buffer.from([1]), iv, cipher.getAuthTag(), ct]).toString('base64');
}

const legacy = (ciphertext: string): SealedSecret => ({ ciphertext, wrappedKey: null, keyProvider: null, keyId: null });

describe('envelope encryption', () => {
  it('round-trips with a fresh data key and IV every time', async () => {
    const p = new LocalKeyProvider({ masterKey: keyA });
    const a = await encryptSecret(p, 'sk-live-123', 'org_1');
    const b = await encryptSecret(p, 'sk-live-123', 'org_1');
    expect(a.ciphertext).not.toBe(b.ciphertext);
    expect(a.wrappedKey).not.toBe(b.wrappedKey);
    expect(a.keyProvider).toBe('local');
    expect(a.keyId).toBe(p.currentKeyId());
    expect(a.keyId).toMatch(/^local-[0-9a-f]{12}$/);
    expect(await decryptSecret(p, a, 'org_1')).toBe('sk-live-123');
  });

  it('never stores plaintext or the master key', async () => {
    const p = new LocalKeyProvider({ masterKey: keyA });
    const s = await encryptSecret(p, 'sk-live-123');
    expect(JSON.stringify(s)).not.toContain('sk-live-123');
    expect(JSON.stringify(s)).not.toContain(keyA);
  });

  it('refuses a value copied to another owner (AAD mismatch)', async () => {
    const p = new LocalKeyProvider({ masterKey: keyA });
    const s = await encryptSecret(p, 'sk', 'org_1');
    await expect(decryptSecret(p, s, 'org_2')).rejects.toMatchObject({ code: 'decrypt_failed' });
  });

  it('refuses tampered ciphertext', async () => {
    const p = new LocalKeyProvider({ masterKey: keyA });
    const s = await encryptSecret(p, 'sk');
    const buf = Buffer.from(s.ciphertext, 'base64');
    buf[buf.length - 1]! ^= 1;
    await expect(decryptSecret(p, { ...s, ciphertext: buf.toString('base64') })).rejects.toBeInstanceOf(SecretsError);
  });

  it('names the missing key when the master key is wrong', async () => {
    const s = await encryptSecret(new LocalKeyProvider({ masterKey: keyA }), 'sk');
    await expect(decryptSecret(new LocalKeyProvider({ masterKey: keyB }), s)).rejects.toMatchObject({ code: 'unknown_key' });
  });

  it('rejects a master key of the wrong length', () => {
    expect(() => new LocalKeyProvider({ masterKey: Buffer.alloc(16).toString('base64') })).toThrow(/32 bytes/);
    expect(() => new LocalKeyProvider({ masterKey: keyA, previousMasterKeys: ['short'] })).toThrow(/PREVIOUS\[0\]/);
  });
});

describe('rotation', () => {
  it('reads old secrets through previous keys and rewraps without touching the ciphertext', async () => {
    const old = new LocalKeyProvider({ masterKey: keyA });
    const s = await encryptSecret(old, 'sk-rotate', 'org_1');

    const rotated = new LocalKeyProvider({ masterKey: keyB, previousMasterKeys: [keyA] });
    expect(await decryptSecret(rotated, s, 'org_1')).toBe('sk-rotate');
    expect(needsRewrap(rotated, s)).toBe(true);

    const next = (await rewrapSecret(rotated, s, 'org_1'))!;
    expect(next.ciphertext).toBe(s.ciphertext);
    expect(next.keyId).toBe(rotated.currentKeyId());
    expect(needsRewrap(rotated, next)).toBe(false);
    expect(await rewrapSecret(rotated, next, 'org_1')).toBeNull();

    // After the old key is dropped, the rewrapped secret still decrypts.
    const onlyNew = new LocalKeyProvider({ masterKey: keyB });
    expect(await decryptSecret(onlyNew, next, 'org_1')).toBe('sk-rotate');
    await expect(decryptSecret(onlyNew, s, 'org_1')).rejects.toMatchObject({ code: 'unknown_key' });
  });
});

describe('legacy v1 secrets', () => {
  it('decrypts v1 values sealed with the current or a previous master key', async () => {
    const p = new LocalKeyProvider({ masterKey: keyB, previousMasterKeys: [keyA] });
    expect(await decryptSecret(p, legacy(sealV1(keyB, 'sk-current')))).toBe('sk-current');
    expect(await decryptSecret(p, legacy(sealV1(keyA, 'sk-previous')))).toBe('sk-previous');
    await expect(decryptSecret(p, legacy(sealV1(keyC, 'sk-other')))).rejects.toMatchObject({ code: 'decrypt_failed' });
  });

  it('converts a v1 value into an envelope bound to its owner', async () => {
    const p = new LocalKeyProvider({ masterKey: keyA });
    const old = legacy(sealV1(keyA, 'sk-legacy'));
    expect(needsRewrap(p, old)).toBe(true);
    const next = (await rewrapSecret(p, old, 'org_1'))!;
    expect(next.wrappedKey).not.toBeNull();
    expect(next.keyId).toBe(p.currentKeyId());
    expect(await decryptSecret(p, next, 'org_1')).toBe('sk-legacy');
    expect(await rewrapSecret(p, next, 'org_1')).toBeNull();
  });
});

describe('rewrapAll', () => {
  it('converts legacy rows, rewraps old keys, skips current ones, reports races and is idempotent', async () => {
    const old = new LocalKeyProvider({ masterKey: keyA });
    const p = new LocalKeyProvider({ masterKey: keyB, previousMasterKeys: [keyA] });
    const store = new Map<string, SealedSecret>([
      ['legacy', legacy(sealV1(keyA, 'sk-1'))],
      ['old', await encryptSecret(old, 'sk-2', credentialAad('o1'))],
      ['current', await encryptSecret(p, 'sk-3', credentialAad('o1'))],
      ['raced', await encryptSecret(old, 'sk-4', credentialAad('o1'))],
    ]);
    const rows = () => [...store].map(([id, sealed]) => ({ id, organizationId: 'o1', sealed }));
    const save = async (row: { id: string }, next: SealedSecret) => {
      if (row.id === 'raced') return false;
      store.set(row.id, next);
      return true;
    };

    expect(rewrapStatus(p, [...store.values()])).toEqual({ legacy: 1, oldKey: 2 });
    expect(await rewrapAll(p, rows(), save, { dryRun: true })).toMatchObject({ legacyConverted: 1, rewrapped: 2, skipped: 0 });
    expect(rewrapStatus(p, [...store.values()])).toEqual({ legacy: 1, oldKey: 2 });

    expect(await rewrapAll(p, rows(), save)).toMatchObject({ scanned: 4, legacyConverted: 1, rewrapped: 1, skipped: 1, failed: [] });
    expect(await decryptSecret(new LocalKeyProvider({ masterKey: keyB }), store.get('legacy')!, credentialAad('o1'))).toBe('sk-1');
    expect(await rewrapAll(p, rows().filter((r) => r.id !== 'raced'), save)).toMatchObject({ legacyConverted: 0, rewrapped: 0 });
  });

  it('reports rows no key can open without stopping', async () => {
    const p = new LocalKeyProvider({ masterKey: keyB });
    const report = await rewrapAll(p, [{ id: 'x', organizationId: 'o', sealed: legacy(sealV1(keyC, 'sk')) }], async () => true);
    expect(report.failed).toEqual([{ id: 'x', organizationId: 'o', error: expect.stringMatching(/No configured master key/) }]);
  });
});

describe('identity signing keys', () => {
  it('rewraps with the identity AAD when a row names it', async () => {
    const old = new LocalKeyProvider({ masterKey: keyA });
    const { kid, secret, sealed } = await generateIdentityKey(old, 'org-1');
    const p = new LocalKeyProvider({ masterKey: keyB, previousMasterKeys: [keyA] });
    let saved: SealedSecret | null = null;
    const report = await rewrapAll(p, [{ id: 'i', organizationId: 'org-1', sealed, aad: identityKeyAad('org-1', kid) }], async (_row, next) => {
      saved = next;
      return true;
    });
    expect(report).toMatchObject({ rewrapped: 1, failed: [] });
    // Only the data key changes; the ciphertext and its binding to the kid stay.
    expect(saved!.ciphertext).toBe(sealed.ciphertext);
    expect(await decryptSecret(p, saved!, identityKeyAad('org-1', kid))).toBe(secret);
  });

  it('generates distinct keys sealed to their organization and kid', async () => {
    const p = new LocalKeyProvider({ masterKey: keyA });
    const a = await generateIdentityKey(p, 'org-1');
    const b = await generateIdentityKey(p, 'org-1');
    expect(a.kid).toMatch(/^ik_[\w-]{12}$/);
    expect(a.secret).toMatch(/^isk_[\w-]{43}$/);
    expect(a.kid).not.toBe(b.kid);
    expect(a.secret).not.toBe(b.secret);
    expect(a.sealed.ciphertext).not.toContain(a.secret);
    expect(await decryptSecret(p, a.sealed, identityKeyAad('org-1', a.kid))).toBe(a.secret);
    // Copied to another kid or organization, the row does not decrypt.
    await expect(decryptSecret(p, a.sealed, identityKeyAad('org-1', b.kid))).rejects.toThrow();
    await expect(decryptSecret(p, a.sealed, identityKeyAad('org-2', a.kid))).rejects.toThrow();
  });
});

describe('webhook signing secrets', () => {
  const plain = { id: 'org_1', webhookSigningSecret: 'whsec_plain', webhookWrappedKey: null, webhookKeyProvider: null, webhookKeyId: null };

  it('seals to the organization and reads rows from before encryption', async () => {
    const p = new LocalKeyProvider({ masterKey: keyA });
    const row = { id: 'org_1', ...(await sealWebhookSecret(p, 'org_1', 'whsec_plain')) };
    expect(JSON.stringify(row)).not.toContain('whsec_plain');
    expect(await openWebhookSecret(p, row)).toBe('whsec_plain');
    await expect(openWebhookSecret(p, { ...row, id: 'org_2' })).rejects.toBeInstanceOf(SecretsError);
    expect(await openWebhookSecret(p, plain)).toBe('whsec_plain');
  });

  it('rewrapAll encrypts readable rows, counts them, and moves the others to the current key', async () => {
    const old = new LocalKeyProvider({ masterKey: keyA });
    const now = new LocalKeyProvider({ masterKey: keyB, previousMasterKeys: [keyA] });
    const sealed = { id: 'org_2', ...(await sealWebhookSecret(old, 'org_2', 'whsec_two')) };
    const saved = new Map<string, SealedSecret>();
    const row = (r: typeof plain | typeof sealed) => ({ id: r.id, organizationId: r.id, aad: webhookSecretAad(r.id), plaintext: r.webhookWrappedKey === null, sealed: sealedWebhookSecret(r) });
    const save = async (r: { id: string }, next: SealedSecret) => !!saved.set(r.id, next);
    expect(await rewrapAll(now, [row(plain), row(sealed)], save, { dryRun: true })).toMatchObject({ encrypted: 1, rewrapped: 1 });
    expect(saved.size).toBe(0);
    expect(await rewrapAll(now, [row(plain), row(sealed)], save)).toMatchObject({ scanned: 2, encrypted: 1, rewrapped: 1, legacyConverted: 0, failed: [] });
    const onlyNew = new LocalKeyProvider({ masterKey: keyB });
    expect(await decryptSecret(onlyNew, saved.get('org_1')!, webhookSecretAad('org_1'))).toBe('whsec_plain');
    expect(await decryptSecret(onlyNew, saved.get('org_2')!, webhookSecretAad('org_2'))).toBe('whsec_two');
  });
});
