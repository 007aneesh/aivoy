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
});

export const SecretsSchema = z.object({
  provider: z.literal('local').default('local'),
  masterKey,
});

export const AuthSchema = z.object({
  provider: z.literal('clerk').default('clerk'),
  clerkSecretKey: z.string({ required_error: 'CLERK_SECRET_KEY is required' }).min(1, 'CLERK_SECRET_KEY is required'),
  clerkPublishableKey: z
    .string({ required_error: 'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY is required' })
    .min(1, 'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY is required'),
});

export const AppSchema = z.object({
  publicUrl: z.string({ required_error: 'NEXT_PUBLIC_APP_URL is required' }).url('NEXT_PUBLIC_APP_URL must be a URL'),
});

export const RedisSchema = z
  .object({ url: z.string().url('REDIS_URL must be a URL') })
  .optional();

export const ConfigSchema = z.object({
  env: z.enum(['development', 'test', 'production']).default('development'),
  database: DatabaseSchema,
  telemetry: TelemetrySchema,
  secrets: SecretsSchema,
  auth: AuthSchema,
  app: AppSchema,
  redis: RedisSchema,
});

export type Config = z.infer<typeof ConfigSchema>;
export type DatabaseConfig = z.infer<typeof DatabaseSchema>;
export type TelemetryConfig = z.infer<typeof TelemetrySchema>;

/**
 * Scopes let a process validate only what it needs. `migrate` and `doctor`
 * must run before Clerk keys exist, so they load the `database` scope.
 */
export const ScopeSchemas = {
  full: ConfigSchema,
  database: ConfigSchema.pick({ env: true, database: true, telemetry: true }),
} as const;

export type Scope = keyof typeof ScopeSchemas;
export type ConfigFor<S extends Scope> = z.infer<(typeof ScopeSchemas)[S]>;
