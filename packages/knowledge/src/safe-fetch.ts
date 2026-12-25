import { checkUrl, PermanentError } from '@aivoy/net';
import { blockedBy, createGuardedAgent, readUpTo, type GuardOptions } from '@aivoy/net/agent';
import { fetch as undiciFetch } from 'undici';

export interface SafeFetchOptions extends Pick<GuardOptions, 'allowPrivate' | 'lookup'> {
  timeoutMs?: number;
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

/** Fetches a URL a user gave, through an agent that refuses private addresses. Each redirect starts over with the same checks. */
export function createSafeFetch({ allowPrivate = false, timeoutMs = 20_000, lookup }: SafeFetchOptions = {}): SafeFetch {
  const dispatcher = createGuardedAgent({ allowPrivate, lookup }, { connections: 2, keepAliveTimeout: 1_000 });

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
        throw blockedBy(e) ?? e;
      }
      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location) {
        await res.body?.cancel();
        if (hop >= MAX_REDIRECTS) throw new PermanentError('This address redirects too many times.');
        url = checkUrl(new URL(location, url), allowPrivate);
        continue;
      }
      const body = await readUpTo(res.body, maxBytes);
      if (!body) throw new PermanentError(`This page is larger than ${Math.round(maxBytes / 1024 / 1024)} MB.`);
      return { url: url.toString(), status: res.status, contentType: (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase(), body };
    }
  };
}
