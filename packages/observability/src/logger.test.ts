import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { describe, expect, it } from 'vitest';
import { createLogger, newRequestId, redact, type LogLevel } from './index';

function capture(level: LogLevel = 'debug') {
  const lines: { level: LogLevel; record: Record<string, unknown> }[] = [];
  const logger = createLogger({
    level,
    base: { service: 'test' },
    write: (line, lvl) => lines.push({ level: lvl, record: JSON.parse(line) }),
  });
  return { logger, lines };
}

describe('createLogger', () => {
  it('writes one JSON object per line with base fields', () => {
    const { logger, lines } = capture();
    logger.info('hello', { tenantId: 't1' });
    expect(lines).toHaveLength(1);
    expect(lines[0]!.record).toMatchObject({ level: 'info', msg: 'hello', service: 'test', tenantId: 't1' });
    expect(typeof lines[0]!.record.ts).toBe('string');
  });

  it('drops lines below the configured level', () => {
    const { logger, lines } = capture('warn');
    logger.debug('a');
    logger.info('b');
    logger.warn('c');
    logger.error('d');
    expect(lines.map((l) => l.record.msg)).toEqual(['c', 'd']);
  });

  it('child loggers add bindings', () => {
    const { logger, lines } = capture();
    logger.child({ requestId: 'r1' }).child({ step: 2 }).info('x');
    expect(lines[0]!.record).toMatchObject({ service: 'test', requestId: 'r1', step: 2 });
  });

  it('adds trace and span ids when a span is active', () => {
    const manager = new AsyncLocalStorageContextManager().enable();
    context.setGlobalContextManager(manager);
    try {
      const { logger, lines } = capture();
      const span = trace.wrapSpanContext({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 });
      context.with(trace.setSpan(context.active(), span), () => logger.info('in span'));
      logger.info('outside');
      expect(lines[0]!.record).toMatchObject({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) });
      expect(lines[1]!.record.traceId).toBeUndefined();
    } finally {
      context.disable();
    }
  });
});

describe('redact', () => {
  it('masks secrets but keeps identifiers and counters', () => {
    const out = redact({
      apiKey: 'sk-1',
      webhookSigningSecret: 'whsec',
      access_token: 'tok',
      Authorization: 'Bearer x',
      password: 'p',
      tokenId: 'tid',
      inputTokens: 12,
      credentialId: 'cid',
      nested: [{ clientSecret: 'cs', name: 'ok' }],
    });
    expect(out).toEqual({
      apiKey: '[redacted]',
      webhookSigningSecret: '[redacted]',
      access_token: '[redacted]',
      Authorization: '[redacted]',
      password: '[redacted]',
      tokenId: 'tid',
      inputTokens: 12,
      credentialId: 'cid',
      nested: [{ clientSecret: '[redacted]', name: 'ok' }],
    });
  });

  it('serializes errors and bigints', () => {
    const out = redact({ err: new Error('boom'), n: 10n }) as { err: { message: string }; n: string };
    expect(out.err.message).toBe('boom');
    expect(out.n).toBe('10');
  });
});

describe('newRequestId', () => {
  it('is prefixed and unique', () => {
    const a = newRequestId();
    expect(a).toMatch(/^req_[0-9a-f]{32}$/);
    expect(newRequestId()).not.toBe(a);
  });
});
