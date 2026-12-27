import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
const notify = vi.fn();
const warn = vi.fn();
vi.mock('@/lib/container', () => ({ getContainer: () => ({ config: { redis: null }, database: { notify }, logger: { warn } }) }));

const { invalidate } = await import('@/lib/invalidate');

describe('invalidate', () => {
  beforeEach(() => {
    notify.mockReset();
    warn.mockReset();
  });

  it('publishes each target on the runtime bus channel', async () => {
    notify.mockResolvedValue(undefined);
    await invalidate({ type: 'key', id: 'k1' }, { type: 'env', id: 'e1' });
    expect(notify.mock.calls).toEqual([
      ['aivoy_runs', 'inv:key:k1'],
      ['aivoy_runs', 'inv:env:e1'],
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('logs a failed publish and still returns, because the change is already saved', async () => {
    notify.mockRejectedValueOnce(new Error('connection lost')).mockResolvedValue(undefined);
    await expect(invalidate({ type: 'cred', id: 'c1' }, { type: 'org', id: 'o1' })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith('cache.invalidation_failed', { target: 'cred:c1', error: 'connection lost' });
    // The next target is still published.
    expect(notify).toHaveBeenLastCalledWith('aivoy_runs', 'inv:org:o1');
  });
});
