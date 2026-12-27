import type { Metadata } from 'next';
import Link from 'next/link';
import { authorize } from '@aivoy/core';
import { LocalTime } from '@/components/LocalTime';
import { Empty, PageHeader, Section } from '@/components/ui';
import { requireSession } from '@/lib/auth/session';
import { getContainer } from '@/lib/container';
import { listAudit } from '@/lib/services';

export const metadata: Metadata = { title: 'Audit log' };
export const dynamic = 'force-dynamic';

const PAGE = 50;

export default async function AuditPage({ searchParams }: { searchParams: Promise<{ before?: string }> }) {
  const { actor } = await requireSession();
  if (!authorize(actor.role, 'audit.read')) {
    return <PageHeader title="Audit log" description="Only owners, admins and analysts can read the audit log." />;
  }
  const { before } = await searchParams;
  const entries = await listAudit(getContainer().db, actor, { limit: PAGE, before: before && /^\d+$/.test(before) ? before : undefined });

  return (
    <div>
      <PageHeader title="Audit log" description="Every change in this organization: who, what, when and from where. Entries cannot be edited." />
      <Section title="Events">
        {entries.length === 0 ? (
          <Empty>No events{before ? ' before this point' : ''}.</Empty>
        ) : (
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead>
              <tr style={{ textAlign: 'left' }}>
                <Th>When</Th>
                <Th>Who</Th>
                <Th>Action</Th>
                <Th>Details</Th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => (
                <tr key={e.id} style={{ borderTop: '1px solid var(--border)', verticalAlign: 'top' }}>
                  <Td>
                    <span className="text-xs"><LocalTime at={e.createdAt} /></span>
                    {e.ip && <div className="text-xs muted">{e.ip}</div>}
                  </Td>
                  <Td>{e.actorLabel}</Td>
                  <Td>
                    <code className="code">{e.action}</code>
                    {e.targetType && (
                      <div className="text-xs muted">
                        {e.targetType}
                        {e.targetId ? ` ${e.targetId.slice(0, 13)}` : ''}
                      </div>
                    )}
                  </Td>
                  <Td>
                    {Object.keys(e.metadata).length > 0 && (
                      <code className="text-xs" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                        {JSON.stringify(e.metadata)}
                      </code>
                    )}
                  </Td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>
      {entries.length === PAGE && (
        <Link href={`/dashboard/audit?before=${entries[entries.length - 1]!.id}`} className="btn btn-secondary btn-sm">
          Older events
        </Link>
      )}
    </div>
  );
}

function Th({ children }: { children: React.ReactNode }) {
  return <th style={{ padding: '8px 12px', fontSize: 11, fontWeight: 600, textTransform: 'uppercase', letterSpacing: 0.5 }}>{children}</th>;
}

function Td({ children }: { children: React.ReactNode }) {
  return <td style={{ padding: '10px 12px' }}>{children}</td>;
}
