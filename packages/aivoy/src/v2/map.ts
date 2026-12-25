import type { RunEvent, WireMessage } from './wire';
import type { Message, MessagePart, ToolCallRecord } from '../core/types';

/** A server message as the widget shows it. */
export function fromWire(m: WireMessage): Message {
  const parts: MessagePart[] = [];
  const toolCalls: ToolCallRecord[] = [];
  for (const p of m.parts) {
    if (p.type === 'text') parts.push({ kind: 'text', text: p.text, ...(p.citations?.length ? { citations: p.citations } : {}) });
    else if (p.type === 'ui') parts.push({ kind: 'card', card: { type: p.component, data: p.props } });
    else if (p.type === 'tool') toolCalls.push({ id: p.callId, name: p.name, args: undefined, status: p.status === 'ok' ? 'done' : 'error' });
  }
  return { id: m.id, role: m.role, parts, ...(toolCalls.length ? { toolCalls } : {}), createdAt: Date.parse(m.createdAt) };
}

/**
 * Folds one run event into the assistant message being streamed. Returns a
 * new message (the store compares by reference). A delta joins the text part
 * before it only when the previous event was a delta or a citation, so text after a
 * tool or card starts a new part, as in the v1 engine.
 */
export function applyEvent(msg: Message, event: RunEvent, previous: RunEvent['type'] | null): Message {
  switch (event.type) {
    case 'message.delta': {
      const parts = msg.parts.slice();
      const last = parts.at(-1);
      if (last?.kind === 'text' && (previous === 'message.delta' || previous === 'citation')) parts[parts.length - 1] = { ...last, text: last.text + event.text };
      else parts.push({ kind: 'text', text: event.text });
      return { ...msg, parts };
    }
    case 'citation': {
      const last = msg.parts.at(-1);
      if (last?.kind !== 'text') return msg;
      const { type: _type, ...citation } = event;
      return { ...msg, parts: [...msg.parts.slice(0, -1), { ...last, citations: [...(last.citations ?? []), { ...citation, offset: last.text.length }] }] };
    }
    case 'tool.started':
      return { ...msg, toolCalls: upsertTool(msg.toolCalls, { id: event.callId, name: event.name, args: undefined, status: 'running' }) };
    case 'tool.completed':
      return { ...msg, toolCalls: upsertTool(msg.toolCalls, { id: event.callId, name: event.name, args: undefined, status: event.status === 'ok' ? 'done' : 'error' }) };
    case 'client_tool.requested':
      return { ...msg, toolCalls: upsertTool(msg.toolCalls, { id: event.callId, name: event.name, args: event.args, status: 'running' }) };
    case 'ui.part':
      return { ...msg, parts: [...msg.parts, { kind: 'card', card: { type: event.component, data: event.props } }] };
    case 'error':
      return { ...msg, parts: [...msg.parts, { kind: 'error', error: event.message }] };
    case 'run.completed':
      return event.reason === 'awaiting_client_tool' ? msg : { ...msg, pending: false };
    default:
      return msg;
  }
}

function upsertTool(list: ToolCallRecord[] | undefined, record: ToolCallRecord): ToolCallRecord[] {
  const current = list ?? [];
  const i = current.findIndex((t) => t.id === record.id);
  if (i === -1) return [...current, record];
  const next = current.slice();
  next[i] = { ...current[i]!, status: record.status, ...(record.args !== undefined ? { args: record.args } : {}) };
  return next;
}
