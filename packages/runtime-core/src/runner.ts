import type { Db } from '@aivoy/db';
import { announceModelMetrics, modelInfo, PROVIDERS, type ModelPort, type ToolSpec } from '@aivoy/llm';
import type { Logger } from '@aivoy/observability';
import type { ErrorCode, RunEvent, RunStopReason } from '@aivoy/protocol';
import { lazyMeter } from '@aivoy/observability/metrics';
import { runAgent, type AgentDeps, type AgentResult, type ToolOutcome } from './agent';
import type { EventBus } from '@aivoy/bus';
import { RuntimeError, type ChatContext, type ServerTool } from './context';
import { knowledgeBlock, PassageBook, SEARCH_TOOL, type KnowledgePort, type Passage, type PassageBookState, type SearchOutcome } from './knowledge';
import { buildSystemPrompt, historyBudget, toModelMessages, windowHistory } from './prompt';
import { ActiveRunConflict, RunStore, type RunState, type StoredMessage } from './store';
import { createWebhookEgress, invokeWebhook, type WebhookEgress } from './webhook';

export interface RunManagerOptions {
  db: Db;
  bus: EventBus;
  model: ModelPort;
  logger: Logger;
  /** Searches the knowledge base. Without it, assistants answer as if a search had failed. */
  knowledge?: KnowledgePort;
  /** Runs a server tool. Defaults to the signed v1 webhook call. */
  invokeTool?: (ctx: ChatContext, tool: ServerTool, args: Record<string, unknown>, signal: AbortSignal, runId: string) => Promise<ToolOutcome>;
  /** Lets webhooks reach private addresses. Off unless the operator turns it on. */
  webhookAllowPrivate?: boolean;
  /** Text deltas are written at most this often, or once this many characters are buffered. */
  coalesce?: { ms: number; chars: number };
  /** A run that takes longer is stopped with `budget`. */
  maxWallMs?: number;
  /** A run still `running` this long after its wall time is treated as lost. */
  staleGraceMs?: number;
  now?: () => number;
}

/** Why a run was aborted. The agent only sees "aborted"; the manager decides the outcome. */
type AbortReason = 'cancelled' | 'shutdown' | 'wall_time';

interface Local {
  abort: AbortController;
  done: Promise<void>;
}

interface Launch {
  runId: string;
  ctx: ChatContext;
  conversationId: string | null;
  /** v1 history sent by the client. v2 runs read the conversation instead. */
  inlineHistory: StoredMessage[] | null;
  clientTools: ToolSpec[];
  rounds: number;
  /** Last step already written, so a resumed run continues the sequence. */
  seq: number;
  isNew: boolean;
  /** Passages seen before the run paused. */
  passages?: PassageBookState;
}

const meter = lazyMeter('aivoy.runtime');
const runCounter = meter.createCounter('aivoy.runs', { description: 'Finished runs by status and stop reason' });
const firstTokenHistogram = meter.createHistogram('aivoy.run.first_token_ms', { description: 'Run start to first streamed text', unit: 'ms' });
const durationHistogram = meter.createHistogram('aivoy.run.duration_ms', { description: 'Run duration, per resume segment', unit: 'ms' });
const inFlightGauge = meter.createUpDownCounter('aivoy.runs.in_flight', { description: 'Runs executing on this instance' });
const blockedCounter = meter.createCounter('aivoy.webhook.blocked', { description: 'Tool calls refused because the webhook address is private' });
const lostCounter = meter.createCounter('aivoy.runs.lost', { description: 'Runs failed by the stale-run sweeper' });

/**
 * Writes run events to `run_steps` and wakes followers through the bus.
 * Text deltas are coalesced: the first goes out at once (time to first
 * token), later ones at most every `ms` or `chars`. Writes are serialized,
 * and each publish follows its write, so a follower that wakes always finds
 * the step in Postgres.
 */
class StepWriter {
  private buffer = '';
  private timer: NodeJS.Timeout | null = null;
  private queue: { seq: number; event: RunEvent }[] = [];
  private chain: Promise<void> = Promise.resolve();
  private sentFirstDelta = false;
  failed = false;
  firstDeltaAt: number | null = null;

