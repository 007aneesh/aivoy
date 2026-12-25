/**
 * Standalone IIFE bundle. Loaded by the cloud's <script src="…/embed/loader.js">.
 * Bundles React + ReactDOM + the widget so a host site does NOT need React.
 *
 * Exposes `window.Aivoy.mount({ token, host, target?, theme?, cards?, protocol?, getUserToken? })`,
 * plus `Aivoy.identify()` and `Aivoy.logout()` for the v2 protocol.
 *
 * Protocol v2 (opt in with `protocol: 'v2'` or `data-protocol="v2"` on the
 * loader): the aivoy runtime keeps the conversation, so it follows the
 * visitor across reloads and, once identified, across devices. v1 stays the
 * default.
 *
 * Custom cards from non-React sites:
 *
 *   <script>
 *     window.aivoyCards = {
 *       eventCard: (data) => `<a class="my-event" href="${data.url}">${data.title}</a>`,
 *       // OR return an HTMLElement:
 *       // weather: (data) => { const el=document.createElement('div'); el.textContent=data.temp; return el; }
 *     };
 *   </script>
 *   <script src="…/embed/loader.js" data-token="pk_…" async></script>
 */
import { createElement, useEffect, useRef, type ComponentType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Concierge } from './ui/Concierge';
import { proxyAdapter } from './adapters/proxy';
import { Readiness } from './core/readiness';
import { V2Client } from './v2/client';
import type { V2Engine } from './v2/engine';
import { resolveBuiltinClientTools } from './standalone-tools';
import type { ThemeConfig, Tool } from './core/types';
import styles from './ui/styles.css?inline';

type VanillaCardRenderer = (data: unknown) => string | HTMLElement | null | undefined;

interface MountOptions {
  /** Public token (`pk_…`). Required. */
  token: string;
  /** aivoy cloud base URL. Defaults to the script's own origin. */
  host?: string;
  /** Where to mount. CSS selector, element, or omitted (creates a div on body). */
  target?: string | HTMLElement;
  /** Theme overrides applied on top of the assistant's saved theme. */
  theme?: ThemeConfig;
  /**
   * Custom card renderers keyed by `cardType`. Each takes the tool result
   * `data` and returns an HTML string OR an HTMLElement. Overrides built-in
   * cards (`listingCards`, `productCards`, `link`) when keys match.
   */
  cards?: Record<string, VanillaCardRenderer>;
  /** Wire protocol. Default `v1`. */
  protocol?: 'v1' | 'v2';
  /**
   * v2 only. Returns an identity token for the signed-in visitor, signed by
   * your server with `@aivoy/server`, or null when nobody is signed in.
   * Called when a session starts and on `Aivoy.identify()`.
   */
  getUserToken?: () => Promise<string | null> | string | null;
}

/** The v2 widget on the page, for `identify` and `logout`. */
let active: { client: V2Client; engine: V2Engine | null } | null = null;

interface AssistantConfigPayload {
  name: string;
  avatarUrl?: string | null;
  greeting?: string | null;
  suggestedPrompts?: string[];
  theme?: ThemeConfig;
  /** Built-in browser-capability tools the cloud has enabled for this tenant. */
  enabledClientTools?: string[];
}

const STYLE_ID = 'aivoy-styles';
const ROOT_ID = 'aivoy-root';

const mounted = new Map<HTMLElement, Root>();

