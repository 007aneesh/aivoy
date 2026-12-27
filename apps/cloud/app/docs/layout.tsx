import type { ReactNode } from 'react';
import Link from 'next/link';
import { Brand } from '@/components/Brand';
import { MobileShellNav } from '@/components/MobileShellNav';
import { DocsNav } from './DocsNav';

export default function DocsLayout({ children }: { children: ReactNode }) {
  const sidebar = (
    <>
      <Brand suffix="docs" />
      <DocsNav />
      <div className="row" style={{ marginTop: 20, padding: '14px 10px 0', borderTop: '1px solid var(--border)', fontSize: 13 }}>
        <Link href="/dashboard">Console</Link>
        <a href="https://github.com/007aneesh/aivoy">GitHub</a>
      </div>
    </>
  );
  return (
    <div className="docs-shell">
      <MobileShellNav suffix="docs">{sidebar}</MobileShellNav>
      <aside className="docs-sidebar desktop-only">{sidebar}</aside>
      <main className="docs-main">
        <article className="docs-content prose">{children}</article>
      </main>
    </div>
  );
}
