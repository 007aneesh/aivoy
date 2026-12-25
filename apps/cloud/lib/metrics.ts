import type { InvalidationTarget } from '@aivoy/bus';
import { lazyMeter } from '@aivoy/observability/metrics';

export const invalidationFailed = lazyMeter('aivoy.console').createCounter('aivoy.cache.invalidation_failed', { description: 'Cache invalidations the console could not publish' });

const TARGETS: Record<InvalidationTarget['type'], true> = { key: true, org: true, env: true, cred: true, ikey: true };

/**
 * Reports zeros once telemetry runs. Prometheus `increase()` misses a count
 * whose first sample is already 1, so the first failure would raise no alert.
 */
export function announceConsoleMetrics(): void {
  for (const type of Object.keys(TARGETS)) invalidationFailed.add(0, { type });
}
