/** Thread entry for {@link createThreadParser}: parses one document and exits. */
import { parentPort, workerData } from 'node:worker_threads';
import { PermanentError } from '@aivoy/net';
import { parseDocument } from './parse';

const { bytes, mime } = workerData as { bytes: Uint8Array; mime: string };
parseDocument(bytes, mime).then(
  (document) => parentPort!.postMessage({ document }),
  (e) => parentPort!.postMessage({ error: e instanceof Error ? e.message : String(e), permanent: e instanceof PermanentError }),
);