async function mount(opts: MountOptions): Promise<void> {
  if (typeof document === 'undefined') return;
  if (!opts.token) throw new Error('Aivoy.mount: token is required');

  const host = (opts.host ?? deriveHostFromCurrentScript() ?? '').replace(/\/$/, '');
  if (!host) {
    throw new Error('Aivoy.mount: host could not be derived; pass it explicitly');
  }

  injectStyles();
  const container = resolveContainer(opts.target);
  if (mounted.has(container)) {
    // Re-mount safely.
    mounted.get(container)!.unmount();
    mounted.delete(container);
  }

  const v2 = opts.protocol === 'v2';
  // Starts at page load, so a sleeping chat service has a head start on the
  // first message. The config comes from the console and does not wait for it.
  const readiness = new Readiness({ url: `${host}/embed/v1/ready` });
  void readiness.check().catch(() => {});
  const config = await fetchConfig(host, opts.token);
  let client: V2Client | null = null;
  if (v2) {
    // The console forwards /embed/v2/* to the runtime's /v2/*.
    client = new V2Client({ host: `${host}/embed`, publishableKey: opts.token, getUserToken: opts.getUserToken, fetch: readiness.fetch });
    active = { client, engine: null };
  }
  const theme = { ...(config.theme ?? {}), ...(opts.theme ?? {}) };

  const adapter = v2
    ? undefined
    : proxyAdapter({
        url: `${host}/embed/v1/chat`,
        headers: () => ({ Authorization: `Bearer ${opts.token}` }),
        fetch: readiness.fetch,
      });
  const cloud = client
    ? {
        client,
        storageKey: opts.token.slice(0, 16),
        onEngine: (engine: V2Engine) => {
          if (active?.client === client) active.engine = engine;
        },
      }
    : undefined;

  const root = createRoot(container);
  mounted.set(container, root);

  const cards = buildCardComponents({
    ...readGlobalCards(),
    ...(opts.cards ?? {}),
  })

  root.render(
    <Concierge
      adapter={adapter}
      cloud={cloud}
      assistant={{
        name: config.name,
        avatarUrl: config.avatarUrl ?? undefined,
        greeting: config.greeting ?? undefined,
        suggestedPrompts: config.suggestedPrompts ?? [],
      }}
      theme={theme}
      cards={cards}
      readiness={readiness}
      tools={mergeClientTools(config.enabledClientTools ?? [])}
      persistence={{ strategy: 'local', key: `aivoy:${opts.token.slice(0, 12)}` }}
    />,
  );
}

/**
 * v2: attaches the visitor who just signed in (the widget calls
 * `getUserToken`), then reloads the conversation so their history shows.
 */
async function identify(): Promise<void> {
  if (!active) throw new Error('Aivoy.identify: no v2 widget is mounted (mount with protocol "v2")');
  await active.client.identify();
  await active.engine?.refresh();
}

/** v2: forgets the session and starts an empty conversation, for sign-out on a shared computer. */
function logout(): void {
  if (!active) return;
  active.client.logout();
  active.engine?.clear();
}

function readGlobalCards(): Record<string, VanillaCardRenderer> {
  if (typeof window === 'undefined') return {};
  const fromGlobal = (window as unknown as { aivoyCards?: unknown }).aivoyCards;
  if (!fromGlobal || typeof fromGlobal !== 'object') return {};
  const out: Record<string, VanillaCardRenderer> = {};
  for (const [k, v] of Object.entries(fromGlobal as Record<string, unknown>)) {
    if (typeof v === 'function') out[k] = v as VanillaCardRenderer;
  }
  return out;
}

function buildCardComponents(
  vanilla: Record<string, VanillaCardRenderer>,
): Record<string, ComponentType<{ data: unknown }>> {
  const out: Record<string, ComponentType<{ data: unknown }>> = {};
  for (const [type, render] of Object.entries(vanilla)) {
    out[type] = function VanillaCardWrapper({ data }: { data: unknown }) {
      const ref = useRef<HTMLDivElement>(null);
      useEffect(() => {
        const el = ref.current;
        if (!el) return;
        const result = render(data);
        el.innerHTML = '';
        if (result == null) return;
        if (typeof result === 'string') el.innerHTML = result;
        else if (result instanceof HTMLElement) el.appendChild(result);
      }, [data]);
      return createElement('div', { className: 'aivoy-card-custom', ref });
    };
  }
  return out;
}

/**
 * Merge order:
 *   1. Built-in tools the cloud config enabled for this tenant.
 *   2. Anything in `window.aivoyClientTools` (host-page injection — escape
 *      hatch for custom tools beyond the built-in catalogue).
 * Host-injected entries with the same name override built-ins, so a
 * tenant can swap implementations without forking the package.
 */
function mergeClientTools(enabledNames: string[]): Tool<any, any>[] {
  const builtIns = resolveBuiltinClientTools(enabledNames);
  const host = readGlobalClientTools();
  if (host.length === 0) return builtIns;
  const byName = new Map<string, Tool<any, any>>();
  for (const t of builtIns) byName.set(t.name, t);
  for (const t of host) byName.set(t.name, t);
  return [...byName.values()];
}

