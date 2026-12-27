import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ToolRegistry } from './core/toolRegistry';
import { defineTool } from './core/types';
import type { ConciergeProps } from './ui/Concierge';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const pkg = JSON.parse(read('package.json')) as { version: string; files: string[]; exports: Record<string, string | Record<string, string>> };

describe('the published package', () => {
  it('ships every file it exports', () => {
    const left = pkg.files.filter((f) => f.startsWith('!')).map((f) => f.slice(1));
    const targets = Object.values(pkg.exports).flatMap((e) => (typeof e === 'string' ? [e] : Object.values(e))).map((f) => f.replace('./', ''));
    expect(targets.filter((f) => !f.startsWith('dist/') || left.includes(f))).toEqual([]);
  });

  it('has its version at the top of the changelog', () => {
    expect(/^## \[(\d[^\]]*)\]/m.exec(read('CHANGELOG.md'))?.[1]).toBe(pkg.version);
  });

  it('types a tool’s arguments from its zod schema', async () => {
    // `toUpperCase` compiles only while `city` is a string: the type check is the test.
    const weather = defineTool({ name: 'weather', description: 'Weather', input: z.object({ city: z.string() }), run: ({ city }) => city.toUpperCase() });
    const tools: NonNullable<ConciergeProps['tools']> = [weather];
    expect(await new ToolRegistry(tools).run('weather', { city: 'goa' }, {} as never)).toMatchObject({ ok: true, result: 'GOA' });
  });
});
