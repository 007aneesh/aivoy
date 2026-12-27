import { isTerminal, type RunEvent } from '@aivoy/protocol';
import type { EventBus } from '@aivoy/bus';
import { ACTIVE_STATUSES, type RunStore } from './store';

export interface FollowOptions {
  /** Re-reads the log this often even without a wake-up, in case a notification was lost. */
  pollMs?: number;
  signal?: AbortSignal;
}

/**
 * Streams a run's events after `afterSeq` (the SSE `Last-Event-ID`): replays
 * what is already in `run_steps`, then tails new steps as bus wake-ups
 * arrive. Ends after the terminal `run.completed` event, when the run is no
 * longer active and has nothing left to read, or when `signal` aborts.
 *
 * Subscribing before the first read means no step can fall between the
 * replay and the tail. Works on any instance: Postgres is the source of
 * truth, the bus only says when to look.
 */
export async function* followRun(
  store: RunStore,
  bus: EventBus,
  runId: string,
  afterSeq: number,
  opts: FollowOptions = {},
): AsyncGenerator<{ seq: number; event: RunEvent }> {
  const pollMs = opts.pollMs ?? 2_000;
  let last = afterSeq;
  let wake: (() => void) | null = null;
  let woken = false;
  let graceUsed = false;
  const unsubscribe = bus.subscribe(runId, (m) => {
    if (m.kind !== 'step' || m.seq <= last) return;
    woken = true;
    wake?.();
  });
  const onAbort = () => wake?.();
  opts.signal?.addEventListener('abort', onAbort);

  try {
    while (!opts.signal?.aborted) {
      woken = false;
      const steps = await store.stepsAfter(runId, last);
      for (const step of steps) {
        last = step.seq;
        yield step;
        if (isTerminal(step.event)) return;
      }
      // The grace wait is per quiet spell: a settled run may still be writing more than one batch.
      if (steps.length) graceUsed = false;
      if (!steps.length) {
        const run = await store.getRun(runId);
        if (!run) return;
        // A finished or paused run writes its terminal step just after its row: allow one more wait for it.
        const settled = !(ACTIVE_STATUSES as readonly string[]).includes(run.status) || run.status === 'awaiting_client_tool';
        if (settled) {
          if (graceUsed) return;
          graceUsed = true;
        }
      }
      if (woken) continue;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, pollMs);
        function done() {
          clearTimeout(timer);
          wake = null;
          resolve();
        }
        wake = done;
        if (woken || opts.signal?.aborted) done();
      });
    }
  } finally {
    unsubscribe();
    opts.signal?.removeEventListener('abort', onAbort);
  }
}
