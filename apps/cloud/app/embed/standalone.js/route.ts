import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Serves the widget bundle built by the `aivoy` package. The bundle is read
 * from that package's `dist/`, so it is never copied into this app or
 * committed. `next.config.ts` traces the file into production builds.
 *
 * Production caches the file in memory and answers conditional requests
 * with 304. Development rereads it so `tsup --watch` rebuilds show up.
 */
const BUNDLE_PATH = process.env.AIVOY_EMBED_BUNDLE
  ? resolve(process.env.AIVOY_EMBED_BUNDLE)
  : resolve(process.cwd(), '../../packages/aivoy/dist/standalone.global.js');

let cached: { body: Buffer; etag: string } | null = null;

async function load() {
  if (cached && process.env.NODE_ENV === 'production') return cached;
  const body = await readFile(BUNDLE_PATH);
  cached = { body, etag: `"${createHash('sha256').update(body).digest('base64url').slice(0, 27)}"` };
  return cached;
}

export async function GET(req: Request) {
  let bundle;
  try {
    bundle = await load();
  } catch {
    return new Response('// aivoy widget bundle is not built. Run `pnpm --filter aivoy build`.\n', {
      status: 503,
      headers: { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }
  const headers = {
    'Content-Type': 'application/javascript; charset=utf-8',
    // Not content-hashed yet (v2 M6), so let browsers revalidate. Shared caches may hold it briefly.
    'Cache-Control': 'public, max-age=0, s-maxage=300, must-revalidate',
    ETag: bundle.etag,
    'Access-Control-Allow-Origin': '*',
  };
  if (req.headers.get('if-none-match') === bundle.etag) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(new Uint8Array(bundle.body), { status: 200, headers });
}
