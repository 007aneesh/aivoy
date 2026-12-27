import { createServer, type Server } from 'node:http';
import type { HealthReport } from '@aivoy/container';

/** `/api/live` and `/api/health`, the same paths as the runtime and the console, for container health checks. */
export function createHealthServer(health: () => Promise<HealthReport>): Server {
  return createServer(async (req, res) => {
    const reply = (status: number, body: object) => res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
    if (req.url === '/api/live') return reply(200, { status: 'ok' });
    if (req.url !== '/api/health') return reply(404, { status: 'not_found' });
    const report = await health();
    // Statuses only: error text may name hosts.
    return reply(report.status === 'down' ? 503 : 200, { status: report.status, checks: Object.fromEntries(Object.entries(report.checks).map(([name, c]) => [name, c.status])) });
  });
}
