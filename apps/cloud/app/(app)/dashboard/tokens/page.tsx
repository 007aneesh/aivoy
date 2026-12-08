import { authorize } from '@aivoy/core';
import { ReadOnly } from '@/components/ReleaseBanner';
import { Empty, PageHeader, Section } from '@/components/ui';
import { requireSession } from '@/lib/auth/session';
import { getContainer } from '@/lib/container';
import { listKeys } from '@/lib/services';
import { AddTokenForm } from './AddTokenForm';
import { TokenRow, type TokenViewModel } from './TokenRow';

export const dynamic = 'force-dynamic';

export default async function TokensPage() {
  const { actor } = await requireSession();
  const rows = await listKeys(getContainer().db, actor);
  const canManage = authorize(actor.role, 'keys.manage');

  const tokens: TokenViewModel[] = rows.map(({ key: t, environment }) => ({
    environment,
    id: t.id,
    publicToken: t.publicToken,
    label: t.label,
    allowedOrigins: t.allowedOrigins,
    monthlyMessageCap: t.monthlyMessageCap,
    revoked: !!t.revokedAt,
    lastUsedAt: t.lastUsedAt ? t.lastUsedAt.toISOString() : null,
    createdAt: t.createdAt.toISOString(),
  }));

  return (
    <div>
      <PageHeader
        title="Publishable keys"
        description="Keys the embedded widget uses. Each key serves one environment's published version. The origin allowlist is enforced on every request."
      />

      <Section title="Keys">
        {tokens.length === 0 ? (
          <Empty>No keys yet. Create one below.</Empty>
        ) : (
          tokens.map((t) => <TokenRow key={t.id} token={t} />)
        )}
      </Section>

      <Section title="Create key">
        <ReadOnly when={!canManage} reason="only owners and admins manage keys.">
          <AddTokenForm />
        </ReadOnly>
      </Section>
    </div>
  );
}
