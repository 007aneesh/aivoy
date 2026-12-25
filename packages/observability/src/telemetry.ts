import type { TelemetryConfig } from '@aivoy/config';
import type { MetricReader } from '@opentelemetry/sdk-metrics';

export interface Telemetry {
  enabled: boolean;
  shutdown(): Promise<void>;
}

const disabled: Telemetry = { enabled: false, shutdown: async () => {} };

/** How often metrics are pushed over OTLP. Prometheus pulls on its own schedule. */
const OTLP_METRICS_INTERVAL_MS = 15_000;

/**
 * Starts OpenTelemetry. With `otlpEndpoint` set it exports traces and pushes
 * metrics over OTLP/HTTP; with `metricsPort` set it serves Prometheus metrics
 * at `/metrics` on that port. Does nothing when neither is set. The SDK is
 * imported lazily, so processes without telemetry never load it.
 *
 * Instruments must come from `lazyMeter` (./metrics): a meter taken from the
 * API before this runs never reports.
 *
 * Call once per process, as early as possible (Next.js: `instrumentation.ts`).
 */
export async function startTelemetry(config: TelemetryConfig, attributes: Record<string, string> = {}): Promise<Telemetry> {
  if (!config.otlpEndpoint && !config.metricsPort) return disabled;

  const [{ Resource }, semconv, api] = await Promise.all([
    import('@opentelemetry/resources'),
    import('@opentelemetry/semantic-conventions'),
    import('@opentelemetry/api'),
  ]);
  const resource = new Resource({ [semconv.ATTR_SERVICE_NAME]: config.serviceName, ...attributes });
  const stops: (() => Promise<void>)[] = [];
  const endpoint = config.otlpEndpoint?.replace(/\/$/, '');

  if (endpoint) {
    const [{ NodeSDK }, { OTLPTraceExporter }, { TraceIdRatioBasedSampler, ParentBasedSampler }] = await Promise.all([
      import('@opentelemetry/sdk-node'),
      import('@opentelemetry/exporter-trace-otlp-http'),
      import('@opentelemetry/sdk-trace-base'),
    ]);
    const sdk = new NodeSDK({
      resource,
      traceExporter: new OTLPTraceExporter({ url: `${endpoint}/v1/traces` }),
      sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(config.sampleRatio) }),
    });
    sdk.start();
    stops.push(() => sdk.shutdown());
  }

  const { MeterProvider, PeriodicExportingMetricReader } = await import('@opentelemetry/sdk-metrics');
  const readers: MetricReader[] = [];
  if (config.metricsPort) {
    const { PrometheusExporter } = await import('@opentelemetry/exporter-prometheus');
    const exporter = new PrometheusExporter({ port: config.metricsPort, preventServerStart: true });
    await exporter.startServer();
    readers.push(exporter);
  }
  if (endpoint) {
    const { OTLPMetricExporter } = await import('@opentelemetry/exporter-metrics-otlp-http');
    readers.push(new PeriodicExportingMetricReader({ exporter: new OTLPMetricExporter({ url: `${endpoint}/v1/metrics` }), exportIntervalMillis: OTLP_METRICS_INTERVAL_MS }));
  }
  const meterProvider = new MeterProvider({ resource, readers });
  api.metrics.setGlobalMeterProvider(meterProvider);
  stops.push(async () => {
    await meterProvider.shutdown();
    api.metrics.disable();
  });

  return {
    enabled: true,
    shutdown: async () => {
      await Promise.allSettled(stops.map((stop) => stop()));
    },
  };
}
