import type { ClientToolDef, RunEvent } from './wire';
import { zodToJsonSchema } from '../adapters/util';
import type { ConciergeEvent, Message } from '../core/types';
import type { ToolRegistry } from '../core/toolRegistry';
import type { ConciergeStore } from '../core/store';
import { abortable } from '../core/readiness';
import { V2Error, type StreamedEvent, type V2Client } from './client';
import { applyEvent, fromWire } from './map';

export interface V2EngineDeps {
  client: V2Client;
  store: ConciergeStore;
  registry: ToolRegistry;
  context: Record<string, unknown>;
  emit: (event: ConciergeEvent) => void;
  /** Keeps the open conversation's id across reloads. Default `localStorage`; null keeps it in memory. */
  storage?: Storage | null;
  /** Namespaces the stored conversation id (one per key). */
  storageKey: string;
}

/**
 * The v2 turn engine. The server owns history and runs the model and its
 * server tools; the widget sends one message, folds the run's events into
 * the assistant message, runs browser tools the model asks for, and posts
 * their results. A reload restores the conversation and resumes a run that
 * is still going.
 */
export class V2Engine {
  private conversationId: string | null = null;
  private runId: string | null = null;
  private controller: AbortController | null = null;
  private creating: Promise<string> | null = null;
  /** The restore in progress. Never rejects. */
  private loading: Promise<void> = Promise.resolve();
  /** Messages on screen that wait for the restore, which must not remove them. */
  private readonly queued = new Set<string>();
  /** Raised by `clear`, so a slow answer for the old conversation is dropped. */
  private epoch = 0;
  private readonly storage: Storage | null;

  constructor(private readonly deps: V2EngineDeps) {
    this.storage = deps.storage === undefined ? (typeof window !== 'undefined' ? safeLocalStorage() : null) : deps.storage;
    this.conversationId = this.read();
  }

  /**
   * Restores the stored conversation, and follows its run if one is still
   * going. An identified visitor with no stored conversation (a new device)
   * gets their most recent one. A message sent meanwhile waits for this and
   * joins the restored conversation.
   */
  async hydrate(): Promise<void> {
    // A head start on the first message, for a chat service that sleeps.
    void this.deps.client.readiness?.check().catch(() => {});
    const loading = this.loading.then(() => this.load());
    this.loading = loading.then(
      () => {},
      () => {},
    );
    const activeRunId = await loading;
    if (activeRunId && !this.deps.store.getState().isStreaming) {
      this.runId = activeRunId;
      await this.drive((signal) => this.deps.client.follow(activeRunId, 0, signal), this.newAssistant());
    }
  }

  /** Loads the conversation into the store. Returns its run when one is still going. */
  private async load(): Promise<string | null> {
    const { store, client } = this.deps;
    const epoch = this.epoch;
    const show = (messages: Message[]) => store.getState().setMessages([...messages, ...store.getState().messages.filter((m) => this.queued.has(m.id))]);
    try {
      if (!this.conversationId) {
        await client.connect();
        const latest = client.userId ? (await client.listConversations()).conversations[0] : undefined;
        if (epoch !== this.epoch || !latest) return null;
        this.remember(latest.id);
      }
      const convo = await client.getConversation(this.conversationId!);
      if (epoch !== this.epoch) return null;
      let messages = convo.messages.map(fromWire);
      if (convo.activeRunId) {
        // The run's events rebuild its assistant message; drop the stored partial so it does not show twice.
        const lastUser = messages.map((m) => m.role).lastIndexOf('user');
        messages = messages.slice(0, lastUser + 1);
      }
      show(messages);
      return convo.activeRunId ?? null;
    } catch (e) {
      if (epoch !== this.epoch) return null;
      // Gone (retention, other user, new session): start fresh on the next message.
      if (this.conversationId && e instanceof V2Error && (e.status === 404 || e.status === 403)) {
        this.forgetConversation();
        show([]);
      } else this.report(e);
      return null;
    } finally {
      this.queued.clear();
    }
  }

  send(text: string): Promise<void> {
    const trimmed = text.trim();
    const { store, emit } = this.deps;
    if (!trimmed || store.getState().isStreaming) return Promise.resolve();
    const id = localId('u');
    store.getState().appendMessage({ id, role: 'user', parts: [{ kind: 'text', text: trimmed }], createdAt: Date.now() });
    emit({ type: 'message_sent', text: trimmed });
    const assistant = this.newAssistant();
    this.queued.add(id).add(assistant.id);
    return this.drive(async function* (this: V2Engine, signal: AbortSignal) {
      await abortable(this.loading, signal);
      this.queued.clear();
      const conversationId = await abortable(this.ensureConversation(), signal);
      yield* this.deps.client.sendMessage(conversationId, trimmed, this.clientTools(), signal);
    }.bind(this), assistant);
  }

  /** Stops the answer: aborts the stream and cancels the run on the server. */
  stop(): void {
    this.controller?.abort();
    const runId = this.runId;
    if (runId) void this.deps.client.cancel(runId).catch(() => {});
    this.deps.store.getState().setStreaming(false);
  }

  /** Starts a new conversation. The old one stays on the server. */
  clear(): void {
    this.stop();
    this.epoch++;
    this.creating = null;
    this.forgetConversation();
    this.deps.store.getState().reset();
  }

