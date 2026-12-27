import type { ModelEvent } from './types';

/** Tool calls written into the text channel instead of the tool_calls field. */
const LEAK_STREAMING =
  /<function\s*=|<tool\s*=|^\[tool:|^\{"?function|<\|python_tag\|>|<\|tool_call\|>|<\|begin_of_tool|<\|tool_response\|>/i;
/** Python-style calls such as `getStays(city="Goa")`, checked once the step ends. */
const LEAK_FINAL = /(?:^|\n)\s*\w+\(\s*\w+\s*=/;
/** Text held back while deciding whether it is a leaked tool call. Small, so streaming still feels live. */
const BUFFER_CHARS = 120;

const RETRY_INSTRUCTION =
  '\n\nCall tools only through the structured tool_calls field. Never write a tool call, function syntax or tool tags as text.';

/**
 * `tool-call-leak` plugin (v2.md §10.3, model-family plugins). Some
 * open-weight models write tool calls as text. Holds back the first
 * {@link BUFFER_CHARS} characters; if they look like a leaked call, drops the
 * step's text and repeats the step once with a corrective instruction.
 * Usage from both calls is reported. If the repeat leaks too, no text is
 * emitted, and the agent's empty-reply handling takes over.
 */
export async function* leakGuard(run: (systemSuffix: string) => AsyncGenerator<ModelEvent>): AsyncGenerator<ModelEvent> {
  for (let pass = 0; pass < 2; pass++) {
    const last = pass === 1;
    let buffer = '';
    let flushed = false;
    let leaked = false;
    let text = '';
    let toolCalls = 0;
    let finish: ModelEvent | null = null;
    const usage: ModelEvent[] = [];

    for await (const event of run(pass === 0 ? '' : RETRY_INSTRUCTION)) {
      if (event.type === 'text-delta') {
        text += event.text;
        if (leaked) continue;
        if (flushed) {
          yield event;
          continue;
        }
        buffer += event.text;
        if (LEAK_STREAMING.test(buffer)) {
          leaked = true;
          continue;
        }
        if (buffer.length >= BUFFER_CHARS) {
          flushed = true;
          yield { type: 'text-delta', text: buffer };
        }
      } else if (event.type === 'tool-call') {
        toolCalls += 1;
        yield event;
      } else if (event.type === 'usage') {
        usage.push(event);
      } else {
        finish = event;
      }
    }

    if (!leaked && !flushed && toolCalls === 0 && (LEAK_STREAMING.test(text) || LEAK_FINAL.test(text))) leaked = true;
    yield* usage;
    // Real tool calls already went out; repeating the step would duplicate them. Drop only the leaked text.
    if (!leaked || toolCalls > 0) {
      if (!leaked && !flushed && buffer) yield { type: 'text-delta', text: buffer };
      if (finish) yield finish;
      return;
    }
    if (last) {
      if (finish) yield { ...finish, reason: 'stop' } as ModelEvent;
      return;
    }
  }
}
