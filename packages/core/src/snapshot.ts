import { z } from 'zod';

export const SNAPSHOT_SCHEMA_VERSION = 1;

const ToolSnapshot = z.object({
  id: z.string(),
  name: z.string().min(1),
  description: z.string(),
  inputSchema: z.record(z.unknown()),
  webhookUrl: z.string(),
  renderAs: z.string().nullable(),
});

/** `auto` searches before every answer; `tool` lets the model decide when to search. */
export const KNOWLEDGE_MODES = ['auto', 'tool'] as const;
export type KnowledgeMode = (typeof KNOWLEDGE_MODES)[number];

/** The built-in tool of `tool` mode. Webhook and browser tools cannot use its name. */
export const SEARCH_TOOL_NAME = 'search_knowledge';

export const KnowledgeSettings = z.object({
  /** Pins which collections a version searches, not their content: a re-sync is live at once. */
  collectionIds: z.array(z.string()).min(1),
  mode: z.enum(KNOWLEDGE_MODES),
});
export type KnowledgeSettings = z.infer<typeof KnowledgeSettings>;

/**
 * The complete, immutable configuration of one assistant version. The
 * runtime reads only this. It references the provider credential by id and
 * never contains a secret.
 */
export const AssistantSnapshot = z.object({
  schemaVersion: z.literal(SNAPSHOT_SCHEMA_VERSION),
  persona: z.object({
    name: z.string().min(1),
    avatarUrl: z.string().nullable(),
    greeting: z.string().nullable(),
    suggestedPrompts: z.array(z.string()),
    instructions: z.string().nullable(),
  }),
  /** Null when no provider credential existed at publish time; chat then answers 409. */
  model: z
    .object({
      credentialId: z.string(),
      provider: z.enum(['openai', 'anthropic', 'gemini', 'grok']),
      model: z.string().min(1),
      baseUrl: z.string().nullable(),
    })
    .nullable(),
  tools: z.array(ToolSnapshot),
  /** Absent when the assistant uses no knowledge, as in every version published before it existed. */
  knowledge: KnowledgeSettings.optional(),
  ui: z.object({
    theme: z.record(z.unknown()),
    enabledClientTools: z.array(z.string()),
  }),
});

export type AssistantSnapshot = z.infer<typeof AssistantSnapshot>;
export type ToolSnapshot = z.infer<typeof ToolSnapshot>;

export interface DraftInput {
  assistant: {
    name: string;
    avatarUrl: string | null;
    greeting: string | null;
    suggestedPrompts: string[] | null;
    systemPrompt: string | null;
    theme: Record<string, unknown> | null;
    enabledClientTools: string[] | null;
  } | null;
  credential: { id: string; provider: 'openai' | 'anthropic' | 'gemini' | 'grok'; model: string; baseUrl: string | null } | null;
  tools: Array<{
    id: string;
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    webhookUrl: string;
    renderAs: string | null;
    enabled: boolean;
  }>;
  knowledge?: KnowledgeSettings | null;
}

const DEFAULT_NAME = 'Ask Aivoy';

/**
 * Builds a snapshot from the draft. Only enabled tools are included, sorted
 * by name (code point order, matching the v2 migration's
 * `COLLATE "C"`) so equal drafts give equal snapshots. Throws when the result is
 * not a valid snapshot.
 */
/** Blank text means unset, so an empty form field and a null column give the same snapshot. */
const text = (v: string | null | undefined): string | null => (v == null || /^\s*$/.test(v) ? null : v);

export function buildSnapshot(draft: DraftInput): AssistantSnapshot {
  const a = draft.assistant;
  return AssistantSnapshot.parse({
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    persona: {
      name: a?.name || DEFAULT_NAME,
      avatarUrl: text(a?.avatarUrl),
      greeting: text(a?.greeting),
      suggestedPrompts: a?.suggestedPrompts ?? [],
      instructions: text(a?.systemPrompt),
    },
    model: draft.credential
      ? {
          credentialId: draft.credential.id,
          provider: draft.credential.provider,
          model: draft.credential.model,
          baseUrl: draft.credential.baseUrl,
        }
      : null,
    tools: draft.tools
      .filter((t) => t.enabled)
      .sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0))
      .map(({ id, name, description, inputSchema, webhookUrl, renderAs }) => ({ id, name, description, inputSchema, webhookUrl, renderAs })),
    ...(draft.knowledge?.collectionIds.length ? { knowledge: { collectionIds: [...new Set(draft.knowledge.collectionIds)].sort(), mode: draft.knowledge.mode } } : {}),
    ui: {
      theme: a?.theme ?? {},
      enabledClientTools: a?.enabledClientTools ?? [],
    },
  });
}

/** Parses a stored snapshot. Throws with a clear message when it is not valid. */
export function parseSnapshot(value: unknown): AssistantSnapshot {
  const result = AssistantSnapshot.safeParse(value);
  if (!result.success) {
    throw new Error(`Invalid assistant snapshot: ${result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
  return result.data;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

/** True when two snapshots describe the same configuration, regardless of key order. */
export function snapshotsEqual(a: AssistantSnapshot, b: AssistantSnapshot): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

export interface SnapshotChange {
  field: string;
  summary: string;
}

/** Human-readable list of top-level differences, for the console and audit metadata. */
export function diffSnapshots(from: AssistantSnapshot | null, to: AssistantSnapshot): SnapshotChange[] {
  if (!from) return [{ field: 'all', summary: 'first version' }];
  const changes: SnapshotChange[] = [];
  const persona = ['name', 'avatarUrl', 'greeting', 'suggestedPrompts', 'instructions'] as const;
  for (const key of persona) {
    if (JSON.stringify(canonical(from.persona[key])) !== JSON.stringify(canonical(to.persona[key]))) {
      changes.push({ field: `persona.${key}`, summary: `${key} changed` });
    }
  }
  if (JSON.stringify(canonical(from.model)) !== JSON.stringify(canonical(to.model))) {
    changes.push({ field: 'model', summary: to.model ? `model: ${to.model.provider}/${to.model.model}` : 'model removed' });
  }
  const fromTools = new Map(from.tools.map((t) => [t.name, t]));
  const toTools = new Map(to.tools.map((t) => [t.name, t]));
  for (const [name, t] of toTools) {
    const prev = fromTools.get(name);
    if (!prev) changes.push({ field: `tools.${name}`, summary: `tool ${name} added` });
    else if (JSON.stringify(canonical(prev)) !== JSON.stringify(canonical(t))) changes.push({ field: `tools.${name}`, summary: `tool ${name} changed` });
  }
  for (const name of fromTools.keys()) {
    if (!toTools.has(name)) changes.push({ field: `tools.${name}`, summary: `tool ${name} removed` });
  }
  if (JSON.stringify(canonical(from.knowledge ?? null)) !== JSON.stringify(canonical(to.knowledge ?? null))) {
    changes.push({ field: 'knowledge', summary: to.knowledge ? (from.knowledge ? 'knowledge changed' : 'knowledge added') : 'knowledge removed' });
  }
  if (JSON.stringify(canonical(from.ui)) !== JSON.stringify(canonical(to.ui))) {
    changes.push({ field: 'ui', summary: 'appearance changed' });
  }
  return changes;
}
