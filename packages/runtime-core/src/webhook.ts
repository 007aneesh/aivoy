import { createHmac } from 'node:crypto';
import { checkUrl } from '@aivoy/net';
import { blockedBy, createGuardedAgent, readUpTo, type GuardOptions } from '@aivoy/net/agent';
import { fetch, type Agent } from 'undici';
import type { EndUserScope, ServerTool } from './context';

const TIMEOUT_MS = 15_000;
/** Far more than a model can read, and little enough to hold in memory. */
const MAX_REPLY_BYTES = 1024 * 1024;

export type WebhookEgressOptions = GuardOptions;

/** How webhooks leave this network. One per process, so connections are reused. */
export interface WebhookEgress {
  allowPrivate: boolean;
  agent: Agent;
}

export function createWebhookEgress(opts: WebhookEgressOptions = {}): WebhookEgress {
  // With an injected `isPublic`, the agent alone decides.
  return { allowPrivate: opts.allowPrivate === true || opts.isPublic !== undefined, agent: createGuardedAgent(opts) };
}

export interface WebhookResult {
  ok: boolean;
  /** Either the parsed JSON response body (ok=true) or an error string. */
  result: unknown;
  status: number;
  /** Set when the address is private, so nothing was sent. Holds the reason, for logs only. */
  blocked?: string;
}

/**
 * Calls a tool's webhook with the LLM-supplied args, signs the payload with
 * the TENANT's signing secret (one secret across every tool), and returns a
 * JSON-parsed body. Private addresses are refused, also behind a redirect,
 * because the reply reaches the visitor through the model (SSRF).
 *
 * Signing scheme (mirror Stripe):
 *   timestamp = unix seconds
 *   signature = HMAC-SHA256(secret, "{timestamp}.{rawBody}")
 *   header    = "t={timestamp},v1={signature}"
 *
 * Tenants verify by recomputing on their side using AIVOY_WEBHOOK_SECRET.
 */
export async function invokeWebhook(
  tool: ServerTool,
  args: Record<string, unknown>,
  ctx: { tenantId: string; tokenId: string; signingSecret: string; requestId?: string; user?: EndUserScope | null },
  signal: AbortSignal,
  egress: WebhookEgress,
): Promise<WebhookResult> {
  // `user` is present only for identified sessions (M3b), so anonymous payloads are unchanged.
  const payload = JSON.stringify({
    tool: tool.name,
    args,
    tenantId: ctx.tenantId,
    tokenId: ctx.tokenId,
    ...(ctx.user ? { user: ctx.user } : {}),
  });

  const ts = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', ctx.signingSecret)
    .update(`${ts}.${payload}`)
    .digest('hex');

  // Combine the caller's signal with our own timeout so a slow webhook
  // doesn't stall the chat stream forever.
  const ac = new AbortController();
  const onAbort = () => ac.abort(signal.reason);
  if (signal.aborted) ac.abort(signal.reason);
  else signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => ac.abort(new Error('webhook timeout')), TIMEOUT_MS);

  try {
    const res = await fetch(checkUrl(tool.webhookUrl, egress.allowPrivate, true), {
      dispatcher: egress.agent,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Aivoy-Signature': `t=${ts},v1=${signature}`,
        'User-Agent': 'aivoy-webhook/1.0',
        ...(ctx.requestId ? { 'X-Aivoy-Request-Id': ctx.requestId } : {}),
      },
      body: payload,
      signal: ac.signal,
    });

    const bytes = await readUpTo(res.body, MAX_REPLY_BYTES);
    if (!bytes) return { ok: false, result: { error: 'The tool replied with more than 1 MB.' }, status: res.status };
    const text = new TextDecoder().decode(bytes);
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      // Leave as raw string — the LLM can still reason over it.
    }

    if (!res.ok) {
      return {
        ok: false,
        result: { error: typeof body === 'string' ? body : (body ?? `HTTP ${res.status}`) },
        status: res.status,
      };
    }
    return { ok: true, result: body, status: res.status };
  } catch (e) {
    const blocked = blockedBy(e);
    // The model may repeat this to the visitor, so it does not name the address.
    if (blocked) return { ok: false, result: { error: 'The tool is not available.' }, status: 0, blocked: blocked.message };
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, result: { error: msg }, status: 0 };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}
