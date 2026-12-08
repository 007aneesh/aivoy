import { describe, expect, it, vi } from 'vitest';
import { createLogger } from '@aivoy/observability';
import { createContainer, installShutdownHandlers } from './index';

const config = Object.freeze({
  env: 'test' as const,
  // Port 1 refuses connections, so the database check fails fast without a server.
  database: { url: 'postgres://u:p@127.0.0.1:1/x', ssl: 'disable' as const },
  telemetry: { serviceName: 'aivoy-test', logLevel: 'error' as const, sampleRatio: 1 },
});

function quietLogger() {
  const lines: string[] = [];
  return { lines, logger: createLogger({ level: 'debug', write: (l) => lines.push(l) }) };
}

describe('createContainer', () => {
  it('builds the key provider only when the config carries secrets, and rejects a bad master key at build time', () => {
    const { logger } = quietLogger();
    expect(createContainer(config, { role: 'test', logger }).keys).toBeNull();
    const masterKey = Buffer.alloc(32, 5).toString('base64');
    const full = { ...config, secrets: { provider: 'local' as const, masterKey, previousMasterKeys: [] } };
    const keys = (createContainer(full as never, { role: 'test', logger }) as { keys: { name: string; currentKeyId(): string } }).keys;
    expect(keys.name).toBe('local');
    expect(keys.currentKeyId()).toMatch(/^local-/);
    const bad = { ...config, secrets: { provider: 'local' as const, masterKey: 'c2hvcnQ=', previousMasterKeys: [] } };
    expect(() => createContainer(bad as never, { role: 'test', logger })).toThrow(/32 bytes/);
  });

  it('does not connect until a query runs, and reports an unreachable database as down', async () => {
    const { logger, lines } = quietLogger();
    const c = createContainer(config, { role: 'test', logger, checkTimeoutMs: 3000 });
    await c.start();
    const h = await c.health();
    expect(h.status).toBe('down');
    expect(h.checks.database).toMatchObject({ status: 'fail', required: true });
    await c.stop();
    expect(lines.some((l) => l.includes('container.started'))).toBe(true);
    expect(lines.join('\n')).not.toContain(':p@');
  });

  it('starts and stops injected telemetry as an optional service', async () => {
    const { logger } = quietLogger();
    const shutdown = vi.fn(async () => {});
    const startTelemetry = vi.fn(async () => ({ enabled: true, shutdown }));
    const c = createContainer(config, { role: 'test', logger, startTelemetry });
    expect(() => c.lifecycle.add({ name: 'telemetry' })).toThrow('already registered');
    await c.start();
    expect(startTelemetry).toHaveBeenCalledWith(config.telemetry, { 'aivoy.role': 'test' });
    await c.stop();
    expect(shutdown).toHaveBeenCalledTimes(1);
  });
});

describe('installShutdownHandlers', () => {
  it('stops the container once and exits 0 on SIGTERM', async () => {
    const stop = vi.fn(async () => {});
    const exit = vi.fn();
    const { logger } = quietLogger();
    const remove = installShutdownHandlers({ stop, logger }, { signals: ['SIGUSR2'], exit });
    process.emit('SIGUSR2', 'SIGUSR2');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    expect(stop).toHaveBeenCalledTimes(1);
    remove();
  });

  it('exits 1 when stop fails', async () => {
    const exit = vi.fn();
    const { logger } = quietLogger();
    const remove = installShutdownHandlers(
      { stop: async () => Promise.reject(new Error('stuck')), logger },
      { signals: ['SIGUSR2'], exit },
    );
    process.emit('SIGUSR2', 'SIGUSR2');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    remove();
  });
});
