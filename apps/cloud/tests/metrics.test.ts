import { InMemoryMetricExporter, MeterProvider, PeriodicExportingMetricReader, AggregationTemporality, type DataPoint } from '@opentelemetry/sdk-metrics';
import { metrics } from '@opentelemetry/api';
import { expect, it, vi } from 'vitest';

const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
const provider = new MeterProvider({ readers: [new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 })] });
// Telemetry starts with the container, as in the real boot: a zero reported before that is lost.
vi.mock('@/lib/container', () => ({ getContainer: () => ({ start: async () => void metrics.setGlobalMeterProvider(provider) }) }));

it('reports zero failed invalidations of every kind at boot, so the first failure raises an alert', async () => {
  await import('../instrumentation-node');
  await provider.forceFlush();
  const points = exporter.getMetrics().flatMap((r) => r.scopeMetrics.flatMap((s) => s.metrics)).filter((m) => m.descriptor.name === 'aivoy.cache.invalidation_failed').flatMap((m) => m.dataPoints as DataPoint<number>[]);
  expect(points.map((p) => [p.attributes.type, p.value]).sort()).toEqual([['cred', 0], ['env', 0], ['ikey', 0], ['key', 0], ['org', 0]]);
});
