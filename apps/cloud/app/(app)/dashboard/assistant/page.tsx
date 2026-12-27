import type { Metadata } from 'next';
import { authorize } from '@aivoy/core';
import { ReadOnly, ReleaseBanner } from '@/components/ReleaseBanner';
import { PageHeader, Section } from '@/components/ui';
import { requireSession } from '@/lib/auth/session';
import { getContainer } from '@/lib/container';
import { getDraft, listCollections, listCredentials, releaseStatus } from '@/lib/services';
import { AssistantForm } from './AssistantForm';

export const metadata: Metadata = { title: 'Assistant' };
export const dynamic = 'force-dynamic';

export default async function AssistantPage() {
  const { actor } = await requireSession();
  const { db } = getContainer();
  const [assistant, credentials, status, collections] = await Promise.all([
    getDraft(db, actor.organizationId),
    listCredentials(db, actor),
    releaseStatus(db, actor),
    listCollections(db, actor),
  ]);
  const providers = credentials
    .map((c) => ({ id: c.id, label: c.label, provider: c.provider, model: c.model }))
    .sort((a, b) => a.label.localeCompare(b.label));

  return (
    <div>
      <PageHeader
        title="Assistant"
        description="How your assistant looks, talks and answers. Visitors see changes after you publish them."
      />

      <ReleaseBanner environments={status.environments} />

      <Section title="Settings">
        <ReadOnly when={!authorize(actor.role, 'assistant.edit')} reason="your role cannot edit the assistant.">
        <AssistantForm
          initial={
            assistant
              ? {
                  name: assistant.name,
                  greeting: assistant.greeting,
                  systemPrompt: assistant.systemPrompt,
                  suggestedPrompts: assistant.suggestedPrompts ?? [],
                  providerCredentialId: assistant.providerCredentialId,
                  avatarUrl: assistant.avatarUrl,
                  theme: assistant.theme as Record<string, unknown> | null,
                  knowledge: assistant.knowledge,
                }
              : null
          }
          providers={providers}
          usedProviderId={status.draft.model?.credentialId ?? null}
          collections={collections.map(({ id, name, documents }) => ({ id, name, documents }))}
        />
        </ReadOnly>
      </Section>
    </div>
  );
}
