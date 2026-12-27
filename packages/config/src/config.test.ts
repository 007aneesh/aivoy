import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigError, describeConfig, isLocalDatabaseUrl, loadConfig, loadEnvFiles, passwordSignIn, redactUrl } from './index';

const KEY = Buffer.alloc(32, 7).toString('base64');

const fullEnv = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgres://aivoy:dbpass@db.example.com:5432/aivoy',
  AIVOY_MASTER_KEY: KEY,
  CLERK_SECRET_KEY: 'sk_test_x',
  NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: 'pk_test_x',
  NEXT_PUBLIC_APP_URL: 'https://aivoy.example.com',
};

describe("aivoy's own sign-in", () => {
  const { CLERK_SECRET_KEY: _s, NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: _p, ...rest } = fullEnv;
  const load = (env: Record<string, string>) => {
    const { auth } = loadConfig({ env: { ...rest, AIVOY_AUTH_PROVIDER: 'aivoy', ...env } });
    if (auth.provider !== 'aivoy') throw new Error('wrong provider');
    return auth;
  };
  const github = { AIVOY_GITHUB_CLIENT_ID: 'id', AIVOY_GITHUB_CLIENT_SECRET: 'gh-secret-value' };

  it('needs no Clerk keys, and uses passwords only until GitHub or Google is set up', () => {
    expect(passwordSignIn(load({}))).toBe(true);
    expect(load({}).signUp).toBe('open');
    expect(passwordSignIn(load(github))).toBe(false);
    expect(passwordSignIn(load({ ...github, AIVOY_AUTH_PASSWORD: 'true' }))).toBe(true);
  });

  it('reads who may sign up', () => {
    expect(load({ AIVOY_SIGN_UP: 'invite', AIVOY_SIGN_UP_EMAILS: ' Ada@Example.com, ,bob@example.com ' })).toMatchObject({ signUp: 'invite', signUpEmails: ['ada@example.com', 'bob@example.com'] });
  });

  it('refuses half a provider, a typo and a console nobody can sign in to', () => {
    expect(() => load({ AIVOY_GOOGLE_CLIENT_ID: 'id' })).toThrow(/AIVOY_GOOGLE_CLIENT_SECRET is required/);
    expect(() => load({ AIVOY_SIGN_UP: 'closed' })).toThrow(/AIVOY_SIGN_UP must be/);
    expect(() => load({ AIVOY_AUTH_PASSWORD: 'no' })).toThrow(/AIVOY_AUTH_PASSWORD must be/);
    expect(() => load({ AIVOY_AUTH_PASSWORD: 'false' })).toThrow(/nobody could sign in/);
  });

  it('keeps client secrets out of the startup log', () => {
    expect(describeConfig(loadConfig({ env: { ...rest, AIVOY_AUTH_PROVIDER: 'aivoy', ...github } })).join('\n')).not.toContain('gh-secret-value');
  });
});

