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
          <div className="table-scroll"><table className="table">
            <thead>
              <tr>
                <th>When</th>
                <th>Who</th>
                <th>Action</th>
                <th>Details</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => (
                <tr key={e.id}>
                  <td>
                    <span className="text-xs"><LocalTime at={e.createdAt} /></span>
                    {e.ip && <div className="text-xs muted">{e.ip}</div>}
                  </td>
                  <td>{e.actorLabel}</td>
                  <td>
                    <code className="code">{e.action}</code>
                    {e.targetType && (
                      <div className="text-xs muted">
                        {e.targetType}
                        {e.targetId ? ` ${e.targetId.slice(0, 13)}` : ''}
                      </div>
                    )}
                  </td>
                  <td>
                    {Object.keys(e.metadata).length > 0 && (
                      <code className="text-xs" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                        {JSON.stringify(e.metadata)}
                      </code>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table></div>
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
