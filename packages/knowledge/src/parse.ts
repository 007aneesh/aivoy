import * as cheerio from 'cheerio';
import mammoth from 'mammoth';
import TurndownService from 'turndown';
import { extractText, getDocumentProxy } from 'unpdf';
import { PermanentError } from '@aivoy/net';
import { MIME } from './mime';

export interface ParsedDocument {
  /** Found in the document, or null to keep the file name or URL. */
  title: string | null;
  markdown: string;
}

/** Turns a document into Markdown. Throws {@link PermanentError} when it cannot be read. */
export async function parseDocument(bytes: Uint8Array, mime: string): Promise<ParsedDocument> {
  const parsed = await parseByType(bytes, mime);
  const markdown = clean(parsed.markdown);
  if (!markdown) throw new PermanentError(mime === MIME.pdf ? 'No text found. A scanned PDF needs text recognition (OCR) first.' : 'No text found in this document.');
  return { title: parsed.title ? clean(parsed.title).replace(/\s+/g, ' ').slice(0, 300) || null : null, markdown };
}

async function parseByType(bytes: Uint8Array, mime: string): Promise<ParsedDocument> {
  switch (mime) {
    case MIME.pdf:
      return parsePdf(bytes);
    case MIME.docx:
      return parseDocx(bytes);
    case MIME.html:
      return parseHtml(decode(bytes));
    case MIME.csv:
      return { title: null, markdown: csvToMarkdown(decode(bytes)) };
    case MIME.markdown: {
      const text = decode(bytes).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
      return { title: /^#\s+(.+)$/m.exec(text)?.[1] ?? null, markdown: text };
    }
    case MIME.text:
      return { title: null, markdown: decode(bytes) };
    default:
      throw new PermanentError(`Files of type ${mime} are not supported.`);
  }
}

function decode(bytes: Uint8Array): string {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : null;
  if (encoding) return new TextDecoder(encoding).decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    // Older Windows exports, mostly CSV.
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

/** Postgres text cannot hold NUL, and lone surrogates are not valid UTF-8. */
function clean(text: string): string {
  return text
    .replace(/\u0000/g, '')
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '\ufffd')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function parsePdf(bytes: Uint8Array): Promise<ParsedDocument> {
  try {
    // pdf.js takes ownership of the buffer it is given.
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    const { text } = await extractText(pdf, { mergePages: false });
    const info = (await pdf.getMetadata().catch(() => null))?.info as { Title?: unknown } | undefined;
    const pages = text.map((t, i) => ({ n: i + 1, text: t.trim() })).filter((p) => p.text);
    return {
      title: typeof info?.Title === 'string' && info.Title.trim() ? info.Title : null,
      // PDFs carry no headings, so the page number is what a citation can point at.
      markdown: pages.map((p) => `## Page ${p.n}\n\n${p.text.replace(/^#/gm, '\\#')}`).join('\n\n'),
    };
  } catch (e) {
    if (e instanceof Error && e.name === 'PasswordException') throw new PermanentError('This PDF is protected by a password.');
    throw new PermanentError('This PDF could not be read. It may be damaged.');
  }
}

async function parseDocx(bytes: Uint8Array): Promise<ParsedDocument> {
  let html: string;
  try {
    html = (await mammoth.convertToHtml({ buffer: Buffer.from(bytes) }, { convertImage: mammoth.images.imgElement(async () => ({ src: '' })) })).value;
  } catch {
    throw new PermanentError('This Word file could not be read. Only .docx is supported.');
  }
  return parseHtml(html);
}

const NOISE = 'script,style,noscript,template,svg,iframe,form,button,nav,footer,aside,[role=navigation],[role=banner],[role=contentinfo],[aria-hidden=true],[hidden]';

export function parseHtml(html: string): ParsedDocument {
  const $ = cheerio.load(html);
  const title = $('meta[property="og:title"]').attr('content')?.trim() || $('title').first().text().trim() || $('h1').first().text().trim() || null;
  $(NOISE).remove();
  $('img').remove();
  const main = $('main,[role=main]').first();
  const article = $('article');
  const root = main.length ? main : article.length === 1 ? article : $('body');
  // Headers hold the page title inside <main> and menus outside it.
  if (root.is('body')) root.children('header').remove();
  return { title, markdown: turndown().turndown(root.html() ?? '') };
}

/** The part of the DOM Turndown hands to rules that is used here. */
interface DomNode {
  textContent: string | null;
  querySelectorAll(selector: string): ArrayLike<DomNode>;
}

function turndown(): TurndownService {
  const service = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' });
  service.addRule('table', {
    filter: 'table',
    replacement: (_content, node) => {
      const rows = Array.from((node as unknown as DomNode).querySelectorAll('tr'), (tr) =>
        Array.from(tr.querySelectorAll('th,td'), (cell) => (cell.textContent ?? '').replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim()),
      );
      return tableToMarkdown(rows.filter((r) => r.some(Boolean)));
    },
  });
  // Only the text matters for search; a link's address is noise in the vector.
  service.addRule('link', { filter: 'a', replacement: (content) => content });
  return service;
}

function tableToMarkdown(rows: string[][]): string {
  if (!rows.length) return '';
  const width = Math.max(...rows.map((r) => r.length));
  const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => r[i] ?? '').join(' | ')} |`;
  return `\n\n${line(rows[0]!)}\n|${' --- |'.repeat(width)}\n${rows.slice(1).map(line).join('\n')}\n\n`;
}

/** Each row becomes one line naming its columns, so a passage makes sense without the header row. */
function csvToMarkdown(text: string): string {
  const [header, ...rows] = parseCsv(text);
  if (!header) return '';
  if (!rows.length) return header.join(', ');
  return rows
    .map((row) => row.map((value, i) => (value.trim() ? `${header[i]?.trim() || `Column ${i + 1}`}: ${value.trim().replace(/\s*\n\s*/g, ' ')}` : null)).filter(Boolean).join('; '))
    .filter(Boolean)
    .map((line) => `- ${line}`)
    .join('\n');
}

/** RFC 4180, with the separator (comma, semicolon or tab) taken from the first line. */
export function parseCsv(text: string): string[][] {
  const first = text.slice(0, text.search(/[\r\n]|$/));
  const separator = [',', ';', '\t'].map((s) => ({ s, n: first.split(s).length })).sort((a, b) => b.n - a.n)[0]!.s;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const endRow = () => {
    row.push(cell);
    if (row.some((c) => c.trim())) rows.push(row);
    row = [];
    cell = '';
  };
  for (let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') cell += text[i++];
      else quoted = false;
    } else if (c === '"' && !cell) quoted = true;
    else if (c === separator) {
      row.push(cell);
      cell = '';
    } else if (c === '\n') endRow();
    else if (c !== '\r') cell += c;
  }
  endRow();
  return rows;
}
