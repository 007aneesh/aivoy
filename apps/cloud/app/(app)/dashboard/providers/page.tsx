import type { Metadata } from 'next';
import { authorize } from '@aivoy/core';
import { ActionButton } from '@/components/ActionButton';
import { ReadOnly } from '@/components/ReleaseBanner';
import { Badge, Empty, PageHeader, Row, Section } from '@/components/ui';
import { requireSession } from '@/lib/auth/session';
import { getContainer } from '@/lib/container';
import { listCredentials } from '@/lib/services';
import { providerOf, PROVIDERS } from '@/lib/providers';
import { AddProviderForm } from './AddProviderForm';
import { deleteProvider } from './actions';
import { AccountActions } from './ModelPicker';

export const metadata: Metadata = { title: 'AI models' };
export const dynamic = 'force-dynamic';

export default async function ProvidersPage() {
  const { actor } = await requireSession();
  const rows = await listCredentials(getContainer().db, actor);
  const canManage = authorize(actor.role, 'credentials.manage');

  return (
    <div>
      <PageHeader
        title="AI models"
        description="The accounts your assistant answers with. We encrypt each key and never show it again."
      />

      <Section title="Connected" description="Visitors get a new model after you publish.">
        {rows.length === 0 ? (
          <Empty>Nothing connected yet. Add your first one below.</Empty>
        ) : (
          rows.map((p) => {
            const provider = providerOf(p);
            const display = provider ? PROVIDERS[provider].name : prettyProvider(p.provider);
            return (
              <Row key={p.id} style={{ flexWrap: 'wrap' }}>
                <div>
                  <div style={{ fontWeight: 600 }}>{p.label}</div>
                  <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                    <Badge>{display}</Badge>{' '}
                    <code style={{ fontSize: 11 }}>{p.model}</code>
                    {p.legacy && (
                      <>
                        {' '}
                        <Badge tone="bad">legacy encryption: run aivoy secrets rewrap</Badge>
                      </>
                    )}
                    {p.baseUrl && (
                      <>
                        {' • '}
                        <span>{p.baseUrl}</span>
                      </>
                    )}
                  </div>
                </div>
                {canManage && (
                  <AccountActions account={{ id: p.id, model: p.model, provider }} label={p.label}>
                    <ActionButton action={deleteProvider} fields={{ id: p.id }} variant="danger" confirm="Delete this credential? This cannot be undone.">
                      Delete
                    </ActionButton>
                  </AccountActions>
                )}
              </Row>
            );
          })
        )}
      </Section>

      <Section
        title="Connect another"
        description="Anything that speaks the OpenAI API works too: choose OpenAI and enter its base URL."
      >
        <ReadOnly when={!canManage} reason="only owners and admins manage credentials.">
          <AddProviderForm />
        </ReadOnly>
      </Section>
    </div>
  );
}

function prettyProvider(p: string): string {
  switch (p) {
    case 'openai':
      return 'OpenAI';
    case 'anthropic':
      return 'Anthropic';
    case 'gemini':
      return 'Gemini';
    case 'grok':
      return 'Grok';
    default:
      return p;
  }
}
