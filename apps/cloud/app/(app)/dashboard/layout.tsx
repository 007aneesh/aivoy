import Link from 'next/link';
import { authorize } from '@aivoy/core';
import { AccountButton } from '@/components/auth';
import { requireSession } from '@/lib/auth/session';
import { MobileShellNav } from '@/components/MobileShellNav';
import { DashboardNav } from './DashboardNav';
import { OrgSwitcher } from './OrgSwitcher';

export const dynamic = 'force-dynamic';

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await requireSession();
  const role = session.actor.role;

  const sidebarBody = (
    <>
      <Link
        href="/dashboard"
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '6px 8px',
          color: 'inherit',
          fontWeight: 700,
          fontSize: 16,
          letterSpacing: '-0.01em',
        }}
      >
        <span className="brand-badge">a</span>
        aivoy
      </Link>

      <OrgSwitcher organizations={session.organizations} activeId={session.activeOrganization.id} />

      <DashboardNav canReadAudit={authorize(role, 'audit.read')} canReadUsage={authorize(role, 'usage.read')} />

      <div style={{ marginTop: 'auto', display: 'flex', alignItems: 'center', gap: 10, padding: '10px 8px', borderTop: '1px solid var(--border)' }}>
        <AccountButton email={session.user.email} />
        <Link href="/docs" className="btn btn-ghost btn-sm" style={{ marginLeft: 'auto' }}>
          Docs
        </Link>
      </div>
    </>
  );

  return (
    <div className="app-shell">
      <MobileShellNav brandHref="/dashboard" brandLabel="aivoy">
        {sidebarBody}
      </MobileShellNav>
      <aside className="app-sidebar desktop-only">{sidebarBody}</aside>
      <main className="app-main">
        <div className="app-main-narrow">{children}</div>
      </main>
    </div>
  );
}
