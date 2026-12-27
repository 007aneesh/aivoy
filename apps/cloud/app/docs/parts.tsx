import type { ReactNode } from 'react';
import Link from 'next/link';
import { CopyButton } from '@/components/ui';
import { DOCS, type DocPath } from './nav';

/** Where this console runs, so that people can copy examples as they are. */
export const HOST = (process.env.NEXT_PUBLIC_APP_URL ?? 'https://aivoy.vercel.app').replace(/\/$/, '');

/** A docs page: title, lead, its sections as links, the content, and the pages before and after it. */
export function Page({ path, title, lead, sections = [], children }: { path: DocPath; title: string; lead: ReactNode; sections?: [id: string, label: string][]; children: ReactNode }) {
  const all = DOCS.flatMap((g) => [...g.pages]);
  const i = all.findIndex((p) => p.href === path);
  const [before, after] = [all[i - 1], all[i + 1]];
  return (
    <>
      <h1>{title}</h1>
      <p className="lead">{lead}</p>
      {sections.length > 0 && (
        <nav className="on-page" aria-label="On this page">
          {sections.map(([id, label]) => (
            <a key={id} href={`#${id}`}>
              {label}
            </a>
          ))}
        </nav>
      )}
      {children}
      <nav className="next-page" aria-label="More pages">
        {before ? <Link href={before.href}>← {before.label}</Link> : <span />}
        {after && <Link href={after.href}>{after.label} →</Link>}
      </nav>
    </>
  );
}

export function C({ children }: { children: ReactNode }) {
  return <code className="code">{children}</code>;
}

export function Code({ children }: { children: string }) {
  return (
    <div className="codeblock">
      <pre tabIndex={0}>
        <code>{children}</code>
      </pre>
      <CopyButton text={children} />
    </div>
  );
}

export function Note({ children, warning = false }: { children: ReactNode; warning?: boolean }) {
  return <div className={`callout ${warning ? 'callout-warning' : 'callout-info'}`}>{children}</div>;
}

export function Table({ head, rows }: { head: string[]; rows: ReactNode[][] }) {
  return (
    <div className="table-scroll" tabIndex={0} role="region" aria-label={head.join(', ')}>
      <table className="table">
        <thead>
          <tr>
            {head.map((h) => (
              <th key={h} scope="col">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i}>
              {row.map((cell, j) => (
                <td key={j}>{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
