import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/container', () => ({
  getContainer: () => ({ config: { secrets: { masterKey: Buffer.alloc(32, 3).toString('base64') } } }),
}));

const { openSecret, sealSecret } = await import('@/lib/crypto');

describe('sealed secrets (master key from the container config)', () => {
  it('round-trips and uses a fresh IV each time', async () => {
    const a = await sealSecret('sk-live-123');
    const b = await sealSecret('sk-live-123');
    expect(a).not.toBe(b);
    expect(await openSecret(a)).toBe('sk-live-123');
  });

  it('rejects tampered ciphertext', async () => {
    const sealed = Buffer.from(await sealSecret('x'), 'base64');
    sealed[sealed.length - 1]! ^= 1;
    await expect(openSecret(sealed.toString('base64'))).rejects.toThrow();
  });
});
