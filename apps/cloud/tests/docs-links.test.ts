import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DOCS, MOVED } from '../app/docs/nav';

const root = fileURLToPath(new URL('..', import.meta.url));

/** The file behind a docs address, and whether it has the section after `#`. */
function broken(link: string): string | null {
  const [path, id] = link.split('#') as [string, string | undefined];
  const file = join(root, 'app', path, 'page.tsx');
  if (!existsSync(file)) return `${link}: no page`;
  if (id && !readFileSync(file, 'utf8').includes(`id="${id}"`)) return `${link}: no section`;
  return null;
}

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

const pages = DOCS.flatMap((group) => group.pages.map((page) => page.href as string));

describe('docs links', () => {
  it('has a page for every entry in the sidebar, and an entry for every page', () => {
    expect(pages.map(broken).filter(Boolean)).toEqual([]);
    const onDisk = readdirSync(join(root, 'app/docs')).filter((name) => existsSync(join(root, 'app/docs', name, 'page.tsx')));
    expect(onDisk.map((name) => `/docs/${name}`).sort()).toEqual(pages.filter((href) => href !== '/docs').sort());
  });

  it('sends every section of the one-page docs somewhere that exists', () => {
    // The ids of the old page. People have linked to these.
    const old = ['assistant', 'build-webhook', 'cards', 'chat-api', 'chunks', 'config-api', 'install', 'integrations', 'origins', 'providers', 'proxy', 'quickstart', 'theming', 'tokens', 'tool-webhook', 'tools', 'troubleshooting', 'what-is-aivoy'];
    expect(old.filter((id) => !MOVED[id])).toEqual([]);
    expect(Object.values(MOVED).map(broken).filter(Boolean)).toEqual([]);
  });

  it('links only to pages and sections that exist', () => {
    const files = [...sources(join(root, 'app')), ...sources(join(root, 'components')), ...['README.md', 'DEPLOY.md', 'packages/aivoy/README.md'].map((f) => join(root, '../..', f))];
    const links = new Set(files.flatMap((f) => readFileSync(f, 'utf8').match(/(?<![\w./-])(?:https:\/\/aivoy\.vercel\.app)?\/docs(?:\/[a-z-]+)?(?:#[a-z0-9-]+)?(?=["')\s`])/g) ?? []));
    expect(links.size).toBeGreaterThan(15);
    expect([...links].map((l) => broken(l.replace('https://aivoy.vercel.app', ''))).filter(Boolean)).toEqual([]);
  });

  it('lists each section of a page in its "On this page" links', () => {
    for (const href of pages) {
      const text = readFileSync(join(root, 'app', href, 'page.tsx'), 'utf8');
      const listed = [...(/sections=\{\[([\s\S]*?)\]\}/.exec(text)?.[1] ?? '').matchAll(/\['([a-z0-9-]+)',/g)].map((m) => m[1]!);
      expect(listed.filter((id) => !text.includes(`id="${id}"`)), href).toEqual([]);
    }
  });
});
