/** Sizes in estimated tokens (v2.md §11.2). */
export const CHUNK = { target: 500, max: 800, overlap: 80, small: 150 };

export interface Chunk {
  position: number;
  /** Headings above the passage, outermost first. */
  headingPath: string[];
  content: string;
  tokens: number;
}

/** About four characters per token for Latin text, fewer for other scripts. An estimate: providers tokenize differently. */
export function countTokens(text: string): number {
  let wide = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 0x24f) wide++;
  return Math.ceil((text.length - wide) / 4 + wide / 1.5);
}

interface Block {
  kind: 'text' | 'code' | 'table';
  text: string;
}
interface Section {
  path: string[];
  heading: string | null;
  blocks: Block[];
}

/** Splits Markdown on headings, then into blocks. Tables and fenced code stay single blocks. */
function sections(markdown: string): Section[] {
  const out: Section[] = [{ path: [], heading: null, blocks: [] }];
  const stack: { level: number; text: string }[] = [];
  let lines: string[] = [];
  let kind: Block['kind'] = 'text';
  let fence: string | null = null;
  const flush = () => {
    const text = lines.join('\n').trim();
    if (text) out.at(-1)!.blocks.push({ kind, text });
    lines = [];
    kind = 'text';
  };
  for (const line of markdown.split('\n')) {
    if (fence) {
      lines.push(line);
      if (line.trim().startsWith(fence) && !line.trim().slice(fence.length).trim()) {
        fence = null;
        flush();
      }
      continue;
    }
    const open = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (open) {
      flush();
      kind = 'code';
      fence = open[1]!;
      lines.push(line);
      continue;
    }
    const heading = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (heading) {
      flush();
      const level = heading[1]!.length;
      while (stack.length && stack.at(-1)!.level >= level) stack.pop();
      stack.push({ level, text: heading[2]!.replace(/[*_`]/g, '').slice(0, 200) });
      out.push({ path: stack.map((h) => h.text), heading: line.trim(), blocks: [] });
      continue;
    }
    const isTable = /^\s*\|.*\|\s*$/.test(line);
    if (isTable !== (kind === 'table') && lines.length) flush();
    if (isTable) kind = 'table';
    if (!line.trim()) flush();
    else lines.push(line);
  }
  flush();
  return out.filter((s) => s.blocks.length);
}

/** Cuts text that is over `max` on its own, at the best boundary it has. */
function splitBlock(block: Block, max: number): string[] {
  if (countTokens(block.text) <= max) return [block.text];
  const lines = block.text.split('\n');
  if (block.kind === 'table') {
    const head = lines.slice(0, 2).join('\n');
    const room = Math.max(max - countTokens(head), max / 2);
    return pack(lines.slice(2), '\n', room).map((rows) => `${head}\n${rows}`);
  }
  if (block.kind === 'code') {
    const open = lines[0]!;
    const close = /^\s*(`{3,}|~{3,})/.exec(open)?.[1] ?? '```';
    const body = lines.slice(1, lines.at(-1)?.trim() === close ? -1 : undefined);
    return pack(body, '\n', max - 20).map((part) => `${open}\n${part}\n${close}`);
  }
  if (lines.length > 1) return pack(lines, '\n', max);
  return pack(sentences(block.text), ' ', max);
}

const sentences = (text: string) => text.split(/(?<=[.!?。！？।])\s+/);

/** Joins parts up to `max`. A part over `max` is cut by sentence, then word, then length. */
function pack(parts: string[], joiner: string, max: number): string[] {
  const out: string[] = [];
  let current = '';
  for (const part of parts) {
    if (countTokens(part) > max) {
      if (current) out.push(current);
      current = '';
      const smaller = joiner === '\n' ? sentences(part) : part.split(/\s+/);
      if (smaller.length > 1) out.push(...pack(smaller, ' ', max));
      else for (let i = 0; i < part.length; i += max) out.push(part.slice(i, i + max));
      continue;
    }
    const joined = current ? current + joiner + part : part;
    if (current && countTokens(joined) > max) {
      out.push(current);
      current = part;
    } else current = joined;
  }
  if (current) out.push(current);
  return out;
}

/** The last sentences of a passage, up to `max` tokens, to open the next one with. */
function tail(text: string, max: number): string {
  const kept: string[] = [];
  let used = 0;
  for (const s of sentences(text).reverse()) {
    used += countTokens(s);
    if (used > max) break;
    kept.unshift(s);
  }
  return kept.join(' ');
}

function commonPrefix(a: string[], b: string[]): string[] {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return a.slice(0, i);
}

/**
 * Splits Markdown into passages of about 500 tokens, at most about 800. A
 * passage does not cross into a new section unless it is too small to stand
 * alone; then it keeps the headings it crossed in its text. Long sections
 * overlap by a few sentences.
 */
export function chunkMarkdown(markdown: string): Chunk[] {
  const out: Omit<Chunk, 'position' | 'tokens'>[] = [];
  let open: { path: string[]; content: string } | null = null;
  const close = () => {
    if (open) out.push({ headingPath: open.path, content: open.content });
    open = null;
  };

  for (const section of sections(markdown)) {
    const passages: string[] = [];
    let current = '';
    let overlap = '';
    for (const block of section.blocks) {
      for (const piece of splitBlock(block, CHUNK.max - CHUNK.overlap)) {
        const joined = current ? `${current}\n\n${piece}` : piece;
        if (current && current !== overlap && (countTokens(joined) > CHUNK.max || countTokens(current) >= CHUNK.target)) {
          passages.push(current);
          overlap = block.kind === 'text' ? tail(current.split('\n\n').at(-1)!, CHUNK.overlap) : '';
          current = overlap ? `${overlap}\n\n${piece}` : piece;
        } else current = joined;
      }
    }
    if (current) passages.push(current);

    passages.forEach((content, i) => {
      const previous = open as { path: string[]; content: string } | null;
      if (i === 0 && previous && countTokens(previous.content) < CHUNK.small) {
        const joined: string = `${previous.content}\n\n${section.heading ?? ''}\n\n${content}`.replace(/\n{3,}/g, '\n\n');
        if (countTokens(joined) <= CHUNK.max) {
          open = { path: commonPrefix(previous.path, section.path), content: joined };
          return;
        }
      }
      close();
      open = { path: section.path, content };
    });
  }
  close();
  return out.map((c, position) => ({ ...c, position, tokens: countTokens(c.content) }));
}

/** What is embedded: the passage with the title and headings that say what it is about. */
export function embeddingText(title: string, chunk: Pick<Chunk, 'headingPath' | 'content'>): string {
  const path = chunk.headingPath.filter((h) => h !== title);
  return `${[title, ...path].join(' > ')}\n\n${chunk.content}`;
}
