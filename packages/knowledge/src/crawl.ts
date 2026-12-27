import { schema, type Db, type KbSource } from '@aivoy/db';
import { and, eq } from 'drizzle-orm';
import robotsParser from 'robots-parser';
import { sha256 } from './blobs';
import { checkUrl } from '@aivoy/net';
import { CrawlConfig } from './crawl-config';
import { saveDocument, type DocumentDeps } from './documents';
import { PermanentError } from '@aivoy/net';
import { MIME } from './mime';
import type { PageReader } from './parser';
import { USER_AGENT, type FetchedPage, type SafeFetch } from './safe-fetch';

const MAX_PAGE_BYTES = 5 * 1024 * 1024;
const MAX_SITEMAPS = 50;
const PARALLEL = 2;
const PAGE_TYPES: string[] = [MIME.html, 'application/xhtml+xml', MIME.pdf, MIME.markdown, MIME.text];

export interface CrawlDeps extends DocumentDeps {
  fetch: SafeFetch;
  /** Pages come from strangers, so production reads them in a thread with limits. */
  pages: PageReader;
  sleep?: (ms: number) => Promise<void>;
}

export interface CrawlReport {
  /** Pages stored because they are new or changed. */
  changed: number;
  unchanged: number;
  removed: number;
  /** Pages that could not be fetched or read. Their last good version stays. */
  failed: number;
}

const TRACKING = /^(utm_\w+|gclid|fbclid|mc_[ce]id|ref)$/;

/** One form per page, so the same page is not stored twice. */
export function normalizeUrl(input: string | URL, base?: string): string | null {
  let url: URL;
  try {
    url = new URL(input, base);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) if (TRACKING.test(key)) url.searchParams.delete(key);
  url.searchParams.sort();
  return url.toString();
}

