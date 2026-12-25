import { startTelemetry } from '@aivoy/observability/telemetry';
import { getContainer } from './lib/container';

// First call creates the container, so tracing is wired before any request.
// A failed boot (invalid config, a service that cannot start) exits the
// process instead of leaving Next.js serving 500s, so orchestrators restart
// it and the failure is visible.
try {
  await getContainer({ startTelemetry }).start();
} catch (error) {
  console.error(`aivoy console failed to start:\n${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
