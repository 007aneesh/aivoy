import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { config as loadDotenv } from 'dotenv';
import type { ZodIssue } from 'zod';
import { ScopeSchemas, type ConfigFor, type Scope } from './schema';

export type Env = Record<string, string | undefined>;

/** Raised when configuration is invalid. Lists every problem, not just the first. */
export class ConfigError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`Invalid aivoy configuration:\n${issues.map((i) => `  - ${i}`).join('\n')}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

/** Maps environment variables onto the nested config shape. Unset values stay undefined so defaults apply. */
export function envToRaw(env: Env): Record<string, unknown> {
  const v = (key: string) => {
    const value = env[key];
    return value === undefined || value === '' ? undefined : value;
  };
  const oauth = (name: string) => {
    const clientId = v(`AIVOY_${name}_CLIENT_ID`);
    const clientSecret = v(`AIVOY_${name}_CLIENT_SECRET`);
    return clientId || clientSecret ? { clientId, clientSecret } : undefined;
  };
  return {
    env: v('NODE_ENV'),
    database: {
      url: v('DATABASE_URL'),
      poolMax: v('DATABASE_POOL_MAX'),
      ssl: v('DATABASE_SSL'),
    },
    telemetry: {
      serviceName: v('OTEL_SERVICE_NAME'),
      logLevel: v('LOG_LEVEL'),
      otlpEndpoint: v('OTEL_EXPORTER_OTLP_ENDPOINT'),
      sampleRatio: v('OTEL_TRACES_SAMPLER_ARG'),
      metricsPort: v('AIVOY_METRICS_PORT'),
    },
    secrets: {
      provider: v('AIVOY_SECRETS_PROVIDER'),
      masterKey: v('AIVOY_MASTER_KEY'),
      previousMasterKeys: v('AIVOY_MASTER_KEYS_PREVIOUS'),
    },
    auth: {
      provider: v('AIVOY_AUTH_PROVIDER'),
      clerkSecretKey: v('CLERK_SECRET_KEY'),
      clerkPublishableKey: v('NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY'),
      github: oauth('GITHUB'),
      google: oauth('GOOGLE'),
      password: v('AIVOY_AUTH_PASSWORD'),
      signUp: v('AIVOY_SIGN_UP'),
      signUpEmails: v('AIVOY_SIGN_UP_EMAILS'),
    },
    app: {
      publicUrl: v('NEXT_PUBLIC_APP_URL'),
    },
    redis: v('REDIS_URL') ? { url: v('REDIS_URL') } : undefined,
    runtime: {
      port: v('AIVOY_RUNTIME_PORT'),
      url: v('AIVOY_RUNTIME_URL'),
      drainTimeoutMs: v('AIVOY_RUNTIME_DRAIN_MS'),
      maxRunMs: v('AIVOY_RUN_MAX_MS'),
      sessionMaxHours: v('AIVOY_SESSION_MAX_HOURS'),
      // Vercel replaces X-Forwarded-For with the visitor's address, so exactly one entry can be trusted.
      trustProxy: v('AIVOY_TRUST_PROXY') ?? (v('VERCEL') ? '1' : undefined),
      webhookAllowPrivate: v('AIVOY_WEBHOOK_ALLOW_PRIVATE'),
      limits: {
        ipPerMinute: v('AIVOY_LIMIT_IP_PER_MIN'),
        sessionPerMinute: v('AIVOY_LIMIT_SESSION_PER_MIN'),
        messagesPerSession: v('AIVOY_LIMIT_MESSAGES_PER_SESSION'),
        keySessionsPerMinute: v('AIVOY_LIMIT_KEY_SESSIONS_PER_MIN'),
        keyPerMinute: v('AIVOY_LIMIT_KEY_PER_MIN'),
        orgPerMinute: v('AIVOY_LIMIT_ORG_PER_MIN'),
        orgConcurrentRuns: v('AIVOY_LIMIT_ORG_CONCURRENT_RUNS'),
      },
      retention: {
        conversationDays: v('AIVOY_CONVERSATION_RETENTION_DAYS'),
        runStepsDays: v('AIVOY_RUN_STEPS_RETENTION_DAYS'),
      },
    },
    worker: {
      port: v('AIVOY_WORKER_PORT'),
      metricsPort: v('AIVOY_WORKER_METRICS_PORT'),
      concurrency: v('AIVOY_WORKER_CONCURRENCY'),
      drainTimeoutMs: v('AIVOY_WORKER_DRAIN_MS'),
      crawlAllowPrivate: v('AIVOY_CRAWL_ALLOW_PRIVATE'),
    },
    storage: {
      // Any S3 variable turns S3 on, so a half-finished setup fails at startup instead of silently using Postgres.
      s3: ['AIVOY_S3_BUCKET', 'AIVOY_S3_ENDPOINT', 'AIVOY_S3_ACCESS_KEY_ID', 'AIVOY_S3_SECRET_ACCESS_KEY'].some(v)
        ? {
            bucket: v('AIVOY_S3_BUCKET'),
            endpoint: v('AIVOY_S3_ENDPOINT'),
            region: v('AIVOY_S3_REGION'),
            accessKeyId: v('AIVOY_S3_ACCESS_KEY_ID'),
            secretAccessKey: v('AIVOY_S3_SECRET_ACCESS_KEY'),
          }
        : undefined,
    },
  };
}

function formatIssue(issue: ZodIssue): string {
  const path = issue.path.join('.');
  return path ? `${path}: ${issue.message}` : issue.message;
}

export interface LoadConfigOptions<S extends Scope> {
  /** Defaults to `process.env`. */
  env?: Env;
  /** Which part of the config to validate. Defaults to `full`. */
  scope?: S;
}

/**
 * Validates configuration once and returns a frozen object. Throws
 * {@link ConfigError} listing every problem when anything is missing or wrong.
 */
export function loadConfig<S extends Scope = 'full'>(opts: LoadConfigOptions<S> = {}): Readonly<ConfigFor<S>> {
  const scope = (opts.scope ?? 'full') as S;
  const schema = ScopeSchemas[scope];
  const result = schema.safeParse(envToRaw(opts.env ?? process.env));
  if (!result.success) {
    throw new ConfigError(result.error.issues.map(formatIssue));
  }
  return deepFreeze(result.data) as Readonly<ConfigFor<S>>;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/** Walks up from `start` to the directory holding `pnpm-workspace.yaml`. */
export function findRepoRoot(start: string = process.cwd()): string | null {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Loads `.env` files into `process.env` without overwriting values that are
 * already set. Order, most specific first: `.env.{NODE_ENV}.local`,
 * `.env.local`, `.env.{NODE_ENV}`, `.env`. Returns the files that existed.
 */
export function loadEnvFiles(dir: string = findRepoRoot() ?? process.cwd()): string[] {
  const mode = process.env.NODE_ENV ?? 'development';
  const candidates = [`.env.${mode}.local`, mode === 'test' ? null : '.env.local', `.env.${mode}`, '.env']
    .filter((f): f is string => f !== null)
    .map((f) => join(dir, f));
  const loaded: string[] = [];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    loadDotenv({ path: file, override: false });
    loaded.push(file);
  }
  return loaded;
}
