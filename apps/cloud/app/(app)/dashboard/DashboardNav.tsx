'use client';

import { Fragment } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { NavIcon, type NavIconName } from '@/components/NavIcon';

type Item = { href: string; label: string; icon: NavIconName; section?: string; needs?: 'audit' | 'usage' };

const ALL_ITEMS: Item[] = [
  { href: '/dashboard',            label: 'Overview', icon: 'overview' },
  { href: '/dashboard/playground', label: 'Playground', icon: 'playground' },
  { href: '/dashboard/assistant',  label: 'Assistant', icon: 'assistant', section: 'Build' },
  { href: '/dashboard/knowledge',  label: 'Knowledge', icon: 'knowledge' },
  { href: '/dashboard/tools',      label: 'Tools', icon: 'tools' },
  { href: '/dashboard/providers',  label: 'AI models', icon: 'models' },
  { href: '/dashboard/releases',   label: 'Releases', icon: 'releases', section: 'Launch' },
  { href: '/dashboard/tokens',     label: 'Keys', icon: 'keys' },
  { href: '/dashboard/limits',     label: 'Limits', icon: 'limits' },
  { href: '/dashboard/members',    label: 'Members', icon: 'members', section: 'Organization' },
  { href: '/dashboard/usage',      label: 'Usage', icon: 'usage', needs: 'usage' },
  { href: '/dashboard/audit',      label: 'Audit log', icon: 'audit', needs: 'audit' },
];

export function DashboardNav({ canReadAudit, canReadUsage }: { canReadAudit: boolean; canReadUsage: boolean }) {
  const pathname = usePathname();
  const ITEMS = ALL_ITEMS.filter((i) => (i.needs === 'audit' ? canReadAudit : i.needs === 'usage' ? canReadUsage : true));
  return (
    <nav aria-label="Console" className="nav">
      {ITEMS.map((item) => {
        const isActive = item.href === '/dashboard' ? pathname === '/dashboard' : pathname?.startsWith(item.href);
        return (
          <Fragment key={item.href}>
            {item.section && <div className="nav-title">{item.section}</div>}
            <Link href={item.href} aria-current={isActive ? 'page' : undefined} className="nav-link">
              <NavIcon name={item.icon} />
              {item.label}
            </Link>
          </Fragment>
        );
      })}
    </nav>
  );
}
