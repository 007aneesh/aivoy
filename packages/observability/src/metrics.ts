import { metrics, type Attributes, type Context, type Counter, type Histogram, type Meter, type MeterProvider, type MetricOptions, type UpDownCounter } from '@opentelemetry/api';

/**
 * A meter whose instruments follow the global meter provider.
 *
 * The OpenTelemetry metrics API has no proxy provider (tracing does): a
 * meter taken from `metrics.getMeter()` before `startTelemetry` registers the
 * real provider stays a no-op for the life of the process. Instruments are
 * created at module load, before telemetry starts, so they come from here:
 * each one re-resolves when the global provider changes, and costs one
 * identity check per recording otherwise.
 */
export function lazyMeter(name: string) {
  let provider: MeterProvider | null = null;
  let meter: Meter | null = null;
  const current = (): Meter => {
    const p = metrics.getMeterProvider();
    if (p !== provider || !meter) {
      provider = p;
      meter = p.getMeter(name);
    }
    return meter;
  };
  const lazy = <T>(create: (m: Meter) => T): (() => T) => {
    let at: Meter | null = null;
    let instrument: T | null = null;
    return () => {
      const m = current();
      if (m !== at || instrument === null) {
        at = m;
        instrument = create(m);
      }
      return instrument;
    };
  };

  return {
    createCounter(instrument: string, options?: MetricOptions): Counter {
      const get = lazy((m) => m.createCounter(instrument, options));
      return { add: (value: number, attributes?: Attributes, context?: Context) => get().add(value, attributes, context) };
    },
    createHistogram(instrument: string, options?: MetricOptions): Histogram {
      const get = lazy((m) => m.createHistogram(instrument, options));
      return { record: (value: number, attributes?: Attributes, context?: Context) => get().record(value, attributes, context) };
    },
    createUpDownCounter(instrument: string, options?: MetricOptions): UpDownCounter {
      const get = lazy((m) => m.createUpDownCounter(instrument, options));
      return { add: (value: number, attributes?: Attributes, context?: Context) => get().add(value, attributes, context) };
    },
  };
}