  /** Re-reads the conversation after the visitor signs in (their past conversations become visible). */
  async refresh(): Promise<void> {
    if (!this.deps.store.getState().isStreaming) await this.hydrate();
  }

  // ---------------------------------------------------------------------------

  /**
   * Runs one stream to its end, folding events into `assistant`, and keeps
   * going while the run pauses for browser tools.
   */
  private async drive(open: (signal: AbortSignal) => AsyncIterable<StreamedEvent>, assistant: Message): Promise<void> {
    const { store, emit } = this.deps;
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    store.getState().setStreaming(true);
    store.getState().setError(null);
    let msg = assistant;
    let previous: RunEvent['type'] | null = null;
    const show = () => store.getState().upsertAssistant(msg);
    show();

    try {
      let stream = open(controller.signal);
      while (true) {
        const requested: { callId: string; name: string; args: Record<string, unknown> }[] = [];
        let paused = false;
        for await (const { event } of stream) {
          if (event.type === 'run.started') this.runId = event.runId;
          if (event.type === 'client_tool.requested') requested.push(event);
          if (event.type === 'error') {
            store.getState().setError(event.message);
            emit({ type: 'error', error: event.message });
          }
          if (event.type === 'run.completed' && event.reason === 'awaiting_client_tool') paused = true;
          msg = applyEvent(msg, event, previous);
          previous = event.type;
          show();
        }
        if (!paused || controller.signal.aborted) break;
        const results = await this.runTools(requested, controller.signal);
        msg = { ...msg, toolCalls: (msg.toolCalls ?? []).map((t) => results.find((r) => r.callId === t.id) ? { ...t, status: results.find((r) => r.callId === t.id)!.isError ? 'error' : 'done' } : t) };
        show();
        previous = null;
        stream = this.deps.client.submitToolResults(this.runId!, results, controller.signal);
      }
      if (!controller.signal.aborted) emit({ type: 'message_received', message: msg });
    } catch (e) {
      if (!controller.signal.aborted) {
        const text = describe(e);
        msg = { ...msg, parts: [...msg.parts, { kind: 'error', error: text }] };
        store.getState().setError(text);
        emit({ type: 'error', error: text });
      }
    } finally {
      msg = { ...msg, pending: false };
      show();
      if (this.controller === controller) {
        this.controller = null;
        this.runId = null;
        store.getState().setStreaming(false);
      }
    }
  }

  private async runTools(requested: { callId: string; name: string; args: Record<string, unknown> }[], signal: AbortSignal) {
    const { registry, context, emit } = this.deps;
    return Promise.all(
      requested.map(async (call) => {
        emit({ type: 'tool_call', name: call.name, args: call.args });
        const out = await registry.run(call.name, call.args, { context, signal });
        if (out.ok) {
          emit({ type: 'tool_result', name: call.name, result: out.result });
          return { callId: call.callId, output: out.result, isError: false };
        }
        emit({ type: 'tool_error', name: call.name, error: out.error });
        return { callId: call.callId, output: { error: out.error }, isError: true };
      }),
    );
  }

  private clientTools(): ClientToolDef[] {
    return this.deps.registry.list().map((t) => ({
      name: t.name,
      description: t.description,
      parameters: (t.parameters ?? (t.input ? zodToJsonSchema(t.input) : { type: 'object', properties: {} })) as Record<string, unknown>,
    }));
  }

  /** The open conversation, or a new one. Callers share one creation. */
  private async ensureConversation(): Promise<string> {
    if (this.conversationId) return this.conversationId;
    const epoch = this.epoch;
    const creating = (this.creating ??= this.deps.client.createConversation().then((c) => {
      if (epoch === this.epoch) this.remember(c.id);
      return c.id;
    }));
    try {
      return await creating;
    } finally {
      if (this.creating === creating) this.creating = null;
    }
  }

  private remember(id: string) {
    this.conversationId = id;
    try {
      this.storage?.setItem(this.key(), id);
    } catch {
      // Storage blocked: the conversation lasts for this page.
    }
  }

  private newAssistant(): Message {
    return { id: localId('a'), role: 'assistant', parts: [], pending: true, createdAt: Date.now() };
  }

  private forgetConversation() {
    this.conversationId = null;
    try {
      this.storage?.removeItem(this.key());
    } catch {
      // Ignore.
    }
  }

  private read(): string | null {
    try {
      return this.storage?.getItem(this.key()) ?? null;
    } catch {
      return null;
    }
  }

  private key() {
    return `aivoy:v2:conversation:${this.deps.storageKey}`;
  }

  private report(e: unknown) {
    const text = describe(e);
    this.deps.store.getState().setError(text);
    this.deps.emit({ type: 'error', error: text });
  }
}

/** The message a visitor sees for a failure. */
export function describe(e: unknown): string {
  if (e instanceof V2Error) {
    if (e.code === 'rate_limited' && e.retryAfterSec) return `Too many messages. Try again in ${e.retryAfterSec} s.`;
    return e.message;
  }
  return 'Could not reach the assistant. Check your connection and try again.';
}

function localId(prefix: string) {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function safeLocalStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}
