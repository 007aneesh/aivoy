import type { TelemetryConfig } from '@aivoy/config';

export interface Telemetry {
  enabled: boolean;
  shutdown(): Promise<void>;
}

const disabled: Telemetry = { enabled: false, shutdown: async () => {} };

/**
 * Starts OpenTelemetry tracing with an OTLP/HTTP exporter when
 * `otlpEndpoint` is set. Does nothing otherwise. The SDK is imported lazily,
 * so processes without tracing never load it.
 *
 * Call once per process, as early as possible (Next.js: `instrumentation.ts`).
 */
export async function startTelemetry(config: TelemetryConfig, attributes: Record<string, string> = {}): Promise<Telemetry> {
  if (!config.otlpEndpoint) return disabled;

  const [{ NodeSDK }, { OTLPTraceExporter }, { Resource }, { TraceIdRatioBasedSampler, ParentBasedSampler }, semconv] =
    await Promise.all([
      import('@opentelemetry/sdk-node'),
      import('@opentelemetry/exporter-trace-otlp-http'),
      import('@opentelemetry/resources'),
      import('@opentelemetry/sdk-trace-base'),
      import('@opentelemetry/semantic-conventions'),
    ]);

  const endpoint = config.otlpEndpoint.replace(/\/$/, '');
  const sdk = new NodeSDK({
    resource: new Resource({
      [semconv.ATTR_SERVICE_NAME]: config.serviceName,
      ...attributes,
    }),
    traceExporter: new OTLPTraceExporter({ url: `${endpoint}/v1/traces` }),
    sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(config.sampleRatio) }),
  });
  sdk.start();

  return {
    enabled: true,
    shutdown: () => sdk.shutdown(),
  };
}
