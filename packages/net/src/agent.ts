import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { isIP } from 'node:net';
import { Agent, buildConnector } from 'undici';
import { BlockedAddressError, isPublicAddress } from './check-url';

export interface GuardOptions {
  allowPrivate?: boolean;
  /** Injected by tests to control name resolution. */
  lookup?: typeof dnsLookup;
  /** Injected by tests, whose servers all listen on this machine. */
  isPublic?: (address: string) => boolean;
}

/**
 * An HTTP agent that connects only to public addresses. Names are checked
 * inside the connection's own lookup, so the address checked is the address
 * used and a name that resolves differently a moment later (DNS rebinding)
 * gains nothing. A literal address is checked too, because it needs no lookup.
 * Every connection passes here, including those of redirects.
 */
export function createGuardedAgent({ allowPrivate = false, lookup = dnsLookup, isPublic = isPublicAddress }: GuardOptions = {}, pool: { connections?: number; keepAliveTimeout?: number } = {}): Agent {
  const guarded = (hostname: string, options: object, callback: (err: Error | null, address: string | LookupAddress[], family?: number) => void) => {
    const { all, ...rest } = options as { all?: boolean };
    lookup(hostname, { ...rest, all: true }, (err, addresses) => {
      if (err) return callback(err, []);
      const usable = allowPrivate ? addresses : addresses.filter((a) => isPublic(a.address));
      // One private answer is enough to refuse: a public site has no reason to give one.
      if (!usable.length || usable.length !== addresses.length) return callback(new BlockedAddressError(hostname), []);
      if (all) return callback(null, usable);
      callback(null, usable[0]!.address, usable[0]!.family);
    });
  };
  const connect = buildConnector({ lookup: guarded as never, timeout: 10_000 });
  return new Agent({
    ...pool,
    connect: (options, callback) => {
      const host = options.hostname.replace(/^\[|\]$/g, '');
      if (!allowPrivate && isIP(host) && !isPublic(host)) return callback(new BlockedAddressError(host), null);
      connect(options, callback);
    },
  });
}

/** `fetch` wraps the reason it failed. Finds a refusal by the guard, if that is what it was. */
export function blockedBy(error: unknown): BlockedAddressError | null {
  for (let cause = error; cause instanceof Error; cause = cause.cause) if (cause instanceof BlockedAddressError) return cause;
  return null;
}

/** Null when the body is larger. Counts decompressed bytes, so a small response that unpacks to gigabytes stops at the limit. */
export async function readUpTo(body: AsyncIterable<Uint8Array> | null, maxBytes: number): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array();
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of body) {
    size += part.byteLength;
    if (size > maxBytes) return null;
    parts.push(part);
  }
  return new Uint8Array(Buffer.concat(parts));
}
