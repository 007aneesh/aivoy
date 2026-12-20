import { getContainer } from '@/lib/container';

/** Request headers the runtime needs. Cookies and console auth never leave the console. */
const FORWARD_REQUEST = ['authorization', 'origin', 'content-type', 'accept', 'last-event-id', 'x-aivoy-request-id', 'user-agent'];
/** Hop-by-hop and encoding headers: fetch already decoded the body, and Next sets its own framing. */
const DROP_RESPONSE = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-encoding', 'content-length']);

/**
 * Forwards a public embed request to the chat runtime (ADR 0001) and streams
 * the answer back unchanged, so existing embeds keep their URLs. The client
 * disconnecting aborts the upstream request, which cancels a v1 run as before.
 */
export async function proxyToRuntime(req: Request, path: string): Promise<Response> {
  const { config, logger } = getContainer();
  const target = new URL(path, config.runtime.url);
  target.search = new URL(req.url).search;

  const headers = new Headers();
  for (const name of FORWARD_REQUEST) {
    const value = req.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const forwardedFor = req.headers.get('x-forwarded-for');
  if (forwardedFor) headers.set('x-forwarded-for', forwardedFor);

  const hasBody = req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS';
  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method: req.method,
      headers,
      body: hasBody ? req.body : undefined,
      // Required by Node's fetch to stream a request body.
      ...(hasBody ? { duplex: 'half' } : {}),
      signal: req.signal,
      redirect: 'manual',
      cache: 'no-store',
    } as RequestInit);
  } catch (error) {
    if (req.signal.aborted) return new Response(null, { status: 499 });
    logger.error('runtime_proxy.unreachable', { path, runtimeUrl: target.origin, error });
    return Response.json(
      { error: 'The chat runtime is not reachable. Check that the runtime service is running and AIVOY_RUNTIME_URL points to it.' },
      { status: 502, headers: { 'Access-Control-Allow-Origin': req.headers.get('origin') ?? '*', Vary: 'Origin' } },
    );
  }

  const out = new Headers();
  upstream.headers.forEach((value, name) => {
    if (!DROP_RESPONSE.has(name)) out.set(name, value);
  });
  return new Response(upstream.body, { status: upstream.status, headers: out });
}
