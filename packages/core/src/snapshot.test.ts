import { describe, expect, it } from 'vitest';
import { buildSnapshot, diffSnapshots, parseSnapshot, snapshotsEqual, type DraftInput } from './snapshot';

const draft = (over: Partial<DraftInput> = {}): DraftInput => ({
  assistant: {
    name: 'Helper',
    avatarUrl: null,
    greeting: 'Hi',
    suggestedPrompts: ['Track my order'],
    systemPrompt: 'Be brief.',
    theme: { primary: '#000' },
    enabledClientTools: ['navigate'],
  },
  credential: { id: 'cred_1', provider: 'openai', model: 'gpt-4o-mini', baseUrl: null },
  tools: [
    { id: 't2', name: 'search', description: 'Search', inputSchema: { type: 'object' }, webhookUrl: 'https://x/s', renderAs: null, enabled: true },
    { id: 't1', name: 'lookup', description: 'Lookup', inputSchema: { type: 'object' }, webhookUrl: 'https://x/l', renderAs: 'card', enabled: true },
    { id: 't3', name: 'off', description: 'Off', inputSchema: {}, webhookUrl: 'https://x/o', renderAs: null, enabled: false },
  ],
  ...over,
});

describe('buildSnapshot', () => {
  it('includes only enabled tools, sorted by name, and no secrets', () => {
    const s = buildSnapshot(draft());
    expect(s.tools.map((t) => t.name)).toEqual(['lookup', 'search']);
    expect(s.model).toEqual({ credentialId: 'cred_1', provider: 'openai', model: 'gpt-4o-mini', baseUrl: null });
    expect(JSON.stringify(s)).not.toMatch(/apiKey|ciphertext/i);
    expect(s.schemaVersion).toBe(1);
  });

  it('uses defaults when there is no assistant row or credential', () => {
    const s = buildSnapshot(draft({ assistant: null, credential: null, tools: [] }));
    expect(s.persona.name).toBe('Ask Aivoy');
    expect(s.persona.suggestedPrompts).toEqual([]);
    expect(s.model).toBeNull();
    expect(s.ui).toEqual({ theme: {}, enabledClientTools: [] });
  });

  it('treats blank text fields as unset, so saving an empty form is not a change', () => {
    const base = draft().assistant!;
    const unset = buildSnapshot(draft({ assistant: { ...base, avatarUrl: null, greeting: null, systemPrompt: null } }));
    const blank = buildSnapshot(draft({ assistant: { ...base, avatarUrl: '', greeting: '  ', systemPrompt: '' } }));
    expect(blank.persona).toMatchObject({ avatarUrl: null, greeting: null, instructions: null });
    expect(diffSnapshots(unset, blank)).toEqual([]);
  });

  it('gives equal snapshots for equal drafts in any tool order', () => {
    const a = buildSnapshot(draft());
    const b = buildSnapshot(draft({ tools: [...draft().tools].reverse() }));
    expect(snapshotsEqual(a, b)).toBe(true);
  });
});

describe('knowledge', () => {
  const knowledge = (ids: string[], mode: 'auto' | 'tool' = 'auto') => buildSnapshot(draft({ knowledge: { collectionIds: ids, mode } }));

  it('is absent without collections, so drafts from before it existed still equal their version', () => {
    const before = buildSnapshot(draft());
    expect('knowledge' in before).toBe(false);
    expect(snapshotsEqual(before, buildSnapshot(draft({ knowledge: null })))).toBe(true);
    expect(snapshotsEqual(before, knowledge([]))).toBe(true);
  });

  it('pins the collections in one order and reports changes', () => {
    expect(knowledge(['b', 'a', 'b']).knowledge).toEqual({ collectionIds: ['a', 'b'], mode: 'auto' });
    expect(parseSnapshot(JSON.parse(JSON.stringify(knowledge(['a'])))).knowledge).toEqual({ collectionIds: ['a'], mode: 'auto' });
    const none = buildSnapshot(draft());
    const summary = (a: typeof none, b: typeof none) => diffSnapshots(a, b).map((c) => c.summary);
    expect(summary(none, knowledge(['a']))).toEqual(['knowledge added']);
    expect(summary(knowledge(['a']), knowledge(['a'], 'tool'))).toEqual(['knowledge changed']);
    expect(summary(knowledge(['a']), none)).toEqual(['knowledge removed']);
  });
});

describe('parseSnapshot', () => {
  it('round-trips a built snapshot', () => {
    const s = buildSnapshot(draft());
    expect(parseSnapshot(JSON.parse(JSON.stringify(s)))).toEqual(s);
  });
  it('rejects an unknown schema version with a clear message', () => {
    const s = { ...buildSnapshot(draft()), schemaVersion: 2 };
    expect(() => parseSnapshot(s)).toThrow(/schemaVersion/);
  });
});

describe('diffSnapshots', () => {
  it('reports a first version', () => {
    expect(diffSnapshots(null, buildSnapshot(draft()))).toEqual([{ field: 'all', summary: 'first version' }]);
  });
  it('reports nothing for equal snapshots', () => {
    expect(diffSnapshots(buildSnapshot(draft()), buildSnapshot(draft()))).toEqual([]);
  });
  it('reports persona, model, tool and ui changes', () => {
    const before = buildSnapshot(draft());
    const d = draft();
    d.assistant!.greeting = 'Hello';
    d.assistant!.theme = { primary: '#fff' };
    d.credential = { ...d.credential!, model: 'gpt-4o' };
    d.tools = [
      { ...d.tools[0]!, description: 'Search v2' },
      { id: 't4', name: 'refund', description: 'Refund', inputSchema: {}, webhookUrl: 'https://x/r', renderAs: null, enabled: true },
    ];
    const fields = diffSnapshots(before, buildSnapshot(d)).map((c) => c.summary);
    expect(fields).toEqual([
      'greeting changed',
      'model: openai/gpt-4o',
      'tool refund added',
      'tool search changed',
      'tool lookup removed',
      'appearance changed',
    ]);
  });
});