/**
 * Read tenant-provided client tools from a global. Same pattern as
 * `window.aivoyCards`. Each tool is a vanilla JSON-Schema tool (no zod):
 *
 *   window.aivoyClientTools = [{
 *     name: 'getUserLocation',
 *     description: '...',
 *     parameters: { type: 'object', properties: {} },
 *     run: async () => ({ lat, lng }),
 *   }];
 *
 * Used as an ESCAPE HATCH only — the canonical path is the cloud's
 * `enabledClientTools` config + built-in registry. Custom tools that
 * aren't built in (or one-off overrides) live here.
 */
function readGlobalClientTools(): Tool<any, any>[] {
  if (typeof window === 'undefined') return [];
  const raw = (window as unknown as { aivoyClientTools?: unknown }).aivoyClientTools;
  if (!Array.isArray(raw)) return [];
  const out: Tool<any, any>[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const t = entry as {
      name?: unknown;
      description?: unknown;
      parameters?: unknown;
      run?: unknown;
      renderAs?: unknown;
    };
    if (typeof t.name !== 'string' || typeof t.run !== 'function') continue;
    out.push({
      name: t.name,
      description: typeof t.description === 'string' ? t.description : '',
      parameters:
        t.parameters && typeof t.parameters === 'object'
          ? (t.parameters as Record<string, unknown>)
          : { type: 'object', properties: {} },
      run: t.run as Tool['run'],
      ...(typeof t.renderAs === 'string' ? { renderAs: t.renderAs } : {}),
    });
  }
  return out;
}

function injectStyles() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = styles as unknown as string;
  document.head.appendChild(style);
}

function resolveContainer(target?: MountOptions['target']): HTMLElement {
  if (typeof target === 'string') {
    const el = document.querySelector<HTMLElement>(target);
    if (el) return el;
  } else if (target instanceof HTMLElement) {
    return target;
  }
  let existing = document.getElementById(ROOT_ID);
  if (!existing) {
    existing = document.createElement('div');
    existing.id = ROOT_ID;
    document.body.appendChild(existing);
  }
  return existing;
}

async function fetchConfig(host: string, token: string): Promise<AssistantConfigPayload> {
  // Token goes in the Authorization header (matching /embed/v1/chat) so
  // it never leaks into URLs, server access logs, referrers, or CDN
  // analytics. Same auth shape as the chat endpoint, one mental model.
  const res = await fetch(`${host}/embed/v1/config`, {
    credentials: 'omit',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Aivoy.mount: config fetch failed (${res.status}): ${text}`);
  }
  const json = (await res.json()) as { assistant?: AssistantConfigPayload };
  return (
    json.assistant ?? {
      name: 'Ask Aivoy',
    }
  );
}

function deriveHostFromCurrentScript(): string | null {
  if (typeof document === 'undefined') return null;
  const script =
    (document.currentScript as HTMLScriptElement | null) ??
    document.querySelector<HTMLScriptElement>('script[data-aivoy-host]');
  const explicit = script?.dataset.aivoyHost;
  if (explicit) return explicit;
  const src = script?.src;
  if (src) {
    try {
      return new URL(src).origin;
    } catch {
      // ignore
    }
  }
  return null;
}

declare global {
  interface Window {
    Aivoy?: {
      mount: (opts: MountOptions) => Promise<void>;
      identify: () => Promise<void>;
      logout: () => void;
    };
    /** Read by the loader for `data-protocol="v2"` installs. */
    aivoyGetUserToken?: MountOptions['getUserToken'];
  }
}

if (typeof window !== 'undefined') {
  window.Aivoy = { mount, identify, logout };

  // Auto-mount: if we were loaded via <script src="…" data-token="pk_…">, mount immediately.
  const auto = (document.currentScript as HTMLScriptElement | null) ?? null;
  const autoToken = auto?.dataset.token;
  if (autoToken) {
    void mount({
      token: autoToken,
      host: auto?.dataset.host ?? undefined,
      target: auto?.dataset.target ?? undefined,
      protocol: auto?.dataset.protocol === 'v2' ? 'v2' : 'v1',
      getUserToken: window.aivoyGetUserToken,
    }).catch((err) => {
      console.error('[aivoy] auto-mount failed:', err);
    });
  }
}

export {};