  constructor(
    private readonly runId: string,
    private seq: number,
    private readonly store: RunStore,
    private readonly bus: EventBus,
    private readonly opts: { ms: number; chars: number },
    private readonly logger: Logger,
    private readonly now: () => number,
  ) {}

  emit = (event: RunEvent) => {
    if (event.type !== 'message.delta') {
      this.flushText();
      this.enqueue(event);
      return;
    }
    this.buffer += event.text;
    if (!this.sentFirstDelta) {
      this.sentFirstDelta = true;
      this.firstDeltaAt = this.now();
      this.flushText();
    } else if (this.buffer.length >= this.opts.chars) {
      this.flushText();
    } else if (!this.timer) {
      this.timer = setTimeout(() => this.flushText(), this.opts.ms);
    }
  };

  private flushText() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.buffer) return;
    const text = this.buffer;
    this.buffer = '';
    this.enqueue({ type: 'message.delta', text });
  }

  private enqueue(event: RunEvent) {
    this.queue.push({ seq: ++this.seq, event });
    this.chain = this.chain.then(async () => {
      const batch = this.queue.splice(0);
      if (!batch.length) return;
      try {
        await this.store.appendSteps(this.runId, batch);
        await this.bus.publish({ runId: this.runId, kind: 'step', seq: batch[batch.length - 1]!.seq });
      } catch (error) {
        this.failed = true;
        this.logger.error('run.step_write_failed', { runId: this.runId, error });
      }
    });
  }

  async close() {
    this.flushText();
    await this.chain;
  }
}

/**
 * Executes runs detached from the request that started them (v2.md §9.1).
 * The HTTP layer starts a run, then follows its event log; a client
 * disconnect does not stop it. One manager per runtime process.
 */
export class RunManager {
  readonly store: RunStore;
  private readonly local = new Map<string, Local>();
  private accepting = true;
  private sweeper: NodeJS.Timeout | null = null;
  private readonly now: () => number;
  private readonly coalesce: { ms: number; chars: number };
  readonly maxWallMs: number;
  private readonly staleGraceMs: number;
  private readonly egress: WebhookEgress;

  constructor(private readonly opts: RunManagerOptions) {
    this.store = new RunStore(opts.db);
    this.now = opts.now ?? Date.now;
    this.coalesce = opts.coalesce ?? { ms: 50, chars: 256 };
    this.maxWallMs = opts.maxWallMs ?? 120_000;
    this.staleGraceMs = opts.staleGraceMs ?? 60_000;
    this.egress = createWebhookEgress({ allowPrivate: opts.webhookAllowPrivate });
  }

  /** Runs executing on this instance. */
  get inFlight(): number {
    return this.local.size;
  }

  /** Starts the stale-run sweeper. Call it once telemetry runs. */
  start(intervalMs = 30_000) {
    // Zeros first: an alert on `increase()` misses a count whose first sample is already 1,
    // and AivoyRunsStuckInFlight needs a finished-runs count even when no run ever finishes.
    announceModelMetrics();
    lostCounter.add(0);
    blockedCounter.add(0);
    for (const provider of PROVIDERS) runCounter.add(0, { status: 'completed', reason: 'stop', provider });
    this.sweeper = setInterval(() => {
      void this.sweepStale().catch((error) => this.opts.logger.error('run.sweep_failed', { error }));
    }, intervalMs);
    this.sweeper.unref();
  }

  /**
   * Monthly message cap and daily token budget of the key (v1 semantics).
   * Returns the v1 rate limit headers, and the error to send when over.
   */
  /** Appends the user's message to a v2 conversation and starts its run. */
  async startTurn(ctx: ChatContext, conversationId: string, text: string, clientTools: ToolSpec[]): Promise<{ runId: string }> {
    this.assertAccepting();
    let run;
    try {
      run = await this.store.startTurn(
        { organizationId: ctx.organization.id, environmentId: ctx.environment.id, conversationId, keyId: ctx.key.id, versionId: ctx.release.versionId },
        text,
      );
    } catch (error) {
      if (error instanceof ActiveRunConflict) throw new RuntimeError('invalid_request', 'A reply is still being written in this conversation. Wait for it or cancel it.', 409);
      throw error;
    }
    this.launch({ runId: run.id, ctx, conversationId, inlineHistory: null, clientTools, rounds: 0, seq: 0, isNew: true });
    return { runId: run.id };
  }

