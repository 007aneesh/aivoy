import { z } from 'zod';

const LOCAL_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\]|host\.docker\.internal|postgres)$/;

/** True when a Postgres URL points at a local or compose-internal host. */
export function isLocalDatabaseUrl(url: string): boolean {
  try {
    return LOCAL_HOST_RE.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

const postgresUrl = z
  .string({ required_error: 'DATABASE_URL is required' })
  .url('DATABASE_URL must be a URL')
  .refine((u) => /^postgres(ql)?:\/\//.test(u), 'DATABASE_URL must start with postgres:// or postgresql://');

const masterKey = z
  .string({ required_error: 'AIVOY_MASTER_KEY is required (32 random bytes, base64). Run `pnpm aivoy init` to generate one.' })
  .min(1, 'AIVOY_MASTER_KEY is required (32 random bytes, base64). Run `pnpm aivoy init` to generate one.')
  .refine(
    (k) => Buffer.from(k, 'base64').length === 32,
    'AIVOY_MASTER_KEY must decode from base64 to exactly 32 bytes',
  );

const optionalUrl = z
  .string()
  .url()
  .optional()
  .or(z.literal('').transform(() => undefined));

export const DatabaseSchema = z.object({
  url: postgresUrl,
  poolMax: z.coerce.number().int().positive().max(100).optional(),
  /** `auto` uses TLS for every host that is not local. */
  ssl: z.enum(['auto', 'require', 'disable']).default('auto'),
});

export const TelemetrySchema = z.object({
  serviceName: z.string().min(1).default('aivoy'),
  logLevel: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  /** OTLP/HTTP endpoint. Tracing is off when unset. */
  otlpEndpoint: optionalUrl,
  sampleRatio: z.coerce.number().min(0).max(1).default(1),
  /**
   * Serves Prometheus metrics at `http://<host>:<port>/metrics` when set.
   * Runtime only; keep the port off the public network.
   */
  metricsPort: z.coerce.number().int().min(1).max(65535).optional(),
});

/** Comma-separated list of retired master keys, still accepted for decryption during rotation. */
const previousMasterKeys = z
  .string()
  .optional()
  .transform((v) => (v ? v.split(',').map((k) => k.trim()).filter(Boolean) : []))
  .pipe(
    z.array(
      z.string().refine((k) => Buffer.from(k, 'base64').length === 32, 'each AIVOY_MASTER_KEYS_PREVIOUS entry must decode from base64 to exactly 32 bytes'),
    ),
  );

export const SecretsSchema = z.object({
  provider: z.literal('local').default('local'),
  masterKey,
  previousMasterKeys,
});

const ClerkAuthSchema = z.object({
  provider: z.literal('clerk'),
  clerkSecretKey: z.string({ required_error: 'CLERK_SECRET_KEY is required' }).min(1, 'CLERK_SECRET_KEY is required'),
  clerkPublishableKey: z
    .string({ required_error: 'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY is required' })
    .min(1, 'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY is required'),
});

/** Signs everyone in as one local user. Refused when NODE_ENV=production. */
const DevAuthSchema = z.object({
  provider: z.literal('dev'),
});

const oauthClient = (name: string) =>
  z.object({
    clientId: z.string({ required_error: `AIVOY_${name}_CLIENT_ID is required when AIVOY_${name}_CLIENT_SECRET is set` }),
    clientSecret: z.string({ required_error: `AIVOY_${name}_CLIENT_SECRET is required when AIVOY_${name}_CLIENT_ID is set` }),
  });

/** aivoy's own sign-in (`@aivoy/auth`): accounts and sessions in aivoy's database. */
const OwnAuthSchema = z.object({
  provider: z.literal('aivoy'),
  github: oauthClient('GITHUB').optional(),
  google: oauthClient('GOOGLE').optional(),
  /** Unset: on only when neither GitHub nor Google is set up. See `passwordSignIn`. */
  password: z.enum(['true', 'false'], { errorMap: () => ({ message: 'AIVOY_AUTH_PASSWORD must be true or false' }) }).optional(),
  /** `invite`: a new account needs an open invite link or an address in `signUpEmails`. */
  signUp: z.enum(['open', 'invite'], { errorMap: () => ({ message: "AIVOY_SIGN_UP must be 'open' or 'invite'" }) }).default('open'),
  signUpEmails: z
    .string()
    .default('')
    .transform((v) => v.split(',').map((e) => e.trim().toLowerCase()).filter(Boolean)),
});

export const AuthSchema = z.preprocess(
  (v) => (v && typeof v === 'object' && (v as { provider?: unknown }).provider === undefined ? { ...v, provider: 'clerk' } : v),
  z.discriminatedUnion('provider', [ClerkAuthSchema, OwnAuthSchema, DevAuthSchema], {
    errorMap: (issue, ctx) =>
      issue.code === 'invalid_union_discriminator' ? { message: "AIVOY_AUTH_PROVIDER must be 'aivoy', 'clerk' or 'dev'" } : { message: ctx.defaultError },
  }),
);

export const AppSchema = z.object({
  publicUrl: z.string({ required_error: 'NEXT_PUBLIC_APP_URL is required' }).url('NEXT_PUBLIC_APP_URL must be a URL'),
});

export const RedisSchema = z
  .object({ url: z.string().url('REDIS_URL must be a URL') })
  .optional();

/** Set by the environment as `true`/`false` or `1`/`0`. */
const flag = z
  .enum(['true', 'false', '1', '0'])
  .default('false')
  .transform((v) => v === 'true' || v === '1');

/** The chat runtime (`apps/runtime`, ADR 0001). Every field has a default, so nothing new is required. */
export const RuntimeSchema = z
  .object({
    port: z.coerce.number().int().min(1).max(65535).default(3040),
    /** Where the console reaches the runtime. The console's `/embed/v1/*` routes proxy here. */
    url: z.string().url('AIVOY_RUNTIME_URL must be a URL').default('http://localhost:3040'),
    /** On SIGTERM, how long in-flight runs may finish before they are stopped. */
    drainTimeoutMs: z.coerce.number().int().min(0).default(25_000),
    /** Longest a single run may take before it is stopped. */
    maxRunMs: z.coerce.number().int().min(1_000).default(120_000),
    /** A session can be refreshed until this many hours after it started. */
    sessionMaxHours: z.coerce.number().int().min(1).max(24 * 30).default(24),
    /**
     * How many proxies in front of this service append to `X-Forwarded-For`.
     * The console and the runtime each count their own. 0 (default, 1 on
     * Vercel) ignores the header, which a client could forge.
     */
    trustProxy: z.coerce.number().int().min(0).max(10).default(0),
    /** Lets tool webhooks reach private and loopback addresses. */
    webhookAllowPrivate: flag,
    /** Instance defaults. Keys and organizations override them in the console. */
    limits: z
      .object({
        ipPerMinute: z.coerce.number().int().min(1).default(60),
        sessionPerMinute: z.coerce.number().int().min(1).default(20),
        messagesPerSession: z.coerce.number().int().min(1).default(200),
        keySessionsPerMinute: z.coerce.number().int().min(1).default(120),
        keyPerMinute: z.coerce.number().int().min(1).default(600),
        orgPerMinute: z.coerce.number().int().min(1).default(1200),
        orgConcurrentRuns: z.coerce.number().int().min(1).default(100),
      })
      .default({}),
    retention: z
      .object({
        conversationDays: z.coerce.number().int().min(1).default(90),
        runStepsDays: z.coerce.number().int().min(1).default(30),
      })
      .default({}),
  })
  .default({});

/** Background jobs (`apps/worker`). Every field has a default. */
export const WorkerSchema = z
  .object({
    /** Serves `/api/live` and `/api/health` for the container health check. */
    port: z.coerce.number().int().min(1).max(65535).default(3050),
    /** Overrides `telemetry.metricsPort`, for a runtime and a worker on one machine. */
    metricsPort: z.coerce.number().int().min(1).max(65535).optional(),
    /** Documents ingested at once by one worker process. */
    concurrency: z.coerce.number().int().min(1).max(50).default(4),
    /** On SIGTERM, how long running jobs may finish. An unfinished job is retried by another worker. */
    drainTimeoutMs: z.coerce.number().int().min(0).default(25_000),
    /**
     * Lets the crawler reach private and loopback addresses, for an intranet
     * site. Anyone who can add a website in the console can then read what the
     * worker can reach.
     */
    crawlAllowPrivate: flag,
  })
  .default({});

/** Where uploads go: Postgres, or an S3-compatible bucket when `s3` is set. */
export const StorageSchema = z
  .object({
    s3: z
      .object({
        bucket: z.string({ required_error: 'AIVOY_S3_BUCKET is required to use S3 storage' }).min(1),
        endpoint: z.string({ required_error: 'AIVOY_S3_ENDPOINT is required to use S3 storage' }).url('AIVOY_S3_ENDPOINT must be a URL'),
        region: z.string().min(1).default('us-east-1'),
        accessKeyId: z.string({ required_error: 'AIVOY_S3_ACCESS_KEY_ID is required to use S3 storage' }).min(1),
        secretAccessKey: z.string({ required_error: 'AIVOY_S3_SECRET_ACCESS_KEY is required to use S3 storage' }).min(1),
      })
      .optional(),
  })
  .default({});

const ConfigObject = z.object({
  env: z.enum(['development', 'test', 'production']).default('development'),
  database: DatabaseSchema,
  telemetry: TelemetrySchema,
  secrets: SecretsSchema,
  auth: AuthSchema,
  app: AppSchema,
  redis: RedisSchema,
  runtime: RuntimeSchema,
  worker: WorkerSchema,
  storage: StorageSchema,
});

export const ConfigSchema = ConfigObject.superRefine((c, ctx) => {
  if (c.env === 'production' && c.auth.provider === 'dev') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['auth', 'provider'],
      message: "AIVOY_AUTH_PROVIDER=dev signs everyone in without a password and is refused when NODE_ENV=production",
    });
  }
  if (c.auth.provider === 'aivoy' && !c.auth.github && !c.auth.google && c.auth.password === 'false') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['auth', 'password'],
      message: 'nobody could sign in: AIVOY_AUTH_PASSWORD is false and neither GitHub nor Google is set up',
    });
  }
});

