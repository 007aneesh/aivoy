import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PermanentError } from '@aivoy/net';
import { MIME, mimeForFile } from './mime';
import { parseCsv, parseDocument } from './parse';
import { createThreadParser } from './parser';

const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`../fixtures/${name}`, import.meta.url)));
const text = (s: string) => new TextEncoder().encode(s);

describe('parseDocument', () => {
  it('reads PDF text page by page', async () => {
    expect(await parseDocument(fixture('warranty.pdf'), MIME.pdf)).toEqual({
      title: 'Warranty terms',
      markdown: '## Page 1\n\nThe warranty lasts two years.\n\n## Page 2\n\nContact support to claim it.',
    });
  });

  it('says why a scanned or damaged PDF cannot be used', async () => {
    await expect(parseDocument(fixture('scanned.pdf'), MIME.pdf)).rejects.toThrow(/scanned PDF needs text recognition/);
    await expect(parseDocument(text('not a pdf'), MIME.pdf)).rejects.toThrow(PermanentError);
  });

  it('reads Word headings and tables', async () => {
    const { markdown } = await parseDocument(fixture('leave-policy.docx'), MIME.docx);
    expect(markdown).toContain('# Leave policy');
    expect(markdown).toContain('| Type | Days |\n| --- | --- |\n| Sick | 10 |');
  });

  it('takes the main content of a page and drops menus, scripts and link addresses', async () => {
    const html = `<html><head><title>Returns | Shop</title><script>track()</script></head><body><nav>Home Cart</nav>
      <main><h1>Returns</h1><p>Send it back in <a href="/x">30 days</a>.</p><pre><code>curl /returns</code></pre></main><footer>Copyright</footer></body></html>`;
    const r = await parseDocument(text(html), MIME.html);
    expect(r.title).toBe('Returns | Shop');
    expect(r.markdown).toBe('# Returns\n\nSend it back in 30 days.\n\n```\ncurl /returns\n```');
  });

  it('names the columns on every CSV row', async () => {
    const r = await parseDocument(text('Product;Price\nMug;"12;50"\nPen;\n'), MIME.csv);
    expect(r.markdown).toBe('- Product: Mug; Price: 12;50\n- Product: Pen');
    expect(parseCsv('a,b\n"x ""y""","1\n2"')).toEqual([['a', 'b'], ['x "y"', '1\n2']]);
  });

  it('drops front matter, NUL bytes and lone surrogates that Postgres would reject', async () => {
    const r = await parseDocument(text('---\ntitle: x\n---\n# Hello\n\nA\u0000B'), MIME.markdown);
    expect(r).toEqual({ title: 'Hello', markdown: '# Hello\n\nAB' });
  });

  it('refuses empty and unsupported files', async () => {
    await expect(parseDocument(text('  \n'), MIME.text)).rejects.toThrow('No text found');
    expect(mimeForFile('photo.png')).toBeNull();
    expect(mimeForFile('README.MD')).toBe(MIME.markdown);
  });
});

describe('createThreadParser', () => {
  const entry = new URL('./parse-thread.dev.mjs', import.meta.url);

  it('parses in a thread and keeps the kind of error', async () => {
    const parse = createThreadParser({ entry });
    expect((await parse(fixture('warranty.pdf'), MIME.pdf)).title).toBe('Warranty terms');
    await expect(parse(fixture('scanned.pdf'), MIME.pdf)).rejects.toThrow(PermanentError);
  });

  it('refuses a file nested too deeply, without asking for a retry', async () => {
    const deep = '<div>'.repeat(15_000) + 'x';
    await expect(createThreadParser({ entry })(text(deep), MIME.html)).rejects.toThrow(new PermanentError('This file is nested too deeply to read.'));
  });

  it('stops a parser that never finishes or eats all memory', async () => {
    const js = (code: string) => new URL(`data:text/javascript,${encodeURIComponent(code)}`);
    await expect(createThreadParser({ entry: js('for(;;);'), timeoutMs: 300 })(text('x'), MIME.text)).rejects.toThrow(/took longer than/);
    await expect(createThreadParser({ entry: js('const a=[];for(;;)a.push(new Array(1e5).fill(0).map(Math.random));'), memoryMb: 32 })(text('x'), MIME.text)).rejects.toThrow(/too much memory/);
  });
});
