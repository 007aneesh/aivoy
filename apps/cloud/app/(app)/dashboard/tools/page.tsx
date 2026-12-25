import { authorize } from '@aivoy/core';
import { ReadOnly, ReleaseBanner } from '@/components/ReleaseBanner';
import { Empty, PageHeader, Section } from '@/components/ui';
import { requireSession } from '@/lib/auth/session';
import { getContainer } from '@/lib/container';
import { getOrganization, listTools, releaseStatus } from '@/lib/services';
import { ToolForm } from './ToolForm';
import { ToolRow, type ToolViewModel } from './ToolRow';
import { WebhookSecretPanel } from './WebhookSecretPanel';

export const dynamic = 'force-dynamic';

export default async function ToolsPage() {
  const { actor } = await requireSession();
  const { db } = getContainer();
  const [org, rows, status] = await Promise.all([getOrganization(db, actor), listTools(db, actor.organizationId), releaseStatus(db, actor)]);
  const canEdit = authorize(actor.role, 'assistant.edit');
  const canRotate = authorize(actor.role, 'webhook_secret.rotate');

  const tools: ToolViewModel[] = rows.map((t) => ({
    id: t.id,
    name: t.name,
    description: t.description,
    webhookUrl: t.webhookUrl,
    inputSchema: t.inputSchema,
    renderAs: t.renderAs,
    enabled: t.enabled,
  }));

  return (
    <div>
      <PageHeader
        title="Tools"
        description="When the LLM calls a tool, aivoy POSTs the args to your webhook (HMAC-SHA256 signed). Whatever JSON you return is fed back into the conversation. Tool changes are part of the draft."
      />

      <ReleaseBanner environments={status.environments} />

      <Section
        title="Webhook signing secret"
        description="One secret for every tool below. Adding a new tool requires zero new env vars on your server."
      >
        {canRotate ? (
          <WebhookSecretPanel initial={org.webhookSigningSecret} />
        ) : (
          <p className="muted text-sm" style={{ padding: 16, margin: 0 }}>Only owners and admins can see or rotate the signing secret.</p>
        )}
      </Section>

      <Section title="Configured tools">
        {tools.length === 0 ? (
          <Empty>No tools yet — add one below.</Empty>
        ) : (
          tools.map((t) => <ToolRow key={t.id} tool={t} readOnly={!canEdit} />)
        )}
      </Section>

      <Section title="Add tool">
        <ReadOnly when={!canEdit} reason="your role cannot edit tools.">
          <ToolForm />
        </ReadOnly>
      </Section>
    </div>
  );
}
