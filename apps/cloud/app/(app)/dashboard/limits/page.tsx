import type { Metadata } from 'next';
import { authorize } from '@aivoy/core';
import { PageHeader, Section } from '@/components/ui';
import { requireSession } from '@/lib/auth/session';
import { getContainer } from '@/lib/container';
import { getOrganizationLimits } from '@/lib/services';
import { LimitsForm } from './LimitsForm';

export const metadata: Metadata = { title: 'Limits' };
export const dynamic = 'force-dynamic';

export default async function LimitsPage() {
  const { actor } = await requireSession();
  const { db, config } = getContainer();
  const values = await getOrganizationLimits(db, actor);
  const canManage = authorize(actor.role, 'limits.manage');
  const d = config.runtime.limits;

  return (
    <div>
      <PageHeader
        title="Limits"
        description="Organization-wide rate limits and caps. A key's own limits apply first; empty fields use this instance's defaults. Visitors over a limit get 429 with Retry-After."
      />
      <Section title="Organization limits">
        <LimitsForm values={values} defaults={{ messagesPerMinute: d.orgPerMinute, concurrentRuns: d.orgConcurrentRuns }} canManage={canManage} />
      </Section>
      <Section title="Per visitor (instance settings)">
        <div style={{ padding: 16, fontSize: 12, color: 'var(--muted)' }}>
          Each address may start {d.ipPerMinute.toLocaleString()} requests a minute and each chat may send {d.sessionPerMinute.toLocaleString()} messages a minute, up to{' '}
          {d.messagesPerSession.toLocaleString()} messages per chat. Whoever runs this instance sets these with <code>AIVOY_LIMIT_*</code> variables.
        </div>
      </Section>
    </div>
  );
}
