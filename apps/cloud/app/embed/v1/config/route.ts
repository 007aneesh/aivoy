/**
 * Public widget bootstrap. The embed loader fetches this with a Bearer token
 * (Authorization header — never query string) and uses the response to
 * populate the widget UI: name, greeting, suggested prompts, theme.
 *
 * Origin is allowlist-checked. Token must be active.
 *
 * Nothing in the response is secret — these are all values the end user was
 * going to see anyway.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { getContainer } from '@/lib/container';
import { ChatAuthError, loadChatContext } from '@/lib/chat/tokenContext';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, {
    status: 204,
    headers: corsHeaders(req.headers.get('origin')),
  });
}

export async function GET(req: NextRequest) {
  const origin = req.headers.get('origin');

  // Reuse the chat-context loader so key and origin checks live in one
  // place, and so the widget shows exactly what the environment published.
  // The credential is not decrypted: this route never calls a model.
  const { db, keys } = getContainer();
  let ctx;
  try {
    ctx = await loadChatContext(db, keys, req.headers.get('authorization'), origin, { decrypt: false });
  } catch (e) {
    if (e instanceof ChatAuthError) {
      return jsonError(e.status, e.message, origin);
    }
    return jsonError(500, e instanceof Error ? e.message : 'Internal error', origin);
  }

  const { persona, ui } = ctx.snapshot;
  return NextResponse.json(
    {
      assistant: {
        name: persona.name,
        avatarUrl: persona.avatarUrl,
        greeting: persona.greeting,
        suggestedPrompts: persona.suggestedPrompts,
        theme: ui.theme,
        // Browser-capability tools the widget should auto-mount. Names match
        // `standalone-tools.ts` BUILTINS keys.
        enabledClientTools: ui.enabledClientTools,
      },
      release: { environment: ctx.environment.slug, version: ctx.release.version },
    },
    { headers: corsHeaders(origin) },
  );
}

function corsHeaders(origin: string | null): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': origin ?? '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    'Cache-Control': 'no-cache',
    Vary: 'Origin',
  };
}

function jsonError(status: number, message: string, origin: string | null) {
  return NextResponse.json(
    { error: message },
    { status, headers: corsHeaders(origin) },
  );
}
