import { Worker } from 'node:worker_threads';
import { PermanentError } from '@aivoy/net';
import type { PageInfo, Sitemap } from './page';
import type { ParsedDocument } from './parse';

export type Parser = (bytes: Uint8Array, mime: string) => Promise<ParsedDocument>;

/** Reads what the crawler needs from a page or a sitemap. */
export interface PageReader {
  page(bytes: Uint8Array): Promise<PageInfo>;
  sitemap(bytes: Uint8Array): Promise<Sitemap>;
}

export interface ThreadTask {
  task: 'document' | 'page' | 'sitemap';
  bytes: Uint8Array;
  mime?: string;
}

export interface ThreadParserOptions {
  /** The built `parse-thread` module, or `parse-thread.dev.mjs` when running from source. */
  entry: URL;
  timeoutMs?: number;
  memoryMb?: number;
}

/**
 * Parses each document in its own thread, with a time and a memory limit. A
 * crafted file that loops forever or unpacks to gigabytes then fails on its
 * own instead of stopping the worker process.
 */
export function createThreadParser(options: ThreadParserOptions): Parser {
  return (bytes, mime) => runInThread<ParsedDocument>(options, { task: 'document', bytes, mime });
}

/**
 * The same protection for the pages a crawl reads links from. A page takes
 * about 0.1 seconds, most of it to start the thread; small hosts share little CPU, so the limit is generous.
 */
export function createThreadPageReader({ timeoutMs = 30_000, ...options }: ThreadParserOptions): PageReader {
  return {
    page: (bytes) => runInThread<PageInfo>({ ...options, timeoutMs }, { task: 'page', bytes }),
    sitemap: (bytes) => runInThread<Sitemap>({ ...options, timeoutMs }, { task: 'sitemap', bytes }),
  };
}

function runInThread<T>({ entry, timeoutMs = 60_000, memoryMb = 512 }: ThreadParserOptions, workerData: ThreadTask): Promise<T> {
  return new Promise((resolve, reject) => {
    const thread = new Worker(entry, {
      workerData,
      // The thread handles untrusted input and needs no secrets.
      env: {},
      resourceLimits: { maxOldGenerationSizeMb: memoryMb },
      execArgv: [],
    });
    const settle = (done: () => void) => {
      clearTimeout(timer);
      done();
      void thread.terminate();
    };
    const timer = setTimeout(() => settle(() => reject(new PermanentError(`Reading this file took longer than ${Math.round(timeoutMs / 1000)} seconds.`))), timeoutMs);
    thread.once('message', (m: { result?: T; error?: string; permanent?: boolean }) =>
      settle(() => (m.result ? resolve(m.result) : reject(m.permanent ? new PermanentError(m.error) : new Error(m.error)))),
    );
    thread.once('error', (e: NodeJS.ErrnoException) =>
      settle(() => reject(e.code === 'ERR_WORKER_OUT_OF_MEMORY' ? new PermanentError('This file needs too much memory to read. Split it into smaller files.') : e)),
    );
    thread.once('exit', (code) => settle(() => reject(new Error(`The parser stopped with code ${code}.`))));
  });
}
