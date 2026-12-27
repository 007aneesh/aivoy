import { describe, expect, it, vi } from 'vitest';
import { Lifecycle, type Service } from './lifecycle';

function svc(name: string, log: string[], overrides: Partial<Service> = {}): Service {
  return {
    name,
    start: async () => void log.push(`start:${name}`),
    stop: async () => void log.push(`stop:${name}`),
    ...overrides,
  };
}

describe('Lifecycle', () => {
  it('starts in order and stops in reverse', async () => {
    const log: string[] = [];
    const lc = new Lifecycle().add(svc('a', log)).add(svc('b', log)).add(svc('c', log));
    await lc.start();
    expect(lc.status).toBe('running');
    await lc.stop();
    expect(log).toEqual(['start:a', 'start:b', 'start:c', 'stop:c', 'stop:b', 'stop:a']);
    expect(lc.status).toBe('stopped');
  });

  it('stops already-started services when one fails to start', async () => {
    const log: string[] = [];
    const lc = new Lifecycle()
      .add(svc('a', log))
      .add(svc('b', log, { start: async () => Promise.reject(new Error('no db')) }))
      .add(svc('c', log));
    await expect(lc.start()).rejects.toThrow('Service "b" failed to start: no db');
    expect(log).toEqual(['start:a', 'stop:a']);
    expect(lc.status).toBe('stopped');
  });

  it('keeps stopping when one stop fails or hangs, and reports it', async () => {
    const log: string[] = [];
    const onStopError = vi.fn();
    const lc = new Lifecycle({ stopTimeoutMs: 20, onStopError })
      .add(svc('a', log))
      .add(svc('hang', log, { stop: () => new Promise(() => {}) }))
      .add(svc('boom', log, { stop: async () => Promise.reject(new Error('x')) }));
    await lc.start();
    await lc.stop();
    expect(log).toContain('stop:a');
    expect(onStopError.mock.calls.map((c) => c[0])).toEqual(['boom', 'hang']);
    expect(String(onStopError.mock.calls[1]![1])).toContain('timed out');
  });

  it('stop is idempotent', async () => {
    const log: string[] = [];
    const lc = new Lifecycle().add(svc('a', log));
    await lc.start();
    await Promise.all([lc.stop(), lc.stop()]);
    expect(log.filter((l) => l === 'stop:a')).toHaveLength(1);
  });

  it('rejects duplicate names and late registration', async () => {
    const lc = new Lifecycle().add({ name: 'a' });
    expect(() => lc.add({ name: 'a' })).toThrow('already registered');
    await lc.start();
    expect(() => lc.add({ name: 'b' })).toThrow('after start');
    await expect(lc.start()).rejects.toThrow('already running');
  });

  describe('health', () => {
    it('is ok when every check passes', async () => {
      const lc = new Lifecycle().add({ name: 'db', check: async () => {} }).add({ name: 'nocheck' });
      const h = await lc.health();
      expect(h.status).toBe('ok');
      expect(Object.keys(h.checks)).toEqual(['db']);
      expect(h.checks.db).toMatchObject({ status: 'ok', required: true });
    });

    it('is degraded when only an optional check fails', async () => {
      const lc = new Lifecycle()
        .add({ name: 'db', check: async () => {} })
        .add({ name: 'cache', required: false, check: async () => Promise.reject(new Error('down')) });
      const h = await lc.health();
      expect(h.status).toBe('degraded');
      expect(h.checks.cache).toMatchObject({ status: 'fail', error: 'down', required: false });
    });

    it('keeps the default timeout when options are passed as undefined', async () => {
      const lc = new Lifecycle({ checkTimeoutMs: undefined, stopTimeoutMs: undefined }).add({
        name: 'slow',
        check: () => new Promise((r) => setTimeout(r, 50)),
      });
      const h = await lc.health();
      expect(h.checks.slow).toMatchObject({ status: 'ok' });
    });

    it('is down when a required check fails or times out', async () => {
      const lc = new Lifecycle({ checkTimeoutMs: 20 }).add({ name: 'db', check: () => new Promise(() => {}) });
      const h = await lc.health();
      expect(h.status).toBe('down');
      expect(h.checks.db!.error).toContain('timed out');
    });
  });
});
