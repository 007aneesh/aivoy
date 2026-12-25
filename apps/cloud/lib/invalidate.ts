import 'server-only';
import { createInvalidationPublisher, INVALIDATION_TYPES, type InvalidationTarget } from '@aivoy/bus';
import { lazyMeter } from '@aivoy/observability/metrics';
import { getContainer } from '@/lib/container';

const failed = lazyMeter('aivoy.console').createCounter('aivoy.cache.invalidation_failed', { description: 'Cache invalidations the console could not publish' });
const holder = globalThis as unknown as { __aivoyInvalidator?: ReturnType<typeof createInvalidationPublisher> };

/**
 * Reports a zero per target type. An alert on `increase()` misses a count
 * whose first sample is already 1. Call it once telemetry runs.
 */
export function announceInvalidationMetrics(): void {
  for (const type of INVALIDATION_TYPES) failed.add(0, { type });
}

/**
 * Tells every runtime instance to drop its cached copy of what a console
 * action just changed (M3b). Call it after the change commits. A failure is
 * logged, not thrown: the change is saved, and runtime caches expire on
 * their own within 30 s (5 minutes for credentials).
 */
export async function invalidate(...targets: InvalidationTarget[]): Promise<void> {
  const { config, database, logger } = getContainer();
  holder.__aivoyInvalidator ??= createInvalidationPublisher(config.redis?.url ?? null, database);
  for (const target of targets) {
    try {
      await holder.__aivoyInvalidator.invalidate(target);
    } catch (error) {
      failed.add(1, { type: target.type });
      logger.warn('cache.invalidation_failed', { target: `${target.type}:${target.id}`, error: error instanceof Error ? error.message : String(error) });
    }
  }
}
