import { Worker } from 'node:worker_threads';
import { PermanentError } from '@aivoy/net';
import type { ParsedDocument } from './parse';

export type Parser = (bytes: Uint8Array, mime: string) => Promise<ParsedDocument>;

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
export function createThreadParser({ entry, timeoutMs = 60_000, memoryMb = 512 }: ThreadParserOptions): Parser {
  return (bytes, mime) =>
    new Promise((resolve, reject) => {
      const thread = new Worker(entry, {
        workerData: { bytes, mime },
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
      thread.once('message', (m: { document?: ParsedDocument; error?: string; permanent?: boolean }) =>
        settle(() => (m.document ? resolve(m.document) : reject(m.permanent ? new PermanentError(m.error) : new Error(m.error)))),
      );
      thread.once('error', (e: NodeJS.ErrnoException) =>
        settle(() => reject(e.code === 'ERR_WORKER_OUT_OF_MEMORY' ? new PermanentError('This file needs too much memory to read. Split it into smaller files.') : e)),
      );
      thread.once('exit', (code) => settle(() => reject(new Error(`The parser stopped with code ${code}.`))));
    });
}
