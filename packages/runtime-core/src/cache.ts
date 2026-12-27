import { lazyMeter } from '@aivoy/observability/metrics';

const meter = lazyMeter('aivoy.runtime');
const hits = meter.createCounter('aivoy.cache.hits', { description: 'In-process cache hits, by cache' });
const misses = meter.createCounter('aivoy.cache.misses', { description: 'In-process cache misses, by cache' });

/**
 * A small LRU with an optional time to live. Map iteration order is
 * insertion order, so re-inserting on read keeps the most recent entries at
 * the end and the first entry is the least recently used.
 */
export class TtlCache<K, V> {
  private entries = new Map<K, { value: V; expires: number }>();

  constructor(
    readonly name: string,
    private readonly opts: { max: number; ttlMs: number | null },
    private readonly now: () => number = Date.now,
  ) {}

  get(key: K): V | undefined {
    const e = this.entries.get(key);
    if (!e || e.expires <= this.now()) {
      if (e) this.entries.delete(key);
      misses.add(1, { cache: this.name });
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, e);
    hits.add(1, { cache: this.name });
    return e.value;
  }

  set(key: K, value: V) {
    this.entries.delete(key);
    this.entries.set(key, { value, expires: this.opts.ttlMs === null ? Infinity : this.now() + this.opts.ttlMs });
    while (this.entries.size > this.opts.max) this.entries.delete(this.entries.keys().next().value as K);
  }

  /**
   * Reads through: concurrent misses for one key share a single load. A load
   * that an invalidation overtook returns its value to its callers but does
   * not store it, so stale data never repopulates the cache.
   */
  async getOrLoad(key: K, load: () => Promise<V>): Promise<V> {
    const hit = this.get(key);
    if (hit !== undefined) return hit;
    let pending = this.loading.get(key);
    if (!pending) {
      const epoch = this.epoch;
      pending = load().then((value) => {
        if (this.epoch === epoch) this.set(key, value);
        return value;
      });
      const shared = pending.finally(() => {
        if (this.loading.get(key) === shared) this.loading.delete(key);
      });
      this.loading.set(key, shared);
      pending = shared;
    }
    return pending;
  }
  private loading = new Map<K, Promise<V>>();
  /** Bumped by every invalidation; loads started before it do not store. */
  private epoch = 0;

  delete(key: K) {
    this.epoch++;
    this.entries.delete(key);
    this.loading.delete(key);
  }

  /** Deletes every entry whose value matches. */
  deleteWhere(match: (value: V, key: K) => boolean) {
    this.epoch++;
    for (const [k, e] of this.entries) if (match(e.value, k)) this.entries.delete(k);
    this.loading.clear();
  }

  clear() {
    this.epoch++;
    this.entries.clear();
    this.loading.clear();
  }

  get size() {
    return this.entries.size;
  }
}
