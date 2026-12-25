import { ModelError, type ModelEvent, type ModelMessage, type ModelPort, type ModelRef, type ProviderName, type ToolCall, type ToolSpec } from '@aivoy/llm';
import type { ErrorCode, RunEvent, RunStopReason } from '@aivoy/protocol';
import type { ServerTool } from './context';
import { CitationStream, type PassageBook, type StoredCitation } from './knowledge';
import { summarizeForModel } from './prompt';
import type { StoredMessage } from './store';

/** Tool rounds per user turn before the agent stops calling tools and answers (v1 behaviour). */
export const MAX_TOOL_ROUNDS = 3;

export const EMPTY_REPLY_FALLBACK = "I couldn't generate a reply for that. Could you rephrase or give me more detail?";

const EMPTY_REPLY_INSTRUCTION =
  '\n\nThe previous turn produced no reply. Summarize the most recent tool result for the user in plain language. Do not call any tools.';
const WRAP_UP_INSTRUCTION =
  '\n\nYou have used the maximum number of tool calls for this turn. Summarize what you found for the user using the tool results already in context. Do not call any more tools.';

export interface ToolOutcome {
  ok: boolean;
  result: unknown;
}

export interface AgentDeps {
  model: ModelPort;
  /** Runs a server tool. Must not throw: failures come back as `ok: false`. */
  invokeTool(tool: ServerTool, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolOutcome>;
}

export interface AgentInput {
  system: string;
  /** Model-shaped history, already windowed, ending with the turn to answer. */
  history: ModelMessage[];
  model: ModelRef;
  fallbacks?: ModelRef[];
  serverTools: ServerTool[];
  /** Browser tools: the run pauses when the model calls one. */
  clientTools: ToolSpec[];
  /** Tool rounds already used by this turn before a pause. */
  roundsUsed?: number;
  /** Input plus output tokens allowed for the turn. Null means no cap. */
  perTurnTokenCap: number | null;
  maxOutputTokens?: number;
  /** Passages this turn may cite. Absent when the assistant uses no knowledge. */
  passages?: PassageBook;
  signal: AbortSignal;
}

export interface AgentUsage {
  inputTokens: number;
  outputTokens: number;
  /** Null when the model has no price in the registry. */
  costMicros: number | null;
}

export interface AgentResult {
  reason: RunStopReason;
  /** Turns to persist, in order: assistant turns and tool results. */
  messages: StoredMessage[];
  /** Client tool calls the run now waits for. Non-empty only with `awaiting_client_tool`. */
  pending: ToolCall[];
  roundsUsed: number;
  usage: AgentUsage;
  toolCallCount: number;
  /** The model that answered last; differs from the input when a fallback served the call. */
  provider: ProviderName;
  modelId: string;
  errorCode?: ErrorCode;
}

export type Emit = (event: RunEvent) => void;

/** Maps a gateway failure to the code and text a client sees. Provider text never reaches the client. */
export function publicError(error: unknown): { code: ErrorCode; message: string } {
  if (!(error instanceof ModelError)) return { code: 'internal', message: 'Something went wrong. Try again.' };
  switch (error.kind) {
    case 'rate_limited':
      return { code: 'rate_limited', message: 'The model provider is rate limiting requests. Try again shortly.' };
    case 'auth_failed':
      return { code: 'model_auth_failed', message: 'The model provider rejected the configured API key.' };
    case 'context_overflow':
      return { code: 'context_overflow', message: 'The conversation is too long for this model.' };
    case 'content_filtered':
      return { code: 'content_filtered', message: 'The model provider declined to answer this message.' };
    case 'timeout':
    case 'unavailable':
      return { code: 'model_unavailable', message: 'The model is not responding. Try again.' };
    default:
      return { code: 'internal', message: 'Something went wrong. Try again.' };
  }
}

/** JSON with object keys sorted, so `{a,b}` and `{b,a}` dedupe to one call. */
export function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) sorted[k] = (v as Record<string, unknown>)[k];
      return sorted;
    }
    return v;
  });
}

interface StepResult {
  text: string;
  citations: StoredCitation[];
  calls: (ToolCall & { argsError?: string })[];
}

/**
 * One user turn (v2.md §9.1): model step, tool execution, repeat, for at
 * most {@link MAX_TOOL_ROUNDS} rounds, then a final step without tools so the
 * user gets an answer rather than bare cards. Keeps v1's safeguards: tool
 * calls with the same name and arguments run once per turn, card results are
 * summarized before going back to the model, and an empty reply is retried
 * once without tools and then replaced with a fixed line.
 *
 * Calling a client tool pauses the turn: the result lists the pending calls
 * and the caller resumes with their results appended to the history.
 */
