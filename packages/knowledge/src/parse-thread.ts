/** Thread entry for ./parser: reads one file and exits. */
import { parentPort, workerData } from 'node:worker_threads';
import { PermanentError } from '@aivoy/net';
import { readPage, readSitemap } from './page';
import { parseDocument } from './parse';
import type { ThreadTask } from './parser';

const { task, bytes, mime } = workerData as ThreadTask;

async function run() {
  switch (task) {
    case 'document':
      return parseDocument(bytes, mime!);
    case 'page':
      return readPage(bytes);
    case 'sitemap':
      return readSitemap(bytes);
  }
}

run().then(
  (result) => parentPort!.postMessage({ result }),
  (e) => {
    // The HTML parser recurses, so thousands of nested tags overflow the stack. Trying again would not help.
    if (e instanceof RangeError) parentPort!.postMessage({ error: 'This file is nested too deeply to read.', permanent: true });
    else parentPort!.postMessage({ error: e instanceof Error ? e.message : String(e), permanent: e instanceof PermanentError });
  },
);
