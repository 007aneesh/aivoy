import { describe, expect, it } from 'vitest';
import { ClientToolDef, ClientToolResultsRequest, RunEvent, SendMessageRequest, isTerminal, parseSse, sseFrame, type RunEvent as RunEventT } from './index';

describe('SSE framing', () => {
  const events: RunEventT[] = [
    { type: 'run.started', runId: 'r1', conversationId: 'c1' },
    { type: 'message.delta', text: 'line one\nline two' },
    { type: 'run.completed', reason: 'stop', usage: { inputTokens: 3, outputTokens: 4 } },
  ];

  it('round-trips events with ids, including text containing newlines', () => {
    const wire = events.map((e, i) => sseFrame(i + 1, e)).join('');
    const { events: parsed, rest } = parseSse(wire);
    expect(rest).toBe('');
    expect(parsed).toEqual(events.map((event, i) => ({ id: i + 1, event })));
  });

  it('keeps a partial frame for the next chunk and skips keep-alive comments', () => {
    const wire = `: keep-alive\n\n${sseFrame(1, events[0]!)}${sseFrame(2, events[1]!).slice(0, 10)}`;
    const { events: parsed, rest } = parseSse(wire);
    expect(parsed.map((p) => p.id)).toEqual([1]);
    expect(rest).toBe(sseFrame(2, events[1]!).slice(0, 10));
  });

  it('marks run.completed as terminal', () => {
    expect(events.map(isTerminal)).toEqual([false, false, true]);
  });

  it('rejects unknown event types', () => {
    expect(RunEvent.safeParse({ type: 'message.created' }).success).toBe(false);
  });

  it('throws on an unknown event by default, and skips it in lenient mode', () => {
    const unknown = `id: 2\nevent: run.thinking\ndata: {"type":"run.thinking"}\n\n`;
    const garbage = `id: 3\ndata: {not json\n\n`;
    const wire = sseFrame(1, events[0]!) + unknown + garbage + sseFrame(4, events[2]!);
    expect(() => parseSse(wire)).toThrow();
    const lenient = parseSse(wire, { lenient: true });
    expect(lenient.events.map((e) => e.id)).toEqual([1, 4]);
    expect(lenient.skipped).toBe(2);
  });
});

describe('requests', () => {
  it('defaults clientTools and rejects empty text', () => {
    expect(SendMessageRequest.parse({ text: 'hi' })).toEqual({ text: 'hi', clientTools: [] });
    expect(SendMessageRequest.safeParse({ text: '' }).success).toBe(false);
  });

  it('accepts only tool names providers accept', () => {
    expect(ClientToolDef.safeParse({ name: 'get_location' }).success).toBe(true);
    expect(ClientToolDef.safeParse({ name: 'get location' }).success).toBe(false);
  });
});

describe('lists in requests', () => {
  const junk = Array<number>(50_000).fill(1);

  it('refuses a long list without checking its items', () => {
    for (const [schema, body] of [
      [SendMessageRequest, { text: 'hi', clientTools: junk }],
      [ClientToolResultsRequest, { results: junk }],
    ] as const) {
      const { error } = schema.safeParse(body);
      expect(error!.issues.map((i) => i.code)).toEqual(['too_big']);
    }
  });

  it('still checks the items of a list that fits', () => {
    expect(SendMessageRequest.parse({ text: 'hi' }).clientTools).toEqual([]);
    expect(SendMessageRequest.parse({ text: 'hi', clientTools: [{ name: 'locate' }] }).clientTools).toEqual([{ name: 'locate', description: '', parameters: {} }]);
    expect(SendMessageRequest.safeParse({ text: 'hi', clientTools: [{ name: 'no spaces' }] }).error!.issues[0]!.path).toEqual(['clientTools', 0, 'name']);
    expect(ClientToolResultsRequest.safeParse({ results: [] }).success).toBe(false);
  });
});
