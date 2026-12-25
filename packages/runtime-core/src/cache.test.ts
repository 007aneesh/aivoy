import { describe, expect, it } from 'vitest';
import { TtlCache } from './cache';

describe('TtlCache', () => {
  it('expires entries after the TTL and evicts the least recently used past max', () => {
    let now = 0;
    const c = new TtlCache<string, number>('t', { max: 2, ttlMs: 100 }, () => now);
    c.set('a', 1);
    c.set('b', 2);
    expect(c.get('a')).toBe(1); // a is now the most recent
    c.set('c', 3); // evicts b
    expect(c.get('b')).toBeUndefined();
    expect(c.get('a')).toBe(1);
    now = 150;
    expect(c.get('a')).toBeUndefined();
  });

  it('shares one load between concurrent misses', async () => {
    const c = new TtlCache<string, number>('t', { max: 10, ttlMs: null });
    let loads = 0;
    const load = async () => {
      loads++;
      await new Promise((r) => setTimeout(r, 10));
      return 7;
    };
    expect(await Promise.all([c.getOrLoad('k', load), c.getOrLoad('k', load), c.getOrLoad('k', load)])).toEqual([7, 7, 7]);
    expect(loads).toBe(1);
    expect(await c.getOrLoad('k', load)).toBe(7);
    expect(loads).toBe(1);
  });

  it('does not store a value whose load an invalidation overtook', async () => {
    const c = new TtlCache<string, string>('t', { max: 10, ttlMs: null });
    let release!: () => void;
    const slow = c.getOrLoad('k', () => new Promise<string>((r) => (release = () => r('stale'))));
    c.delete('k'); // e.g. a release was published while the old one was loading
    release();
    expect(await slow).toBe('stale');
    expect(c.get('k')).toBeUndefined();
    expect(await c.getOrLoad('k', async () => 'fresh')).toBe('fresh');
  });

  it('deletes entries by value', () => {
    const c = new TtlCache<string, { org: string }>('t', { max: 10, ttlMs: null });
    c.set('k1', { org: 'a' });
    c.set('k2', { org: 'b' });
    c.deleteWhere((v) => v.org === 'a');
    expect(c.get('k1')).toBeUndefined();
    expect(c.get('k2')).toEqual({ org: 'b' });
  });
});
