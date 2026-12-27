import { CLIENT_ADDRESS_HEADER, clientIp, ClientAddressSigner } from '@aivoy/net/client-address';
import { lazyMeter } from '@aivoy/observability/metrics';
import { getContainer } from '@/lib/container';

/** Request headers the runtime needs. Cookies and console auth never leave the console. */
const FORWARD_REQUEST = ['authorization', 'origin', 'content-type', 'accept', 'last-event-id', 'x-aivoy-request-id', 'user-agent'];
/** Hop-by-hop and encoding headers: fetch already decoded the body, and Next sets its own framing. */
const DROP_RESPONSE = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-encoding', 'content-length']);

const unknown = lazyMeter('aivoy.console').createCounter('aivoy.client_address.unknown', { description: 'Chat requests forwarded without the visitor address, although AIVOY_TRUST_PROXY is set' });
let signer: ClientAddressSigner | null = null;
let warnedAt = -Infinity;

/** Reports a zero, as `announceInvalidationMetrics` does. Call it once telemetry runs. */
export function announceClientAddressMetrics(): void {
  unknown.add(0);
}

/**
 * The runtime sees the console's address, not the visitor's, so the console
 * says who is asking and signs it. Null when it cannot know.
 */
function signedClientAddress(req: Request): string | null {
  const { config, logger } = getContainer();
  const { trustProxy } = config.runtime;
  if (!trustProxy) return null;
  signer ??= new ClientAddressSigner(config.secrets.masterKey);
  const address = clientIp(req.headers.get('x-forwarded-for'), null, trustProxy);
  const signed = address && signer.sign(address);
  if (signed) return signed;
  unknown.add(1);
  if (Date.now() - warnedAt > 60_000) {
    warnedAt = Date.now();
    logger.warn('client_address.unknown', { trustProxy, hint: 'AIVOY_TRUST_PROXY on the console is not the number of proxies in front of it, so visitors share one rate limit' });
  }
  return null;
}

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
  const address = signedClientAddress(req);
  if (address) headers.set(CLIENT_ADDRESS_HEADER, address);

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
