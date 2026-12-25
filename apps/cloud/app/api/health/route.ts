import { NextResponse } from 'next/server';
import { getContainer } from '@/lib/container';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Readiness: 200 when every required dependency answers, 503 otherwise.
 * Public response carries only statuses; failure details go to the log.
 */
export async function GET() {
  const container = getContainer();
  const report = await container.health();
  const failed = Object.entries(report.checks).filter(([, c]) => c.status === 'fail');
  if (failed.length > 0) {
    container.logger.warn('health.check_failed', {
      status: report.status,
      failed: Object.fromEntries(failed.map(([name, c]) => [name, c.error])),
    });
  }
  return NextResponse.json(
    {
      status: report.status,
      checks: Object.fromEntries(Object.entries(report.checks).map(([name, c]) => [name, c.status])),
    },
    { status: report.status === 'down' ? 503 : 200, headers: { 'Cache-Control': 'no-store' } },
  );
}
