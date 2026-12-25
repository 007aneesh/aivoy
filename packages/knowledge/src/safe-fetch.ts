import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { Agent, fetch as undiciFetch } from 'undici';
import { BlockedAddressError, checkUrl, isPublicAddress } from './check-url';
import { PermanentError } from './errors';

export interface SafeFetchOptions {
  allowPrivate?: boolean;
  timeoutMs?: number;
  /** Injected by tests to control name resolution. */
  lookup?: typeof dnsLookup;
}

export interface FetchedPage {
  /** After redirects. */
  url: string;
  status: number;
  contentType: string;
  body: Uint8Array;
}

export type SafeFetch = (url: string, opts: { maxBytes: number; signal?: AbortSignal; accept?: string }) => Promise<FetchedPage>;

export const USER_AGENT = 'aivoy-crawler/1.0';
const MAX_REDIRECTS = 5;

/**
 * Fetches a URL a user gave. The resolved addresses are checked inside the
 * connection's own lookup, so the address checked is the address used and a
 * name that resolves differently a moment later (DNS rebinding) gains
 * nothing. Each redirect starts over with the same checks.
 */
export function createSafeFetch({ allowPrivate = false, timeoutMs = 20_000, lookup = dnsLookup }: SafeFetchOptions = {}): SafeFetch {
  const guarded = (hostname: string, options: object, callback: (err: Error | null, address: string | LookupAddress[], family?: number) => void) => {
    const { all, ...rest } = options as { all?: boolean };
    lookup(hostname, { ...rest, all: true }, (err, addresses) => {
      if (err) return callback(err, []);
      const usable = allowPrivate ? addresses : addresses.filter((a) => isPublicAddress(a.address));
      // One private answer is enough to refuse: a public site has no reason to give one.
      if (!usable.length || usable.length !== addresses.length) return callback(new BlockedAddressError(hostname), []);
      if (all) return callback(null, usable);
      callback(null, usable[0]!.address, usable[0]!.family);
    });
  };
  const dispatcher = new Agent({ connect: { lookup: guarded as never, timeout: 10_000 }, connections: 2, keepAliveTimeout: 1_000 });

  return async (input, { maxBytes, signal, accept }) => {
    const deadline = AbortSignal.timeout(timeoutMs);
    let url = checkUrl(input, allowPrivate);
    for (let hop = 0; ; hop++) {
      let res;
      try {
        res = await undiciFetch(url, {
          dispatcher,
          redirect: 'manual',
          signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
          headers: { 'User-Agent': USER_AGENT, ...(accept ? { Accept: accept } : {}) },
        });
      } catch (e) {
        for (let cause: unknown = e; cause instanceof Error; cause = cause.cause) if (cause instanceof BlockedAddressError) throw cause;
        throw e;
      }
      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location) {
        await res.body?.cancel();
        if (hop >= MAX_REDIRECTS) throw new PermanentError('This address redirects too many times.');
        url = checkUrl(new URL(location, url), allowPrivate);
        continue;
      }
      return { url: url.toString(), status: res.status, contentType: (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase(), body: await readUpTo(res.body, maxBytes) };
    }
  };
}

/** Counts decompressed bytes, so a small response that unpacks to gigabytes stops at the limit. */
async function readUpTo(body: AsyncIterable<Uint8Array> | null, maxBytes: number): Promise<Uint8Array> {
  if (!body) return new Uint8Array();
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of body) {
    size += part.byteLength;
    if (size > maxBytes) throw new PermanentError(`This page is larger than ${Math.round(maxBytes / 1024 / 1024)} MB.`);
    parts.push(part);
  }
  return new Uint8Array(Buffer.concat(parts));
}
