import { startTelemetry } from '@aivoy/observability/telemetry';
import { announceSignInMetrics } from './lib/auth/metrics';
import { getContainer } from './lib/container';
import { announceInvalidationMetrics } from './lib/invalidate';
import { announceClientAddressMetrics } from './lib/runtimeProxy';
import { announceRuntimeProbeMetrics } from './lib/runtimeReady';

// First call creates the container, so tracing is wired before any request.
// A failed boot (invalid config, a service that cannot start) exits the
// process instead of leaving Next.js serving 500s, so orchestrators restart
// it and the failure is visible.
try {
  // The console pushes metrics over OTLP only. AIVOY_METRICS_PORT is the
  // runtime's: in the all-in-one image both read the same environment, and
  // two processes cannot serve the same port.
  await getContainer({ startTelemetry: (config, attributes) => startTelemetry({ ...config, metricsPort: undefined }, attributes) }).start();
  announceInvalidationMetrics();
  announceRuntimeProbeMetrics();
  announceClientAddressMetrics();
  announceSignInMetrics();
} catch (error) {
  console.error(`aivoy console failed to start:\n${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
