import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type ReactNode,
} from 'react';
import type {
  AssistantConfig,
  ChatAdapter,
  ConciergeEvent,
  Message,
  PersistenceConfig,
  ThemeConfig,
  Tool,
} from './types';
import { ToolRegistry } from './toolRegistry';
import { runTurn } from './engine';
import { createConciergeStore, type ConciergeStore } from './store';
import { loadThread, saveThread, clearThread } from './persistence';
import type { Readiness } from './readiness';
import { V2Engine } from '../v2/engine';
import type { V2Client } from '../v2/client';

interface ProviderValue {
  store: ConciergeStore;
  send: (text: string) => void;
  stop: () => void;
  clear: () => void;
  assistant: AssistantConfig;
  theme: ThemeConfig;
  context: Record<string, unknown>;
  cardComponents: Record<string, React.ComponentType<{ data: unknown }>>;
  readiness?: Pick<Readiness, 'waking' | 'subscribe'>;
}

const Ctx = createContext<ProviderValue | null>(null);

/**
 * v2 mode: the aivoy runtime holds the conversation. Pass the client and a
 * key that namespaces the stored conversation id (one per publishable key).
 */
export interface CloudConfig {
  client: V2Client;
  storageKey: string;
  /** Receives the engine once created, for `refresh()` after the visitor signs in. */
  onEngine?: (engine: V2Engine) => void;
}

export interface ConciergeProviderProps {
  /** v1 mode: the widget holds history and streams each turn through this adapter. */
  adapter?: ChatAdapter;
  /** v2 mode. Takes precedence over `adapter`; `persistence` does not apply. */
  cloud?: CloudConfig;
  assistant: AssistantConfig;
  context?: Record<string, unknown>;
  tools?: Tool<any, any>[];
  theme?: ThemeConfig;
  persistence?: PersistenceConfig;
  cards?: Record<string, React.ComponentType<{ data: unknown }>>;
  onEvent?: (event: ConciergeEvent) => void;
  /** Tells a waiting visitor that the chat service is starting. With `cloud`, the client's own is used. */
  readiness?: Pick<Readiness, 'waking' | 'subscribe'>;
  children: ReactNode;
}

export function ConciergeProvider(props: ConciergeProviderProps) {
  const {
    adapter,
    cloud,
    assistant,
    context = {},
    tools = [],
    theme = {},
    persistence = { strategy: 'local' },
    cards = {},
    onEvent,
    readiness = cloud?.client.readiness ?? undefined,
    children,
  } = props;

  const store = useMemo(() => createConciergeStore(), []);
  const registry = useMemo(() => new ToolRegistry(tools), [tools]);
  const abortRef = useRef<AbortController | null>(null);
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;
  if (!adapter && !cloud) throw new Error('ConciergeProvider: pass `adapter` (v1) or `cloud` (v2)');

  const contextRef = useRef(context);
  contextRef.current = context;
  const engine = useMemo(
    () =>
      cloud
        ? new V2Engine({
            client: cloud.client,
            store,
            registry,
            get context() {
              return contextRef.current;
            },
            emit: (e) => onEventRef.current?.(e),
            storageKey: cloud.storageKey,
          })
        : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cloud?.client, cloud?.storageKey, store, registry],
  );

  // v2: restore the conversation from the server.
  useEffect(() => {
    if (!engine) return;
    cloud?.onEngine?.(engine);
    void engine.hydrate();
    return () => engine.stop();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine]);

  // v1: hydrate from persistence on mount.
  useEffect(() => {
    if (engine) return;
    let cancelled = false;
    void (async () => {
      const stored = await loadThread(persistence);
      if (!cancelled && stored.length > 0) {
        store.getState().setMessages(stored);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // v1: persist on every messages change.
  useEffect(() => {
    if (engine) return;
    return store.subscribe((state, prev) => {
      if (state.messages !== prev.messages) {
        saveThread(persistence, state.messages);
      }
    });
  }, [store, persistence, engine]);

  const emit = (event: ConciergeEvent) => {
    onEventRef.current?.(event);
  };

  const send = (text: string) => {
    if (engine) {
      void engine.send(text);
      return;
    }
    const trimmed = text.trim();
    if (!trimmed) return;
    if (store.getState().isStreaming) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const userMsg: Message = {
      id: `u_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      role: 'user',
      parts: [{ kind: 'text', text: trimmed }],
      createdAt: Date.now(),
    };

    store.getState().appendMessage(userMsg);
    store.getState().setStreaming(true);
    store.getState().setError(null);
    emit({ type: 'message_sent', text: trimmed });

    const history = store.getState().messages;

    void runTurn(
      history,
      { adapter: adapter!, registry, context, assistant, emit },
      {
        upsertAssistant: (m) => store.getState().upsertAssistant(m),
        finalize: (id) => store.getState().finalize(id),
      },
      controller.signal,
    ).finally(() => {
      store.getState().setStreaming(false);
    });
  };

  const stop = () => {
    if (engine) return engine.stop();
    abortRef.current?.abort();
    store.getState().setStreaming(false);
  };

  const clear = () => {
    if (engine) return engine.clear();
    abortRef.current?.abort();
    store.getState().reset();
    clearThread(persistence);
  };

  const value: ProviderValue = {
    store,
    send,
    stop,
    clear,
    assistant,
    theme,
    context,
    cardComponents: cards,
    readiness,
  };

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useConciergeContext(): ProviderValue {
  const v = useContext(Ctx);
  if (!v) throw new Error('useConcierge must be used inside <ConciergeProvider>');
  return v;
}
