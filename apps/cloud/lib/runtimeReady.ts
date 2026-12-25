import 'server-only';
import { lazyMeter } from '@aivoy/observability/metrics';
import { getContainer } from '@/lib/container';

/** A sleeping host may hold the request until the service is up. Callers ask again, so do not wait for that. */
const PROBE_TIMEOUT_MS = 8_000;
const KEEP_AWAKE_EVERY_MS = 60_000;

const probes = lazyMeter('aivoy.console').createCounter('aivoy.runtime.probe', { description: 'Times the console asked whether the chat runtime is up, by outcome' });
let inFlight: Promise<boolean> | null = null;
let readyAt = 0;

/** Reports a zero per outcome, as `announceInvalidationMetrics` does. Call it once telemetry runs. */
export function announceRuntimeProbeMetrics(): void {
  for (const outcome of ['ready', 'waiting']) probes.add(0, { outcome });
}

async function probe(): Promise<boolean> {
  const { config, logger } = getContainer();
  const url = new URL('/api/live', config.runtime.url);
  let ready = false;
  let reason: string;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), redirect: 'manual', cache: 'no-store' });
    // A host's own "starting up" page can answer 200, so the runtime's own body decides.
    ready = res.ok && ((await res.json().catch(() => null)) as { status?: string } | null)?.status === 'ok';
    reason = `status ${res.status}`;
  } catch (error) {
    reason = error instanceof Error ? error.message : String(error);
  }
  probes.add(1, { outcome: ready ? 'ready' : 'waiting' });
  if (ready) readyAt = Date.now();
  else logger.warn('runtime.not_ready', { runtimeUrl: url.origin, reason });
  return ready;
}

/**
 * Whether the chat runtime answers. Asking also wakes it on hosts that stop
 * idle services (Render's free plan). Concurrent callers share one request.
 */
export function runtimeReady(): Promise<boolean> {
  inFlight ??= probe().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/**
 * Wakes the runtime service, and with it a worker in the same container, for
 * queued knowledge jobs. Asks at most once a minute while it is up.
 */
export async function keepRuntimeAwake(): Promise<void> {
  if (Date.now() - readyAt < KEEP_AWAKE_EVERY_MS) return;
  await runtimeReady();
}