describe('loadConfig', () => {
  it('maps env vars onto the nested config and applies defaults', () => {
    const c = loadConfig({ env: fullEnv });
    expect(c.env).toBe('production');
    expect(c.database.url).toBe(fullEnv.DATABASE_URL);
    expect(c.database.ssl).toBe('auto');
    expect(c.telemetry).toMatchObject({ serviceName: 'aivoy', logLevel: 'info', sampleRatio: 1 });
    expect(c.telemetry.otlpEndpoint).toBeUndefined();
    expect(c.redis).toBeUndefined();
    expect(c.app.publicUrl).toBe('https://aivoy.example.com');
  });

  it('reads the Prometheus metrics port, off by default, and rejects a bad one', () => {
    expect(loadConfig({ env: fullEnv }).telemetry.metricsPort).toBeUndefined();
    expect(loadConfig({ env: { ...fullEnv, AIVOY_METRICS_PORT: '9464' } }).telemetry.metricsPort).toBe(9464);
    expect(() => loadConfig({ env: { ...fullEnv, AIVOY_METRICS_PORT: '70000' } })).toThrow(/metricsPort/);
  });

  it('reports every problem at once', () => {
    let err: unknown;
    try {
      loadConfig({ env: { NODE_ENV: 'production' } });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConfigError);
    const issues = (err as ConfigError).issues.join('\n');
    expect(issues).toContain('DATABASE_URL is required');
    expect(issues).toContain('AIVOY_MASTER_KEY is required');
    expect(issues).toContain('CLERK_SECRET_KEY is required');
    expect(issues).toContain('NEXT_PUBLIC_APP_URL is required');
  });

  it('rejects a master key that is not 32 bytes', () => {
    const short = Buffer.alloc(16).toString('base64');
    expect(() => loadConfig({ env: { ...fullEnv, AIVOY_MASTER_KEY: short } })).toThrow(/exactly 32 bytes/);
  });

  it('accepts previous master keys for rotation and validates each', () => {
    const prev = Buffer.alloc(32, 8).toString('base64');
    expect(loadConfig({ env: fullEnv }).secrets.previousMasterKeys).toEqual([]);
    expect(loadConfig({ env: { ...fullEnv, AIVOY_MASTER_KEYS_PREVIOUS: ` ${prev}, ${KEY} ` } }).secrets.previousMasterKeys).toEqual([prev, KEY]);
    expect(() => loadConfig({ env: { ...fullEnv, AIVOY_MASTER_KEYS_PREVIOUS: `${prev},short` } })).toThrow(/AIVOY_MASTER_KEYS_PREVIOUS/);
  });

  it('allows the dev auth provider without Clerk keys outside production only', () => {
    const { CLERK_SECRET_KEY: _s, NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: _p, ...noClerk } = fullEnv;
    const dev = loadConfig({ env: { ...noClerk, NODE_ENV: 'development', AIVOY_AUTH_PROVIDER: 'dev' } });
    expect(dev.auth.provider).toBe('dev');
    expect(() => loadConfig({ env: { ...noClerk, AIVOY_AUTH_PROVIDER: 'dev' } })).toThrow(/refused when NODE_ENV=production/);
    expect(() => loadConfig({ env: { ...fullEnv, AIVOY_AUTH_PROVIDER: 'okta' } })).toThrow(/must be 'aivoy', 'clerk' or 'dev'/);
    expect(loadConfig({ env: fullEnv }).auth.provider).toBe('clerk');
  });

  it('rejects non-postgres database URLs', () => {
    expect(() => loadConfig({ env: { ...fullEnv, DATABASE_URL: 'mysql://x@y/z' } })).toThrow(/postgres:\/\//);
  });

  it('database scope needs only the database URL', () => {
    const c = loadConfig({ scope: 'database', env: { DATABASE_URL: 'postgres://a@localhost/b' } });
    expect(c.database.url).toBe('postgres://a@localhost/b');
    expect('auth' in c).toBe(false);
  });

  it('secrets scope needs the database and master key but no auth provider', () => {
    const c = loadConfig({ env: { DATABASE_URL: fullEnv.DATABASE_URL, AIVOY_MASTER_KEY: KEY }, scope: 'secrets' });
    expect(c.secrets.masterKey).toBe(KEY);
    expect(() => loadConfig({ env: { DATABASE_URL: fullEnv.DATABASE_URL }, scope: 'secrets' })).toThrow(/AIVOY_MASTER_KEY/);
  });

  it('treats empty strings as unset so defaults apply', () => {
    const c = loadConfig({ env: { ...fullEnv, LOG_LEVEL: '', OTEL_EXPORTER_OTLP_ENDPOINT: '', REDIS_URL: '' } });
    expect(c.telemetry.logLevel).toBe('info');
    expect(c.telemetry.otlpEndpoint).toBeUndefined();
    expect(c.redis).toBeUndefined();
  });

  it('returns a frozen object', () => {
    const c = loadConfig({ env: fullEnv });
    expect(Object.isFrozen(c)).toBe(true);
    expect(Object.isFrozen(c.database)).toBe(true);
  });
});

describe('describeConfig', () => {
  it('never prints secrets', () => {
    const c = loadConfig({ env: { ...fullEnv, REDIS_URL: 'redis://:redispass@cache:6379' } });
    const report = describeConfig(c).join('\n');
    expect(report).not.toContain('dbpass');
    expect(report).not.toContain('redispass');
    expect(report).not.toContain(KEY);
    expect(report).not.toContain('sk_test_x');
    expect(report).toContain('database: postgres://aivoy:***@db.example.com:5432/aivoy (remote, ssl=auto)');
    expect(report).toContain('cache: redis');
  });
});

describe('helpers', () => {
  it('detects local database hosts', () => {
    expect(isLocalDatabaseUrl('postgres://a@localhost:5433/b')).toBe(true);
    expect(isLocalDatabaseUrl('postgres://a@postgres:5432/b')).toBe(true);
    expect(isLocalDatabaseUrl('postgres://a@ep-x.neon.tech/b')).toBe(false);
    expect(isLocalDatabaseUrl('postgres://a@mylocalhost.com/b')).toBe(false);
  });

  it('redacts passwords', () => {
    expect(redactUrl('postgres://u:p@h/d')).toBe('postgres://u:***@h/d');
    expect(redactUrl('not a url')).toBe('<malformed url>');
  });
});

describe('loadEnvFiles', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('loads .env.local before .env and never overwrites existing values', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aivoy-env-'));
    writeFileSync(join(dir, '.env'), 'AIVOY_T_A=from-env\nAIVOY_T_B=from-env\nAIVOY_T_C=from-env\n');
    writeFileSync(join(dir, '.env.local'), 'AIVOY_T_A=from-local\n');
    process.env.NODE_ENV = 'development';
    process.env.AIVOY_T_C = 'preset';
    const loaded = loadEnvFiles(dir);
    expect(loaded.map((f) => f.slice(dir.length + 1))).toEqual(['.env.local', '.env']);
    expect(process.env.AIVOY_T_A).toBe('from-local');
    expect(process.env.AIVOY_T_B).toBe('from-env');
    expect(process.env.AIVOY_T_C).toBe('preset');
  });
});

