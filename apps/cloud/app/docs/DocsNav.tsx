'use client';

import { useEffect } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { DOCS, MOVED } from './nav';

export function DocsNav() {
  const pathname = usePathname();
  const router = useRouter();

  useEffect(() => {
    if (pathname !== '/docs') return;
    const follow = () => {
      const to = MOVED[window.location.hash.slice(1)];
      if (to && !to.startsWith('/docs#')) router.replace(to);
    };
    follow();
    window.addEventListener('hashchange', follow);
    return () => window.removeEventListener('hashchange', follow);
  }, [pathname, router]);

  return (
    <nav aria-label="Docs" className="nav">
      {DOCS.map((group) => (
        <div key={group.title}>
          <div className="nav-title">{group.title}</div>
          {group.pages.map((p) => (
            <Link key={p.href} href={p.href} className="nav-link" aria-current={pathname === p.href ? 'page' : undefined}>
              {p.label}
            </Link>
          ))}
        </div>
      ))}
    </nav>
  );
}
