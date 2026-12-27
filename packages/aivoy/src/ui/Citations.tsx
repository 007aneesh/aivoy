import { Fragment } from 'react';
import type { Citation, MessagePart } from '../core/types';

/** Only web addresses become links, whatever the server sends. */
const href = (c: Citation) => (c.url && /^https?:\/\//i.test(c.url) ? c.url : null);

interface Run {
  from: number;
  to: number;
  bold: boolean;
}

/** The text without its `**` markers, as ranges of the original, so citation offsets still fit. Bold stays within one line. */
function runs(text: string): Run[] {
  const out: Run[] = [];
  let at = 0;
  for (const m of text.matchAll(/\*\*(?=[^\s*]).*?\S\*\*/g)) {
    const end = m.index + m[0].length;
    out.push({ from: at, to: m.index, bold: false }, { from: m.index + 2, to: end - 2, bold: true });
    at = end;
  }
  out.push({ from: at, to: text.length, bold: false });
  return out;
}

/** The assistant's text: bold, and small source numbers where the citations stand. */
export function CitedText({ text, citations = [] }: { text: string; citations?: Citation[] }) {
  const all = runs(text);
  const between = (from: number, to: number) =>
    all.map((r) => {
      const piece = text.slice(Math.max(r.from, from), Math.max(r.from, from, Math.min(r.to, to)));
      return piece && (r.bold ? <strong key={r.from}>{piece}</strong> : <Fragment key={r.from}>{piece}</Fragment>);
    });
  let from = 0;
  const pieces = citations.map((c, i) => {
    const before = between(from, c.offset);
    from = Math.max(from, c.offset);
    const url = href(c);
    const label = `Source ${c.number}: ${c.title}`;
    return (
      <Fragment key={i}>
        {before}
        <sup className="aivoy-cite" title={c.title}>
          {url ? <a href={url} target="_blank" rel="noopener noreferrer" aria-label={label}>{c.number}</a> : <span aria-label={label} role="note">{c.number}</span>}
        </sup>
      </Fragment>
    );
  });
  return <>{pieces}{between(from, text.length)}</>;
}

/** Every cited source of a message once, by number. */
export function Sources({ parts }: { parts: MessagePart[] }) {
  const byNumber = new Map<number, Citation>();
  for (const p of parts) if (p.kind === 'text') for (const c of p.citations ?? []) if (!byNumber.has(c.number)) byNumber.set(c.number, c);
  if (!byNumber.size) return null;
  return (
    <ol className="aivoy-sources" aria-label="Sources">
      {[...byNumber.values()].sort((a, b) => a.number - b.number).map((c) => {
        const url = href(c);
        const heading = c.headingPath.filter((h) => h !== c.title).at(-1);
        const name = heading ? `${c.title}: ${heading}` : c.title;
        return (
          <li key={c.number}>
            <span className="aivoy-sources__n">{c.number}</span>
            {url ? <a href={url} target="_blank" rel="noopener noreferrer">{name}</a> : <span>{name}</span>}
          </li>
        );
      })}
    </ol>
  );
}
