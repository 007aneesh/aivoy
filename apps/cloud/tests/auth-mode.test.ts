import { afterEach, describe, expect, it, vi } from 'vitest';
import { devAuthEnabled } from '@/lib/auth/mode';

describe('devAuthEnabled', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('is on only for AIVOY_AUTH_PROVIDER=dev outside production', () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('AIVOY_AUTH_PROVIDER', 'dev');
    expect(devAuthEnabled()).toBe(true);
    vi.stubEnv('AIVOY_AUTH_PROVIDER', 'clerk');
    expect(devAuthEnabled()).toBe(false);
  });

  it('is off in production builds even when requested', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('AIVOY_AUTH_PROVIDER', 'dev');
    expect(devAuthEnabled()).toBe(false);
  });
});