/** `*` wildcards against the path, without building a regular expression from user input. */
export function matchesPattern(path: string, pattern: string): boolean {
  const parts = pattern.split('*');
  if (parts.length === 1) return path === pattern || path.startsWith(pattern.endsWith('/') ? pattern : `${pattern}/`);
  if (!path.startsWith(parts[0]!)) return false;
  let at = parts[0]!.length;
  for (const part of parts.slice(1, -1)) {
    const found = path.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  const last = parts.at(-1)!;
  return path.length - last.length >= at && path.endsWith(last);
}

/**
 * Visits a website from a page or a sitemap, stores new and changed pages
 * and queues them for ingestion. Stays on the start address's host, follows
 * robots.txt, and removes a page only when the site says it is gone.
 */
export async function crawlSource(deps: CrawlDeps, source: KbSource, signal?: AbortSignal): Promise<CrawlReport> {
  const config = CrawlConfig.parse(source.config);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const start = normalizeUrl(checkUrl(config.url, true));
  if (!start) throw new PermanentError('This is not a valid address.');
  const get = (url: string, maxBytes = MAX_PAGE_BYTES) => deps.fetch(url, { maxBytes, signal, accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.5' });

  const first = await get(start);
  if (first.status >= 500 || first.status === 429) throw new Error(`${start} answered ${first.status}`);
  if (first.status >= 400) throw new PermanentError(`${start} answered with status ${first.status}.`);
  // example.com often redirects to www.example.com: the site is wherever the start address leads.
  const origin = new URL(first.url).origin;

  const robotsUrl = `${origin}/robots.txt`;
  const robotsFile = await get(robotsUrl, 512 * 1024);
  if (robotsFile.status >= 500) throw new Error(`${robotsUrl} answered ${robotsFile.status}`);
  const robots = robotsParser(robotsUrl, robotsFile.status < 400 ? new TextDecoder().decode(robotsFile.body) : '');
  const delayMs = Math.min(robots.getCrawlDelay(USER_AGENT) ?? 0, 10) * 1000;

  const allowed = (url: string) => {
    const { origin: o, pathname } = new URL(url);
    if (o !== origin || robots.isAllowed(url, USER_AGENT) === false) return false;
    if (config.exclude.some((p) => matchesPattern(pathname, p))) return false;
    return !config.include.length || config.include.some((p) => matchesPattern(pathname, p));
  };

  const report: CrawlReport = { changed: 0, unchanged: 0, removed: 0, failed: 0 };
  const seen = new Set<string>();
  const contents = new Set<string>();
  const queue: string[] = [];
  let stored = 0;
  const add = (url: string | null) => {
    if (!url || seen.has(url) || new URL(url).origin !== origin) return;
    seen.add(url);
    queue.push(url);
  };

  const known = await deps.db.select({ uri: schema.kbDocuments.uri }).from(schema.kbDocuments).where(eq(schema.kbDocuments.sourceId, source.id));
  const knownUris = new Set(known.map((d) => d.uri));

  const visit = async (url: string, page: FetchedPage) => {
    if (page.status === 404 || page.status === 410) {
      if (knownUris.has(url)) report.removed += await removeDocument(deps.db, source.id, url);
      return;
    }
    if (page.status >= 400) {
      report.failed++;
      return;
    }
    const finalUrl = normalizeUrl(page.url)!;
    if (new URL(finalUrl).origin !== origin) return;
    if (finalUrl !== url) {
      if (seen.has(finalUrl)) return;
      seen.add(finalUrl);
    }
    if (!PAGE_TYPES.includes(page.contentType)) return;

    let index = true;
    let title = finalUrl;
    const isHtml = page.contentType === MIME.html || page.contentType === 'application/xhtml+xml';
    if (isHtml) {
      const info = await deps.pages.page(page.body).catch(() => null);
      if (!info) {
        report.failed++;
        return;
      }
      index = !info.noindex;
      title = info.title ?? finalUrl;
      const base = info.base && URL.canParse(info.base, finalUrl) ? new URL(info.base, finalUrl).toString() : finalUrl;
      for (const link of info.links) add(normalizeUrl(link, base));
    }
    // Links are followed from pages the patterns leave out, but those pages are not stored.
    if (!index || !allowed(finalUrl) || stored >= config.maxPages) return;
    const hash = sha256(page.body);
    if (contents.has(hash)) return;
    contents.add(hash);
    stored++;
    const changed = await storePage(deps, source, { uri: finalUrl, title, mimeType: isHtml ? MIME.html : page.contentType, body: page.body, hash });
    report[changed ? 'changed' : 'unchanged']++;
  };

  if (isSitemap(first)) {
    for (const url of await readSitemaps(first, get, deps.pages)) add(normalizeUrl(url));
    if (!queue.length) throw new PermanentError(`No pages of ${new URL(origin).host} found in this sitemap.`);
  } else {
    seen.add(start);
    await visit(start, first);
  }
  for (const uri of knownUris) add(uri);

  const worker = async () => {
    for (let url = queue.shift(); url; url = queue.shift()) {
      signal?.throwIfAborted();
      if (stored >= config.maxPages) return;
      if (robots.isAllowed(url, USER_AGENT) === false) continue;
      if (delayMs) await sleep(delayMs);
      let page: FetchedPage;
      try {
        page = await get(url);
      } catch {
        signal?.throwIfAborted();
        // A refused address, a page over the limit or a network error costs this page, not the crawl.
        report.failed++;
        continue;
      }
      await visit(url, page);
    }
  };
  // A worker that finds the queue empty stops, while another may still add links: loop until both agree.
  while (queue.length && stored < config.maxPages) await Promise.all(Array.from({ length: delayMs ? 1 : PARALLEL }, worker));

  if (!stored && !report.failed && !report.removed) throw new PermanentError('No pages found. Check the address, the patterns, and whether robots.txt allows crawling.');
  return report;
}

function isSitemap(page: FetchedPage): boolean {
  return /<(urlset|sitemapindex)[\s>]/.test(new TextDecoder().decode(page.body.subarray(0, 2_000)));
}

async function readSitemaps(first: FetchedPage, get: (url: string) => Promise<FetchedPage>, pages: PageReader): Promise<string[]> {
  const urls: string[] = [];
  const pending: string[] = [];
  const read = async (page: FetchedPage) => {
    const found = await pages.sitemap(page.body);
    for (const url of found.pages) urls.push(url);
    for (const url of found.sitemaps) pending.push(url);
  };
  await read(first);
  for (let i = 0; i < pending.length && i < MAX_SITEMAPS; i++) {
    const page = await get(pending[i]!).catch(() => null);
    // One unreadable part does not cost the rest of the site.
    if (page && page.status < 400) await read(page).catch(() => {});
  }
  return urls;
}

/** Returns false when the page has not changed since its last good version. */
async function storePage(deps: CrawlDeps, source: KbSource, page: { uri: string; title: string; mimeType: string; body: Uint8Array; hash: string }): Promise<boolean> {
  const at = and(eq(schema.kbDocuments.sourceId, source.id), eq(schema.kbDocuments.uri, page.uri));
  const [existing] = await deps.db.select({ status: schema.kbDocuments.status, contentHash: schema.kbDocuments.contentHash }).from(schema.kbDocuments).where(at);
  if (existing?.status === 'ready' && existing.contentHash === page.hash) return false;
  await saveDocument(deps, { organizationId: source.organizationId, collectionId: source.collectionId, sourceId: source.id, uri: page.uri, title: page.title, mimeType: page.mimeType }, page.body);
  return true;
}

async function removeDocument(db: Db, sourceId: string, uri: string): Promise<number> {
  const rows = await db.delete(schema.kbDocuments).where(and(eq(schema.kbDocuments.sourceId, sourceId), eq(schema.kbDocuments.uri, uri))).returning({ id: schema.kbDocuments.id });
  return rows.length;
}