export async function runAgent(input: AgentInput, deps: AgentDeps, emit: Emit): Promise<AgentResult> {
  const { signal } = input;
  const history = [...input.history];
  const out: StoredMessage[] = [];
  const usage: AgentUsage = { inputTokens: 0, outputTokens: 0, costMicros: null };
  let provider: ProviderName = input.model.provider;
  let modelId = input.model.model;
  let rounds = input.roundsUsed ?? 0;
  let toolCallCount = 0;
  const clientNames = new Set(input.clientTools.map((t) => t.name));
  const serverByName = new Map(input.serverTools.map((t) => [t.name, t]));
  const tools: ToolSpec[] = [
    ...input.serverTools.map(({ name, description, parameters }) => ({ name, description, parameters })),
    ...input.clientTools.filter((t) => !serverByName.has(t.name)),
  ];
  const cache = new Map<string, { outcome: ToolOutcome; renderAs: string | null }>();
  // Shrinking the history is allowed once per turn, after a context overflow.
  let shrunk = false;

  const result = (reason: RunStopReason, extra: Partial<AgentResult> = {}): AgentResult => ({
    reason,
    messages: out,
    pending: [],
    roundsUsed: rounds,
    usage,
    toolCallCount,
    provider,
    modelId,
    ...extra,
  });
  const overBudget = () => input.perTurnTokenCap != null && usage.inputTokens + usage.outputTokens >= input.perTurnTokenCap;
  const fail = (error: unknown): AgentResult => {
    if (signal.aborted || (error instanceof ModelError && error.kind === 'cancelled')) return result('cancelled');
    const { code, message } = publicError(error);
    emit({ type: 'error', code, message, retryable: code === 'rate_limited' || code === 'model_unavailable' || code === 'internal' });
    return result('error', { errorCode: code });
  };

  /** Streams one model call. Text goes to the client as it arrives when `stream` is true. */
  const step = async (system: string, withTools: boolean): Promise<StepResult> => {
    const calls: StepResult['calls'] = [];
    let text = '';
    const cited = input.passages && new CitationStream(input.passages, (t) => emit({ type: 'message.delta', text: t }), (c) => emit({ type: 'citation', ...c }));
    const events: AsyncIterable<ModelEvent> = deps.model.stream({
      model: input.model,
      fallbacks: input.fallbacks,
      system,
      // A copy: the loop appends to `history` while the gateway may still read the request (retries, fallbacks).
      messages: withKnowledge(history, input.passages?.block ?? null),
      tools: withTools ? tools : [],
      maxOutputTokens: input.maxOutputTokens,
      signal,
    });
    for await (const e of events) {
      if (e.type === 'text-delta') {
        if (cited) cited.push(e.text);
        else {
          text += e.text;
          emit({ type: 'message.delta', text: e.text });
        }
      } else if (e.type === 'tool-call') {
        calls.push({ id: e.id, name: e.name, args: e.args, ...(e.argsError ? { argsError: e.argsError } : {}) });
      } else if (e.type === 'usage') {
        usage.inputTokens += e.input;
        usage.outputTokens += e.output;
        if (e.costMicros !== null) usage.costMicros = (usage.costMicros ?? 0) + e.costMicros;
      } else if (e.type === 'finish') {
        provider = e.provider;
        modelId = e.model;
      }
    }
    cited?.end();
    return { text: cited?.text ?? text, citations: cited?.citations ?? [], calls };
  };

  /** A step that retries once on context overflow with the older half of the history dropped. */
  const guardedStep = async (system: string, withTools: boolean): Promise<StepResult> => {
    try {
      return await step(system, withTools);
    } catch (error) {
      if (shrunk || !(error instanceof ModelError) || error.kind !== 'context_overflow') throw error;
      shrunk = true;
      const firstUser = history.findIndex((m, i) => i >= Math.floor(history.length / 2) && m.role === 'user');
      if (firstUser <= 0) throw error;
      history.splice(0, firstUser);
      return step(system, withTools);
    }
  };

  /** Ends the turn with text: retries an empty reply once, then uses the fixed line. */
  const answer = async (first: StepResult): Promise<AgentResult> => {
    let { text: reply, citations } = first;
    if (!reply.trim()) {
      const retry = await guardedStep(input.system + EMPTY_REPLY_INSTRUCTION, false);
      ({ text: reply, citations } = retry);
      if (!reply.trim()) {
        reply = EMPTY_REPLY_FALLBACK;
        emit({ type: 'message.delta', text: reply });
      }
    }
    out.push(spoken(reply, citations));
    return result('stop');
  };

  try {
    while (rounds < MAX_TOOL_ROUNDS) {
      if (signal.aborted) return result('cancelled');
      const current = await guardedStep(input.system, tools.length > 0);
      const { text, citations, calls } = current;
      if (signal.aborted) return result('cancelled');
      if (overBudget()) {
        if (text) out.push(spoken(text, citations));
        emit({ type: 'error', code: 'budget_exceeded', message: `Per-turn token budget reached (${input.perTurnTokenCap} tokens).`, retryable: false });
        return result('budget', { errorCode: 'budget_exceeded' });
      }
      if (!calls.length) return await answer(current);
      rounds++;

      const clientCalls = calls.filter((c) => clientNames.has(c.name) && !serverByName.has(c.name));
      if (clientCalls.length) {
        // Mixing client and server calls in one step is not supported: the client calls win (v1 behaviour).
        const valid = clientCalls.filter((c) => !c.argsError);
        const invalid = clientCalls.filter((c) => c.argsError);
        const assistant: StoredMessage = { role: 'assistant', toolCalls: clientCalls.map(({ id, name, args }) => ({ id, name, args })), ...(text ? { text } : {}) };
        out.push(citations.length ? { ...assistant, citations } : assistant);
        history.push(assistant);
        for (const c of invalid) {
          const msg: StoredMessage = { role: 'tool', callId: c.id, name: c.name, output: { error: argsErrorText(c.name, c.argsError!) }, isError: true };
          out.push(msg);
          history.push(msg);
        }
        if (valid.length) {
          for (const c of valid) emit({ type: 'client_tool.requested', callId: c.id, name: c.name, args: c.args });
          return result('awaiting_client_tool', { pending: valid.map(({ id, name, args }) => ({ id, name, args })) });
        }
        continue;
      }

      const assistant: StoredMessage = { role: 'assistant', toolCalls: calls.map(({ id, name, args }) => ({ id, name, args })), ...(text ? { text } : {}) };
      out.push(citations.length ? { ...assistant, citations } : assistant);
      history.push(assistant);

      // Group by name and arguments; run each group once, reusing earlier results of this turn.
      const groups = new Map<string, typeof calls>();
      for (const c of calls) {
        const key = `${c.name}::${stableStringify(c.args)}`;
        groups.set(key, [...(groups.get(key) ?? []), c]);
      }
      const fresh = [...groups].filter(([key]) => !cache.has(key));
      for (const [, [first]] of fresh) {
        emit({ type: 'tool.started', callId: first!.id, name: first!.name, display: { renderAs: serverByName.get(first!.name)?.renderAs ?? null } });
      }
      await Promise.all(
        fresh.map(async ([key, [first]]) => {
          const tool = serverByName.get(first!.name);
          let outcome: ToolOutcome;
          if (first!.argsError) outcome = { ok: false, result: { error: argsErrorText(first!.name, first!.argsError) } };
          else if (!tool) outcome = { ok: false, result: { error: `Unknown tool: ${first!.name}` } };
          else outcome = await deps.invokeTool(tool, first!.args, signal);
          cache.set(key, { outcome, renderAs: tool?.renderAs ?? null });
        }),
      );
      if (signal.aborted) return result('cancelled');
      for (const [key, [first]] of fresh) {
        const { outcome, renderAs } = cache.get(key)!;
        toolCallCount++;
        emit({ type: 'tool.completed', callId: first!.id, name: first!.name, status: outcome.ok ? 'ok' : 'error', display: { renderAs } });
        if (outcome.ok && renderAs) emit({ type: 'ui.part', component: renderAs, props: outcome.result });
      }
      // Every call id gets a result, duplicates included, so the model sees all of its calls resolved.
      for (const [key, group] of groups) {
        const { outcome, renderAs } = cache.get(key)!;
        for (const c of group) {
          const stored: StoredMessage = { role: 'tool', callId: c.id, name: c.name, output: outcome.result, isError: !outcome.ok, renderAs };
          out.push(stored);
          history.push({ role: 'tool', callId: c.id, name: c.name, output: outcome.ok && renderAs ? summarizeForModel(outcome.result) : outcome.result, isError: !outcome.ok });
        }
      }
    }

    // Out of tool rounds: one step without tools, so the model narrates what it found.
    if (signal.aborted) return result('cancelled');
    const wrap = await guardedStep(input.system + WRAP_UP_INSTRUCTION, false);
    if (signal.aborted) return result('cancelled');
    out.push(spoken(wrap.text || EMPTY_REPLY_FALLBACK, wrap.citations));
    if (!wrap.text) emit({ type: 'message.delta', text: EMPTY_REPLY_FALLBACK });
    return result('max_steps');
  } catch (error) {
    return fail(error);
  }
}

function spoken(text: string, citations: StoredCitation[]): StoredMessage {
  return { role: 'assistant', text, ...(citations.length ? { citations } : {}) };
}

/**
 * The request's messages: a copy, with the passages in front of the question
 * they were found for. Not in the system prompt, for two reasons: everything
 * after a changed system prompt misses the provider's prompt cache, and text
 * from a crawled page should not carry the system prompt's authority.
 */
function withKnowledge(history: ModelMessage[], block: string | null): ModelMessage[] {
  const messages = [...history];
  if (!block) return messages;
  const i = messages.map((m) => m.role).lastIndexOf('user');
  const question = messages[i];
  if (question?.role === 'user') messages[i] = { ...question, text: `${block}\n\n${question.text}` };
  return messages;
}

function argsErrorText(name: string, error: string) {
  return `Invalid arguments for tool ${name}: ${error}. Retry the tool call with valid JSON arguments matching the tool's schema.`;
}
