import { describe, expect, it, vi } from 'vitest';

const warn = vi.fn();
let report: unknown;
vi.mock('@/lib/container', () => ({ getContainer: () => ({ health: async () => report, logger: { warn } }) }));

const { GET } = await import('@/app/api/health/route');

describe('GET /api/health', () => {
  it('returns 200 with statuses only when healthy', async () => {
    report = { status: 'ok', checks: { database: { status: 'ok', latencyMs: 2, required: true } } };
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok', checks: { database: 'ok' } });
  });

  it('returns 503 without leaking the error, and logs it', async () => {
    report = {
      status: 'down',
      checks: { database: { status: 'fail', latencyMs: 2000, required: true, error: 'password authentication failed for user "aivoy"' } },
    };
    const res = await GET();
    expect(res.status).toBe(503);
    const body = JSON.stringify(await res.json());
    expect(body).not.toContain('password');
    expect(warn).toHaveBeenCalledWith('health.check_failed', expect.objectContaining({ status: 'down' }));
  });
});
