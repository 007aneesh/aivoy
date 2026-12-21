import { MemoryBus } from '@aivoy/bus';
import type { RunEvent } from '@aivoy/protocol';
import { describe, expect, it } from 'vitest';
import { followRun } from './follow';
import type { RunStore } from './store';

/**
 * A run whose row already says `completed` while its writer still has two
 * batches to write: deltas, then `run.completed`. The follower must wait for
 * both rather than end after the first.
 */
function finishingRun() {
  const steps: { seq: number; event: RunEvent }[] = [];
  const store = {
    async stepsAfter(_runId: string, after: number) {
      return steps.filter((s) => s.seq > after);
    },
    async getRun() {
      return { status: 'completed' };
    },
  } as unknown as RunStore;
  return { steps, store };
}

describe('followRun', () => {
  it('waits for a settled run that writes its last steps in more than one batch', async () => {
    const bus = new MemoryBus();
    const { steps, store } = finishingRun();
    steps.push({ seq: 1, event: { type: 'run.started', runId: 'r', conversationId: null } });
    const got: string[] = [];
    const follower = (async () => {
      for await (const s of followRun(store, bus, 'r', 0, { pollMs: 50 })) got.push(s.event.type);
    })();

    // t=0 reads step 1; t=50 finds nothing on a settled run and starts its grace wait.
    // t=80 the first batch arrives; t=130 the follower polls again and finds nothing new.
    // t=160 the terminal batch arrives: only a follower that got a fresh grace wait at t=130 sees it.
    await new Promise((r) => setTimeout(r, 80));
    steps.push({ seq: 2, event: { type: 'message.delta', text: 'hi' } });
    await bus.publish({ runId: 'r', kind: 'step', seq: 2 });
    await new Promise((r) => setTimeout(r, 80));
    steps.push({ seq: 3, event: { type: 'run.completed', reason: 'stop', usage: { inputTokens: 1, outputTokens: 1 } } });
    await bus.publish({ runId: 'r', kind: 'step', seq: 3 });

    await follower;
    expect(got).toEqual(['run.started', 'message.delta', 'run.completed']);
  });

  it('ends a settled run that writes nothing more after one quiet poll', async () => {
    const bus = new MemoryBus();
    const { steps, store } = finishingRun();
    steps.push({ seq: 1, event: { type: 'run.started', runId: 'r', conversationId: null } });
    const started = Date.now();
    const got: string[] = [];
    for await (const s of followRun(store, bus, 'r', 0, { pollMs: 30 })) got.push(s.event.type);
    expect(got).toEqual(['run.started']);
    expect(Date.now() - started).toBeLessThan(500);
  });
});
