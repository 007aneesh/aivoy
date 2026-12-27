import type { ModelMessage as SdkMessage, ToolSet } from 'ai';
import { jsonSchema, streamText, tool } from 'ai';
import { classifyError, ModelError } from './errors';
import type { ModelFactory } from './providers';
import { costMicros, modelInfo } from './registry';
import type { FinishReason, ModelEvent, ModelMessage, ModelRef, ToolSpec } from './types';

function toSdkMessages(messages: ModelMessage[]): SdkMessage[] {
  return messages.map((m): SdkMessage => {
    if (m.role === 'user') return { role: 'user', content: m.text };
    if (m.role === 'assistant') {
      const parts: Exclude<Extract<SdkMessage, { role: 'assistant' }>['content'], string> = [];
      if (m.text) parts.push({ type: 'text', text: m.text });
      for (const c of m.toolCalls ?? []) parts.push({ type: 'tool-call', toolCallId: c.id, toolName: c.name, input: c.args });
      return { role: 'assistant', content: parts };
    }
    // Text goes as text: as JSON, every line break and quote in it would be escaped.
    const value = m.output === undefined ? null : (JSON.parse(JSON.stringify(m.output)) as never);
    return {
      role: 'tool',
      content: [{ type: 'tool-result', toolCallId: m.callId, toolName: m.name, output: m.isError ? { type: 'error-json', value } : typeof value === 'string' ? { type: 'text', value } : { type: 'json', value } }],
    };
  });
}

/** Tools without `execute`: the SDK returns every call to us and never runs anything. */
function toSdkTools(tools: ToolSpec[]): ToolSet {
  const set: ToolSet = {};
  for (const t of tools) set[t.name] = tool({ description: t.description, inputSchema: jsonSchema(t.parameters as never) });
  return set;
}

const FINISH: Record<string, FinishReason> = {
  stop: 'stop',
  length: 'length',
  'tool-calls': 'tool_calls',
  'content-filter': 'content_filter',
  error: 'error',
};

/**
 * One model step through the AI SDK, translated to {@link ModelEvent}s.
 * Retries are left to the gateway (`maxRetries: 0`) so they happen only
 * before output reaches the user.
 */
export async function* streamOnce(
  factory: ModelFactory,
  ref: ModelRef,
  req: { system: string; messages: ModelMessage[]; tools: ToolSpec[]; maxOutputTokens?: number },
  signal: AbortSignal,
): AsyncGenerator<ModelEvent> {
  const info = modelInfo(ref.provider, ref.model);
  let model;
  try {
    model = factory(ref);
  } catch (e) {
    throw classifyError(e, ref.provider);
  }
  const result = streamText({
    model,
    system: req.system,
    messages: toSdkMessages(req.messages),
    ...(req.tools.length ? { tools: toSdkTools(req.tools) } : {}),
    maxOutputTokens: req.maxOutputTokens ?? info.maxOutput,
    ...(info.thinkingLevel ? { providerOptions: { google: { thinkingConfig: { thinkingLevel: info.thinkingLevel } } } } : {}),
    maxRetries: 0,
    abortSignal: signal,
    // Errors arrive as `error` parts and are classified below; the default handler prints them to stderr.
    onError: () => {},
  });

  let finish: FinishReason = 'stop';
  let sawToolCall = false;
  for await (const part of result.fullStream) {
    switch (part.type) {
      case 'text-delta':
        if (part.text) yield { type: 'text-delta', text: part.text };
        break;
      case 'tool-call': {
        sawToolCall = true;
        const call = part as { toolCallId: string; toolName: string; input: unknown; invalid?: boolean; error?: unknown };
        const args = call.input && typeof call.input === 'object' && !Array.isArray(call.input) ? (call.input as Record<string, unknown>) : {};
        const argsError = call.invalid ? (call.error instanceof Error ? call.error.message : 'arguments are not valid JSON for the schema') : undefined;
        yield { type: 'tool-call', id: call.toolCallId, name: call.toolName, args, ...(argsError ? { argsError } : {}) };
        break;
      }
      case 'finish-step': {
        const u = part.usage;
        const usage = { input: u.inputTokens ?? 0, output: u.outputTokens ?? 0, cachedInput: u.inputTokenDetails?.cacheReadTokens ?? undefined };
        yield { type: 'usage', ...usage, costMicros: costMicros(info, usage) };
        finish = FINISH[part.finishReason] ?? 'stop';
        break;
      }
      case 'error':
        throw classifyError(part.error, ref.provider);
      case 'abort':
        throw new ModelError('cancelled', part.reason ?? 'aborted', { provider: ref.provider });
      default:
        break;
    }
  }
  if (sawToolCall && finish === 'stop') finish = 'tool_calls';
  yield { type: 'finish', reason: finish, model: ref.model, provider: ref.provider };
}