describe('runtime scope', () => {
  const runtimeEnv = { DATABASE_URL: fullEnv.DATABASE_URL, AIVOY_MASTER_KEY: KEY };

  it('loads without console auth or a public URL, with runtime defaults', () => {
    const c = loadConfig({ scope: 'runtime', env: runtimeEnv });
    expect(c.runtime).toEqual({
      port: 3040,
      url: 'http://localhost:3040',
      drainTimeoutMs: 25_000,
      maxRunMs: 120_000,
      sessionMaxHours: 24,
      trustProxy: 0,
      webhookAllowPrivate: false,
      limits: { ipPerMinute: 60, sessionPerMinute: 20, messagesPerSession: 200, keySessionsPerMinute: 120, keyPerMinute: 600, orgPerMinute: 1200, orgConcurrentRuns: 100 },
      retention: { conversationDays: 90, runStepsDays: 30 },
    });
    expect(c.redis).toBeUndefined();
    expect('auth' in c).toBe(false);
  });

  it('reads limit, retention and proxy overrides, and rejects nonsense', () => {
    const c = loadConfig({ scope: 'runtime', env: { ...runtimeEnv, AIVOY_LIMIT_IP_PER_MIN: '5', AIVOY_TRUST_PROXY: '1', AIVOY_RUN_STEPS_RETENTION_DAYS: '7' } });
    expect(c.runtime.limits.ipPerMinute).toBe(5);
    expect(c.runtime.trustProxy).toBe(1);
    expect(c.runtime.retention).toEqual({ conversationDays: 90, runStepsDays: 7 });
    expect(() => loadConfig({ scope: 'runtime', env: { ...runtimeEnv, AIVOY_LIMIT_KEY_PER_MIN: '0' } })).toThrow(/runtime\.limits\.keyPerMinute/);
  });

  it('reads overrides and rejects a bad runtime URL', () => {
    const c = loadConfig({ scope: 'runtime', env: { ...runtimeEnv, AIVOY_RUNTIME_PORT: '4000', AIVOY_RUN_MAX_MS: '5000', REDIS_URL: 'redis://cache:6379' } });
    expect(c.runtime).toMatchObject({ port: 4000, maxRunMs: 5000 });
    expect(c.redis).toEqual({ url: 'redis://cache:6379' });
    expect(() => loadConfig({ scope: 'runtime', env: { ...runtimeEnv, AIVOY_RUNTIME_URL: 'not a url' } })).toThrow(/AIVOY_RUNTIME_URL must be a URL/);
  });

  it('still needs the master key: the runtime decrypts provider credentials', () => {
    expect(() => loadConfig({ scope: 'runtime', env: { DATABASE_URL: fullEnv.DATABASE_URL } })).toThrow(/AIVOY_MASTER_KEY is required/);
  });

  it('counts one proxy on Vercel, which replaces X-Forwarded-For, unless told otherwise', () => {
    const hops = (env: Record<string, string>) => loadConfig({ env: { ...fullEnv, ...env } }).runtime.trustProxy;
    expect(hops({})).toBe(0);
    expect(hops({ VERCEL: '1' })).toBe(1);
    expect(hops({ VERCEL: '1', AIVOY_TRUST_PROXY: '2' })).toBe(2);
  });

  it('keeps tool webhooks off private addresses unless told otherwise, and says so at startup', () => {
    expect(loadConfig({ scope: 'runtime', env: runtimeEnv }).runtime.webhookAllowPrivate).toBe(false);
    expect(describeConfig(loadConfig({ scope: 'runtime', env: runtimeEnv })).join('\n')).not.toContain('PRIVATE ADDRESSES');
    const open = loadConfig({ scope: 'runtime', env: { ...runtimeEnv, AIVOY_WEBHOOK_ALLOW_PRIVATE: 'true' } });
    expect(open.runtime.webhookAllowPrivate).toBe(true);
    expect(describeConfig(open).join('\n')).toContain('tool webhooks: PRIVATE ADDRESSES ALLOWED');
  });

  it('gives the console the runtime URL it proxies to', () => {
    expect(loadConfig({ env: { ...fullEnv, AIVOY_RUNTIME_URL: 'http://runtime:3040' } }).runtime.url).toBe('http://runtime:3040');
  });
});