  /** Starts a run over history the client sent (v1 adapter). Nothing is stored in `messages`. */
  async startInline(ctx: ChatContext, history: StoredMessage[], clientTools: ToolSpec[]): Promise<{ runId: string }> {
    this.assertAccepting();
    const run = await this.store.createRun({
      organizationId: ctx.organization.id,
      environmentId: ctx.environment.id,
      conversationId: null,
      keyId: ctx.key.id,
      versionId: ctx.release.versionId,
      source: 'v1',
    });
    this.launch({ runId: run.id, ctx, conversationId: null, inlineHistory: history, clientTools, rounds: 0, seq: 0, isNew: true });
    return { runId: run.id };
  }

  /**
   * Resumes a run paused on client tools. Every pending call needs a result.
   * Returns the last step already written: the caller follows from there.
   */
  async resume(ctx: ChatContext, runId: string, results: { callId: string; output?: unknown; isError: boolean }[]): Promise<{ afterSeq: number }> {
    this.assertAccepting();
    const run = await this.store.getRun(runId);
    if (!run || run.organizationId !== ctx.organization.id || !run.conversationId) throw new RuntimeError('not_found', 'Run not found', 404);
    if (run.status !== 'awaiting_client_tool') throw new RuntimeError('run_not_resumable', 'This run is not waiting for client tool results.', 409);
    const state = run.state as RunState;
    const byId = new Map(results.map((r) => [r.callId, r]));
    const missing = state.pending.filter((p) => !byId.has(p.id));
    const unknown = results.filter((r) => !state.pending.some((p) => p.id === r.callId));
    if (missing.length || unknown.length) {
      throw new RuntimeError('invalid_request', `Send one result for each pending call: ${state.pending.map((p) => p.id).join(', ')}.`, 400);
    }
    // Only one request can move the run out of the paused state.
    if (!(await this.store.claim(runId, 'awaiting_client_tool'))) throw new RuntimeError('run_not_resumable', 'This run was already resumed.', 409);
    await this.store.appendMessages(
      run.conversationId,
      runId,
      state.pending.map((p) => ({ role: 'tool', callId: p.id, name: p.name, output: byId.get(p.id)!.output, isError: byId.get(p.id)!.isError })),
    );
    const seq = await this.store.lastSeq(runId);
    this.launch({ runId, ctx, conversationId: run.conversationId, inlineHistory: null, clientTools: state.clientTools, rounds: state.rounds, seq, isNew: false, passages: state.knowledge });
    return { afterSeq: seq };
  }

  /**
   * Stops a run wherever it executes. A paused run is cancelled here; a
   * running one on another instance gets the bus signal.
   */
  async cancel(runId: string): Promise<void> {
    const local = this.local.get(runId);
    if (local) {
      local.abort.abort('cancelled' satisfies AbortReason);
      return;
    }
    const run = await this.store.getRun(runId);
    if (!run) return;
    if (run.status === 'awaiting_client_tool') {
      if (await this.store.finishIf(runId, 'awaiting_client_tool', { status: 'cancelled', stopReason: 'cancelled', state: null, finishedAt: new Date(this.now()) })) {
        await this.writeTerminal(runId, [{ type: 'run.completed', reason: 'cancelled', usage: { inputTokens: run.inputTokens, outputTokens: run.outputTokens } }]);
      }
      return;
    }
    if (run.status === 'running' || run.status === 'queued') await this.opts.bus.publish({ runId, kind: 'cancel' });
  }

