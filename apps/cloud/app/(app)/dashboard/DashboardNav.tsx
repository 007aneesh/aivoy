'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

type Item = { href: string; label: string; section?: string; needs?: 'audit' | 'usage' };

const ALL_ITEMS: Item[] = [
  { href: '/dashboard',            label: 'Overview',    section: 'BUILD' },
  { href: '/dashboard/assistant',  label: 'Assistant' },
  { href: '/dashboard/tools',      label: 'Tools' },
  { href: '/dashboard/knowledge',  label: 'Knowledge' },
  { href: '/dashboard/providers',  label: 'Providers' },
  { href: '/dashboard/releases',   label: 'Releases',    section: 'SHIP' },
  { href: '/dashboard/tokens',     label: 'Keys' },
  { href: '/dashboard/limits',     label: 'Limits' },
  { href: '/dashboard/playground', label: 'Playground' },
  { href: '/dashboard/members',    label: 'Members',     section: 'ORGANIZATION' },
  { href: '/dashboard/usage',      label: 'Usage',       needs: 'usage' },
  { href: '/dashboard/audit',      label: 'Audit log',   needs: 'audit' },
];

export function DashboardNav({ canReadAudit, canReadUsage }: { canReadAudit: boolean; canReadUsage: boolean }) {
  const pathname = usePathname();
  const ITEMS = ALL_ITEMS.filter((i) => (i.needs === 'audit' ? canReadAudit : i.needs === 'usage' ? canReadUsage : true));
  return (
    <nav style={{ marginTop: 16, display: 'flex', flexDirection: 'column', gap: 1 }}>
      {ITEMS.map((item, idx) => {
        const isActive =
          item.href === '/dashboard'
            ? pathname === '/dashboard'
            : pathname?.startsWith(item.href);
        const showHeader = !!item.section;
        return (
          <div key={item.href}>
            {showHeader && (
              <div
                style={{
                  fontSize: 10,
                  fontWeight: 600,
                  color: 'var(--muted)',
                  letterSpacing: '0.08em',
                  padding: '14px 8px 4px',
                }}
              >
                {item.section}
              </div>
            )}
            <Link
              href={item.href}
              style={{
                display: 'block',
                padding: '7px 10px',
                borderRadius: 6,
                fontSize: 13,
                color: isActive ? 'var(--accent)' : 'var(--fg-soft)',
                background: isActive ? 'var(--accent-soft)' : 'transparent',
                fontWeight: isActive ? 500 : 400,
                textDecoration: 'none',
                transition: 'background-color 120ms, color 120ms',
              }}
            >
              {item.label}
            </Link>
          </div>
        );
      })}
    </nav>
  );
}
