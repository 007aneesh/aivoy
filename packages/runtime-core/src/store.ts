import { schema, type Db, type Run } from '@aivoy/db';
import type { ModelMessage, ProviderName, ToolCall, ToolSpec } from '@aivoy/llm';
import type { Message, MessagePart, RunEvent } from '@aivoy/protocol';
import { and, asc, eq, gt, inArray, or, sql } from 'drizzle-orm';
import type { PassageBookState, StoredCitation } from './knowledge';
import type { ConversationAccess } from './sessions';

/** A stored turn: a model message plus what only the widget needs: how to render a tool result, and an answer's sources. */
export type StoredMessage = ModelMessage & { renderAs?: string | null; citations?: StoredCitation[] };

/**
 * What a paused v2 run needs to continue on any instance. The history itself
 * is in `messages`. v1 runs never pause: a v1 client resends the whole
 * conversation with its tool results as a new request.
 */
export interface RunState {
  /** Client tool calls the run waits for. */
  pending: ToolCall[];
  /** Tool rounds already used by the turn. */
  rounds: number;
  /** Browser tools the client offered for this message, offered again on resume. */
  clientTools: ToolSpec[];
  /** Passages the model has seen this turn. */
  knowledge?: PassageBookState;
}

/** A second run for a conversation that already has an active one. */
export class ActiveRunConflict extends Error {
  override readonly name = 'ActiveRunConflict';
}

export type RunPatch = Partial<Pick<Run, 'status' | 'stopReason' | 'errorCode' | 'provider' | 'model' | 'steps' | 'inputTokens' | 'outputTokens' | 'costMicros' | 'firstTokenMs' | 'finishedAt'>> & {
  state?: RunState | null;
};

export const ACTIVE_STATUSES = ['queued', 'running', 'awaiting_client_tool'] as const;

/**
 * Partition keys (migration 0007). `messages` is partitioned on its
 * conversation's creation time and `run_steps` on its run's, so every write
 * derives the key from the parent row, and every read filters on it so
 * Postgres prunes to one partition at execution time.
 */
const conversationCreatedAt = (conversationId: string) => sql<Date>`(select created_at from conversations where id = ${conversationId})`;
const runCreatedAt = (runId: string) => sql<Date>`(select created_at from runs where id = ${runId})`;
const inConversation = (conversationId: string) =>
  and(eq(schema.messages.conversationId, conversationId), eq(schema.messages.conversationCreatedAt, conversationCreatedAt(conversationId)));
const inRun = (runId: string) => and(eq(schema.runSteps.runId, runId), eq(schema.runSteps.runCreatedAt, runCreatedAt(runId)));

export class RunStore {
  constructor(private readonly db: Db) {}

  async createConversation(input: { organizationId: string; environmentId: string; keyId: string; sessionId: string; endUserId?: string | null }) {
    const [row] = await this.db.insert(schema.conversations).values(input).returning();
    return row!;
  }