  /**
   * Stops accepting runs, waits up to `timeoutMs` for the ones in flight,
   * then stops the rest: they end as `failed` with `shutdown`.
   */
  async drain(timeoutMs: number): Promise<void> {
    this.accepting = false;
    if (this.sweeper) clearInterval(this.sweeper);
    const pending = [...this.local.values()].map((l) => l.done);
    if (!pending.length) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.allSettled(pending), new Promise((r) => (timer = setTimeout(r, timeoutMs)))]);
    clearTimeout(timer);
    for (const l of this.local.values()) l.abort.abort('shutdown' satisfies AbortReason);
    await Promise.allSettled([...this.local.values()].map((l) => l.done));
  }

  /** Fails runs whose instance died: still `running` long after their wall time. Returns how many. */
  async sweepStale(): Promise<number> {
    const cutoff = new Date(this.now() - this.maxWallMs - this.staleGraceMs);
    let count = 0;
    for (const { id } of await this.store.staleRuns(cutoff)) {
      if (this.local.has(id)) continue;
      if (!(await this.store.finishIf(id, 'running', { status: 'failed', stopReason: 'error', errorCode: 'lost', state: null, finishedAt: new Date(this.now()) }))) continue;
      const run = await this.store.getRun(id);
      await this.writeTerminal(id, [
        { type: 'error', code: 'internal', message: 'The reply was interrupted. Send the message again.', retryable: true },
        { type: 'run.completed', reason: 'error', usage: { inputTokens: run?.inputTokens ?? 0, outputTokens: run?.outputTokens ?? 0 } },
      ]);
      lostCounter.add(1);
      this.opts.logger.warn('run.lost', { runId: id, organizationId: run?.organizationId });
      count++;
    }
    return count;
  }

  private assertAccepting() {
    if (!this.accepting) throw new RuntimeError('shutdown', 'The runtime is restarting. Try again.', 503);
  }

  private async writeTerminal(runId: string, events: RunEvent[]) {
    let seq = await this.store.lastSeq(runId);
    const steps = events.map((event) => ({ seq: ++seq, event }));
    await this.store.appendSteps(runId, steps);
    await this.opts.bus.publish({ runId, kind: 'step', seq });
  }

  private launch(l: Launch) {
    const abort = new AbortController();
    const wall = setTimeout(() => abort.abort('wall_time' satisfies AbortReason), this.maxWallMs);
    const unsubscribe = this.opts.bus.subscribe(l.runId, (m) => {
      if (m.kind === 'cancel') abort.abort('cancelled' satisfies AbortReason);
    });
    inFlightGauge.add(1);
    const done = this.execute(l, abort.signal)
      .catch((error) => this.opts.logger.error('run.crashed', { runId: l.runId, error }))
      .finally(() => {
        clearTimeout(wall);
        unsubscribe();
        inFlightGauge.add(-1);
        this.local.delete(l.runId);
      });
    this.local.set(l.runId, { abort, done });
  }

  /** Never fails a run: the model is told when the knowledge base is out of reach. */
  private async search(ctx: ChatContext, log: Logger, ask: { query: string; context?: string }, maxTokens: number, signal: AbortSignal): Promise<{ outcome: SearchOutcome; passages: Passage[] }> {
    const started = this.now();
    let found: { outcome: SearchOutcome; passages: Passage[] };
    try {
      if (!this.opts.knowledge) throw new Error('this runtime has no knowledge search');
      const { collectionIds } = ctx.snapshot.knowledge!;
      // Long pastes: the start says what they are about.
      const { outcome, passages } = await this.opts.knowledge.search({ organizationId: ctx.organization.id, collectionIds, query: ask.query.slice(0, 2_000), context: ask.context?.slice(0, 500), signal });
      let room = maxTokens;
      found = { outcome, passages: passages.filter((p) => (room -= p.tokens) >= 0) };
    } catch (error) {
      if (!signal.aborted) log.error('knowledge.search_failed', { error });
      found = { outcome: 'failed', passages: [] };
    }
    log.info('knowledge.searched', { outcome: found.outcome, passages: found.passages.length, latencyMs: this.now() - started });
    return found;
  }

  private async searchTool(ctx: ChatContext, log: Logger, args: Record<string, unknown>, book: PassageBook, maxTokens: number, signal: AbortSignal): Promise<ToolOutcome> {
    if (typeof args.query !== 'string' || !args.query.trim()) return { ok: false, result: { error: 'query must be a non-empty string' } };
    const { outcome, passages } = await this.search(ctx, log, { query: args.query }, maxTokens, signal);
    return { ok: outcome !== 'failed', result: knowledgeBlock(outcome, passages, book) };
  }

  private async execute(l: Launch, signal: AbortSignal) {
    const { ctx, runId } = l;
    const started = this.now();
    const log = this.opts.logger.child({ runId, organizationId: ctx.organization.id, keyId: ctx.key.id, version: ctx.release.version });
    const writer = new StepWriter(runId, l.seq, this.store, this.opts.bus, this.coalesce, log, this.now);
    if (l.isNew) writer.emit({ type: 'run.started', runId, conversationId: l.conversationId });

    const settings = ctx.snapshot.knowledge;
    const passages = settings && new PassageBook(l.passages);
    let result: AgentResult;
    try {
      const stored = l.inlineHistory ?? (await this.store.history(l.conversationId!));
      const info = modelInfo(ctx.model.provider, ctx.model.model);
      const invoke = this.opts.invokeTool ?? ((c, tool, args, s, id) => this.callWebhook(log, c, tool, args, s, id));
      // A quarter of the context window at most, so small models keep room for the conversation.
      const passageTokens = Math.floor(info.contextWindow / 4);
      if (settings?.mode === 'auto' && passages!.block === null) {
        const [latest, previous] = userTexts(stored);
        const found = await this.search(ctx, log, { query: latest ?? '', context: previous }, passageTokens, signal);
        passages!.block = knowledgeBlock(found.outcome, found.passages, passages!);
      }
      const deps: AgentDeps = {
        model: this.opts.model,
        invokeTool: async (tool, args, s) => {
          const t0 = this.now();
          const outcome = tool === SEARCH_TOOL ? await this.searchTool(ctx, log, args, passages!, passageTokens, s) : await invoke(ctx, tool, args, s, runId);
          log.info('run.tool', { tool: tool.name, ok: outcome.ok, latencyMs: this.now() - t0 });
          return outcome;
        },
      };
      result = await runAgent(
        {
          system: buildSystemPrompt(ctx.snapshot.persona, settings),
          history: windowHistory(toModelMessages(stored), Math.max(2_000, historyBudget(info) - Math.ceil((passages?.block?.length ?? 0) / 4))),
          model: ctx.model,
          serverTools: settings?.mode === 'tool' ? [SEARCH_TOOL, ...ctx.tools.filter((t) => t.name !== SEARCH_TOOL.name)] : ctx.tools,
          clientTools: l.clientTools,
          roundsUsed: l.rounds,
          perTurnTokenCap: ctx.key.perTurnTokenCap,
          passages,
          signal,
        },
        deps,
        writer.emit,
      );
    } catch (error) {
      log.error('run.agent_failed', { error });
      writer.emit({ type: 'error', code: 'internal', message: 'Something went wrong. Try again.', retryable: true });
      result = { reason: 'error', messages: [], pending: [], roundsUsed: l.rounds, usage: { inputTokens: 0, outputTokens: 0, costMicros: null }, toolCallCount: 0, provider: ctx.model.provider, modelId: ctx.model.model, errorCode: 'internal' };
    }

    // An abort ends the agent as `cancelled`; the abort reason says what really happened.
    const abortReason = signal.aborted ? (signal.reason as AbortReason) : null;
    let reason: RunStopReason = result.reason;
    let errorCode: string | null = result.errorCode ?? null;
    if (abortReason === 'shutdown') {
      reason = 'error';
      errorCode = 'shutdown';
      writer.emit({ type: 'error', code: 'shutdown', message: 'The runtime restarted while replying. Send the message again.', retryable: true });
    } else if (abortReason === 'wall_time') {
      reason = 'budget';
      errorCode = 'budget_exceeded';
      writer.emit({ type: 'error', code: 'budget_exceeded', message: 'The reply took too long and was stopped.', retryable: false });
    }

    // v1 clients resend the conversation with tool results as a new request, so a v1 run never stays paused.
    const paused = reason === 'awaiting_client_tool' && l.conversationId !== null;
    const status = paused ? 'awaiting_client_tool' : reason === 'cancelled' ? 'cancelled' : reason === 'error' || reason === 'budget' ? 'failed' : 'completed';

    const prior = (await this.store.getRun(runId)) ?? null;
    const totals = {
      inputTokens: (l.isNew ? 0 : (prior?.inputTokens ?? 0)) + result.usage.inputTokens,
      outputTokens: (l.isNew ? 0 : (prior?.outputTokens ?? 0)) + result.usage.outputTokens,
      costMicros:
        result.usage.costMicros === null && (l.isNew || prior?.costMicros == null)
          ? null
          : (l.isNew ? 0 : (prior?.costMicros ?? 0)) + (result.usage.costMicros ?? 0),
    };
    const firstTokenMs = l.isNew && writer.firstDeltaAt !== null ? writer.firstDeltaAt - started : (prior?.firstTokenMs ?? null);

    try {
      // Messages, run row and usage first, then the terminal event: a client that sees the end can read the whole turn,
      // and a cap check right after it counts this turn.
      if (l.conversationId && result.messages.length) await this.store.appendMessages(l.conversationId, runId, result.messages);
      await this.store.updateRun(runId, {
        status,
        stopReason: reason,
        errorCode,
        provider: result.provider,
        model: result.modelId,
        steps: result.roundsUsed,
        ...totals,
        firstTokenMs,
        state: paused ? ({ pending: result.pending, rounds: result.roundsUsed, clientTools: l.clientTools, ...(passages ? { knowledge: passages.state } : {}) } satisfies RunState) : null,
        finishedAt: paused ? null : new Date(this.now()),
      });
      if (!paused) {
        await this.store.recordUsage({
          organizationId: ctx.organization.id,
          keyId: ctx.key.id,
          provider: result.provider,
          model: result.modelId,
          inputTokens: totals.inputTokens,
          outputTokens: totals.outputTokens,
          toolCallCount: result.toolCallCount,
          costMicros: totals.costMicros,
        });
      }
    } catch (error) {
      log.error('run.finalize_failed', { error });
    }
    // Always end the stream, even when storing the outcome failed, so followers do not wait for the sweeper.
    writer.emit({ type: 'run.completed', reason, usage: { inputTokens: totals.inputTokens, outputTokens: totals.outputTokens } });
    await writer.close();

    const durationMs = this.now() - started;
    const attrs = { status, reason, provider: result.provider };
    runCounter.add(1, attrs);
    durationHistogram.record(durationMs, attrs);
    if (l.isNew && firstTokenMs !== null) firstTokenHistogram.record(firstTokenMs, { provider: result.provider });
    const fields = { status, reason, errorCode, provider: result.provider, model: result.modelId, durationMs, firstTokenMs, ...totals, toolCallCount: result.toolCallCount, stepWriteFailed: writer.failed };
    if (status === 'failed') log.warn('run.failed', fields);
    else log.info(paused ? 'run.paused' : 'run.completed', fields);
  }

  private async callWebhook(log: Logger, ctx: ChatContext, tool: ServerTool, args: Record<string, unknown>, signal: AbortSignal, runId: string): Promise<ToolOutcome> {
    if (ctx.webhookSecret === null) throw new Error('The chat context was loaded without its webhook secret');
    const out = await invokeWebhook(
      tool,
      args,
      // Webhook payload field names are a public contract; the values are v2 ids.
      { tenantId: ctx.organization.id, tokenId: ctx.key.id, signingSecret: ctx.webhookSecret, requestId: runId, user: ctx.user ?? null },
      signal,
      this.egress,
    );
    if (out.blocked) {
      blockedCounter.add(1);
      log.warn('webhook.blocked', { tool: tool.name, reason: out.blocked, hint: 'AIVOY_WEBHOOK_ALLOW_PRIVATE=true allows private addresses' });
    }
    return { ok: out.ok, result: out.result };
  }
}

/** What the user said, latest first. */
function userTexts(history: StoredMessage[]): string[] {
  return history.flatMap((m) => (m.role === 'user' ? [m.text] : [])).reverse();
}
