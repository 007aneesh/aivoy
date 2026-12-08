import { randomUUID } from 'node:crypto';
import { trace } from '@opentelemetry/api';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFields = Record<string, unknown>;

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/**
 * A key is sensitive when, lowercased with `-` and `_` removed, it ends with
 * one of these words: `apiKey`, `webhookSigningSecret`, `access_token`.
 * Identifiers and counters such as `tokenId` or `inputTokens` are kept.
 */
const SENSITIVE_SUFFIX = /(password|passwd|secret|token|apikey|authorization|cookie|masterkey|privatekey|credential|sessiontoken)$/;

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_SUFFIX.test(key.toLowerCase().replace(/[-_]/g, ''));
}

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  /** Returns a logger that adds `bindings` to every line. */
  child(bindings: LogFields): Logger;
}

export interface LoggerOptions {
  level?: LogLevel;
  /** Fields added to every line, such as `service`. */
  base?: LogFields;
  /** Where lines go. Defaults to stdout, and stderr for `error`. */
  write?: (line: string, level: LogLevel) => void;
}

function defaultWrite(line: string, level: LogLevel) {
  if (level === 'error') process.stderr.write(line + '\n');
  else process.stdout.write(line + '\n');
}

function serializeError(err: Error): LogFields {
  return { name: err.name, message: err.message, stack: err.stack };
}

/** Deep-copies `value`, redacting sensitive keys and serializing errors. */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[depth]';
  if (value instanceof Error) return serializeError(value);
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: LogFields = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = isSensitiveKey(k) ? '[redacted]' : redact(v, depth + 1);
    }
    return out;
  }
  if (typeof value === 'bigint') return value.toString();
  return value;
}

/**
 * Structured JSON logger: one object per line. Adds the active OpenTelemetry
 * trace and span ids when a span is recording, so logs join traces.
 */
export function createLogger(opts: LoggerOptions = {}): Logger {
  const threshold = LEVELS[opts.level ?? 'info'];
  const write = opts.write ?? defaultWrite;
  const base = opts.base ?? {};

  const make = (bindings: LogFields): Logger => {
    const emit = (level: LogLevel, msg: string, fields?: LogFields) => {
      if (LEVELS[level] < threshold) return;
      const span = trace.getActiveSpan()?.spanContext();
      const record = {
        ts: new Date().toISOString(),
        level,
        msg,
        ...(redact({ ...bindings, ...fields }) as LogFields),
        ...(span ? { traceId: span.traceId, spanId: span.spanId } : {}),
      };
      write(JSON.stringify(record), level);
    };
    return {
      debug: (m, f) => emit('debug', m, f),
      info: (m, f) => emit('info', m, f),
      warn: (m, f) => emit('warn', m, f),
      error: (m, f) => emit('error', m, f),
      child: (more) => make({ ...bindings, ...more }),
    };
  };

  return make(base);
}

/** Request id for correlating logs: `req_` + a random UUID without dashes. */
export function newRequestId(): string {
  return `req_${randomUUID().replace(/-/g, '')}`;
}