  /**
   * A conversation the caller may see, or null: one its session started, or,
   * for an identified session, any of its end user's conversations.
   */
  async getConversation(id: string, access: ConversationAccess) {
    const [row] = await this.db
      .select()
      .from(schema.conversations)
      .where(
        and(
          eq(schema.conversations.id, id),
          access.endUserId
            ? or(eq(schema.conversations.sessionId, access.sessionId), eq(schema.conversations.endUserId, access.endUserId))
            : eq(schema.conversations.sessionId, access.sessionId),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  async history(conversationId: string): Promise<StoredMessage[]> {
    const rows = await this.db
      .select({ role: schema.messages.role, content: schema.messages.content })
      .from(schema.messages)
      .where(inConversation(conversationId))
      .orderBy(asc(schema.messages.seq));
    return rows.map((r) => ({ role: r.role, ...(r.content as object) }) as StoredMessage);
  }

  /** Appends turns after the conversation's last one. The unique (conversation, seq) index rejects a concurrent writer. */
  async appendMessages(conversationId: string, runId: string, items: StoredMessage[], inTx?: Db) {
    if (!items.length) return;
    const write = async (tx: Db) => {
      const [last] = await tx
        .select({ seq: sql<number>`coalesce(max(${schema.messages.seq}), 0)::int` })
        .from(schema.messages)
        .where(inConversation(conversationId));
      let seq = last?.seq ?? 0;
      await tx.insert(schema.messages).values(
        items.map(({ role, ...content }) => ({ conversationId, conversationCreatedAt: conversationCreatedAt(conversationId), runId, role, content, seq: ++seq })),
      );
      await tx.update(schema.conversations).set({ lastMessageAt: sql`now()` }).where(eq(schema.conversations.id, conversationId));
    };
    if (inTx) await write(inTx);
    else await this.db.transaction((tx) => write(tx as unknown as Db));
  }

  /** Messages as the widget shows them. */
  async displayMessages(conversationId: string): Promise<Message[]> {
    const rows = await this.db
      .select()
      .from(schema.messages)
      .where(inConversation(conversationId))
      .orderBy(asc(schema.messages.seq));
    return projectMessages(rows.map((r) => ({ id: r.id, createdAt: r.createdAt, message: { role: r.role, ...(r.content as object) } as StoredMessage })));
  }

  /** Throws {@link ActiveRunConflict} when the conversation already has an active run (unique partial index). */
  async createRun(input: { organizationId: string; environmentId: string; conversationId: string | null; keyId: string; versionId: string; source: 'v1' | 'v2' }) {
    try {
      const [row] = await this.db.insert(schema.runs).values({ ...input, status: 'running' }).returning();
      return row!;
    } catch (error) {
      if (isUniqueViolation(error, 'runs_conversation_active_idx')) throw new ActiveRunConflict('conversation has an active run');
      throw error;
    }
  }

  /**
   * Starts a v2 run and stores its user message in one transaction, so a
   * rejected run leaves no orphan message.
   */
  async startTurn(input: { organizationId: string; environmentId: string; conversationId: string; keyId: string; versionId: string }, text: string) {
    try {
      return await this.db.transaction(async (tx) => {
        const [run] = await tx.insert(schema.runs).values({ ...input, source: 'v2', status: 'running' }).returning();
        await this.appendMessages(input.conversationId, run!.id, [{ role: 'user', text }], tx as unknown as Db);
        return run!;
      });
    } catch (error) {
      if (isUniqueViolation(error, 'runs_conversation_active_idx')) throw new ActiveRunConflict('conversation has an active run');
      throw error;
    }
  }

  async getRun(id: string) {
    const [row] = await this.db.select().from(schema.runs).where(eq(schema.runs.id, id)).limit(1);
    return row ?? null;
  }

  async activeRunFor(conversationId: string) {
    const [row] = await this.db
      .select({ id: schema.runs.id })
      .from(schema.runs)
      .where(and(eq(schema.runs.conversationId, conversationId), inArray(schema.runs.status, [...ACTIVE_STATUSES])))
      .limit(1);
    return row?.id ?? null;
  }

  async updateRun(id: string, patch: RunPatch) {
    await this.db.update(schema.runs).set(patch).where(eq(schema.runs.id, id));
  }

  /** Moves a run from `from` to `running` only if it is still in `from`. Returns false when another request got there first. */
  async claim(id: string, from: Run['status']): Promise<boolean> {
    const rows = await this.db
      .update(schema.runs)
      .set({ status: 'running' })
      .where(and(eq(schema.runs.id, id), eq(schema.runs.status, from)))
      .returning({ id: schema.runs.id });
    return rows.length > 0;
  }

  async appendSteps(runId: string, steps: { seq: number; event: RunEvent }[]) {
    if (!steps.length) return;
    await this.db.insert(schema.runSteps).values(steps.map((s) => ({ runId, runCreatedAt: runCreatedAt(runId), seq: s.seq, type: s.event.type, payload: s.event })));
  }

  async stepsAfter(runId: string, afterSeq: number): Promise<{ seq: number; event: RunEvent }[]> {
    const rows = await this.db
      .select({ seq: schema.runSteps.seq, payload: schema.runSteps.payload })
      .from(schema.runSteps)
      .where(and(inRun(runId), gt(schema.runSteps.seq, afterSeq)))
      .orderBy(asc(schema.runSteps.seq));
    return rows.map((r) => ({ seq: r.seq, event: r.payload as RunEvent }));
  }

  async lastSeq(runId: string): Promise<number> {
    const [row] = await this.db
      .select({ seq: sql<number>`coalesce(max(${schema.runSteps.seq}), 0)::int` })
      .from(schema.runSteps)
      .where(inRun(runId));
    return row?.seq ?? 0;
  }

  /** Marks a run finished only if it is still `from`. Returns false when another instance changed it first. */
  async finishIf(id: string, from: Run['status'], patch: RunPatch): Promise<boolean> {
    const rows = await this.db
      .update(schema.runs)
      .set(patch)
      .where(and(eq(schema.runs.id, id), eq(schema.runs.status, from)))
      .returning({ id: schema.runs.id });
    return rows.length > 0;
  }

  /** Runs still marked running that started before `olderThan`: their instance is gone. */
  async staleRuns(olderThan: Date) {
    return this.db
      .select({ id: schema.runs.id })
      .from(schema.runs)
      .where(and(eq(schema.runs.status, 'running'), sql`${schema.runs.createdAt} < ${olderThan.toISOString()}`))
      .limit(100);
  }

  /** Usage row per run (v1 accounting, read by caps and the console) and the key's last use. */
  async recordUsage(input: { organizationId: string; keyId: string; provider: ProviderName; model: string; inputTokens: number; outputTokens: number; toolCallCount: number; costMicros: number | null }) {
    await this.db.transaction(async (tx) => {
      await tx.insert(schema.usageEvents).values({
        organizationId: input.organizationId,
        keyId: input.keyId,
        provider: input.provider,
        model: input.model,
        inputTokens: input.inputTokens,
        outputTokens: input.outputTokens,
        toolCallCount: input.toolCallCount,
        // usage_events stores units of $0.00001; the runtime counts micro-dollars.
        costMicroCents: input.costMicros === null ? null : BigInt(Math.round(input.costMicros / 10)),
      });
      await tx
        .update(schema.publishableKeys)
        .set({ lastUsedAt: sql`now()` })
        .where(and(eq(schema.publishableKeys.id, input.keyId), eq(schema.publishableKeys.organizationId, input.organizationId)));
    });
  }
}

/**
 * Projects stored turns to protocol messages: one user message per user turn,
 * and one assistant message per run of assistant and tool turns, with tool
 * results as `tool` parts (plus a `ui` part when the tool renders a card).
 */
export function projectMessages(rows: { id: string; createdAt: Date; message: StoredMessage }[]): Message[] {
  const out: Message[] = [];
  let current: Message | null = null;
  for (const { id, createdAt, message } of rows) {
    if (message.role === 'user') {
      current = null;
      out.push({ id, role: 'user', parts: [{ type: 'text', text: message.text }], createdAt: createdAt.toISOString() });
      continue;
    }
    if (!current) {
      current = { id, role: 'assistant', parts: [], createdAt: createdAt.toISOString() };
      out.push(current);
    }
    if (message.role === 'assistant') {
      if (message.text) current.parts.push({ type: 'text', text: message.text, ...(message.citations?.length ? { citations: message.citations } : {}) });
    } else {
      const renderAs = message.renderAs ?? null;
      const part: MessagePart = { type: 'tool', callId: message.callId, name: message.name, status: message.isError ? 'error' : 'ok', display: { renderAs } };
      current.parts.push(part);
      if (renderAs && !message.isError) current.parts.push({ type: 'ui', component: renderAs, props: message.output });
    }
  }
  return out.filter((m) => m.parts.length > 0);
}

/** Postgres unique violation (23505) on `constraint`, through drizzle's error wrapping. */
function isUniqueViolation(error: unknown, constraint: string): boolean {
  for (let e: unknown = error; e && typeof e === 'object'; e = (e as { cause?: unknown }).cause) {
    const pg = e as { code?: string; constraint_name?: string; constraint?: string };
    if (pg.code === '23505' && (pg.constraint_name ?? pg.constraint) === constraint) return true;
  }
  return false;
}