describe('worker scope', () => {
  const env = { DATABASE_URL: fullEnv.DATABASE_URL, AIVOY_MASTER_KEY: fullEnv.AIVOY_MASTER_KEY };
  const s3 = { AIVOY_S3_BUCKET: 'docs', AIVOY_S3_ENDPOINT: 'https://s3.example.com', AIVOY_S3_ACCESS_KEY_ID: 'id', AIVOY_S3_SECRET_ACCESS_KEY: 'shh-secret' };

  it('needs nothing new: files stay in Postgres and private addresses stay blocked', () => {
    const c = loadConfig({ scope: 'worker', env });
    expect(c.worker).toEqual({ port: 3050, concurrency: 4, drainTimeoutMs: 25_000, crawlAllowPrivate: false });
    expect(c.storage.s3).toBeUndefined();
  });

  it('reads S3 settings and refuses a half-finished setup', () => {
    expect(loadConfig({ scope: 'worker', env: { ...env, ...s3 } }).storage.s3).toEqual({ bucket: 'docs', endpoint: 'https://s3.example.com', region: 'us-east-1', accessKeyId: 'id', secretAccessKey: 'shh-secret' });
    expect(() => loadConfig({ scope: 'worker', env: { ...env, AIVOY_S3_BUCKET: 'docs' } })).toThrow(/AIVOY_S3_ENDPOINT is required[\s\S]*AIVOY_S3_SECRET_ACCESS_KEY is required/);
  });

  it('only allows private addresses on an explicit true, and says so at startup without leaking keys', () => {
    expect(loadConfig({ scope: 'worker', env: { ...env, AIVOY_CRAWL_ALLOW_PRIVATE: 'false' } }).worker.crawlAllowPrivate).toBe(false);
    expect(() => loadConfig({ scope: 'worker', env: { ...env, AIVOY_CRAWL_ALLOW_PRIVATE: 'maybe' } })).toThrow(/crawlAllowPrivate/);
    const report = describeConfig(loadConfig({ scope: 'worker', env: { ...env, ...s3, AIVOY_CRAWL_ALLOW_PRIVATE: 'true' } })).join('\n');
    expect(report).toContain('PRIVATE ADDRESSES ALLOWED');
    expect(report).toContain('bucket docs');
    expect(report).not.toContain('shh-secret');
  });
});
