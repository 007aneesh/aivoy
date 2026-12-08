import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

async function loadRoute(bundlePath: string) {
  vi.resetModules();
  process.env.AIVOY_EMBED_BUNDLE = bundlePath;
  return import('@/app/embed/standalone.js/route');
}

describe('GET /embed/standalone.js', () => {
  it('serves the bundle with an ETag and answers 304 on a match', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aivoy-embed-'));
    const file = join(dir, 'standalone.global.js');
    writeFileSync(file, 'window.Aivoy={};');
    const { GET } = await loadRoute(file);

    const res = await GET(new Request('http://x/embed/standalone.js'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/javascript');
    expect(await res.text()).toBe('window.Aivoy={};');
    const etag = res.headers.get('etag')!;
    expect(etag).toMatch(/^".+"$/);

    const again = await GET(new Request('http://x/embed/standalone.js', { headers: { 'if-none-match': etag } }));
    expect(again.status).toBe(304);
  });

  it('returns 503 with a hint when the bundle is not built', async () => {
    const { GET } = await loadRoute('/nonexistent/standalone.global.js');
    const res = await GET(new Request('http://x/embed/standalone.js'));
    expect(res.status).toBe(503);
    expect(await res.text()).toContain('pnpm --filter aivoy build');
  });
});