export type Config = z.infer<typeof ConfigSchema>;
export type AuthConfig = z.infer<typeof AuthSchema>;
export type OwnAuthConfig = Extract<AuthConfig, { provider: 'aivoy' }>;

/** Whether people sign in with an email address and a password. */
export function passwordSignIn(auth: OwnAuthConfig): boolean {
  return auth.password === undefined ? !auth.github && !auth.google : auth.password === 'true';
}

export type DatabaseConfig = z.infer<typeof DatabaseSchema>;
export type TelemetryConfig = z.infer<typeof TelemetrySchema>;
export type RuntimeConfig = z.infer<typeof RuntimeSchema>;
export type WorkerConfig = z.infer<typeof WorkerSchema>;
export type StorageConfig = z.infer<typeof StorageSchema>;

/**
 * Scopes let a process validate only what it needs. `migrate` and `doctor`
 * must run before Clerk keys exist, so they load the `database` scope;
 * `secrets rewrap` loads `secrets`.
 */
export const ScopeSchemas = {
  full: ConfigSchema,
  database: ConfigObject.pick({ env: true, database: true, telemetry: true }),
  /** For `aivoy secrets` and `doctor`: the database plus the master keys, no auth provider. */
  secrets: ConfigObject.pick({ env: true, database: true, telemetry: true, secrets: true }),
  /** For `apps/runtime`: no console auth or public URL. */
  runtime: ConfigObject.pick({ env: true, database: true, telemetry: true, secrets: true, redis: true, runtime: true }),
  /** For `apps/worker`: reads credentials and files, serves no chat. */
  worker: ConfigObject.pick({ env: true, database: true, telemetry: true, secrets: true, worker: true, storage: true }),
} as const;

export type Scope = keyof typeof ScopeSchemas;
export type ConfigFor<S extends Scope> = z.infer<(typeof ScopeSchemas)[S]>;
