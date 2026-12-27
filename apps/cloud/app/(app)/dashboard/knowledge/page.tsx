import type { Metadata } from 'next';
import { authorize } from '@aivoy/core';
import { canEmbed, DEFAULT_EMBEDDING_MODEL } from '@aivoy/llm';
import Link from 'next/link';
import { ReadOnly } from '@/components/ReleaseBanner';
import { Badge, Empty, PageHeader, Row, Section } from '@/components/ui';
import { requireSession } from '@/lib/auth/session';
import { getContainer } from '@/lib/container';
import { listCollections, listCredentials } from '@/lib/services';
import { CollectionForm } from './CollectionForm';

export const metadata: Metadata = { title: 'Knowledge' };
export const dynamic = 'force-dynamic';

export default async function KnowledgePage() {
  const { actor } = await requireSession();
  const { db } = getContainer();
  const [collections, credentials] = await Promise.all([listCollections(db, actor), listCredentials(db, actor)]);
  const canEdit = authorize(actor.role, 'knowledge.edit');
  const usable = credentials.flatMap((c) => (canEmbed(c.provider) ? [{ id: c.id, label: c.label, model: c.baseUrl ? '' : DEFAULT_EMBEDDING_MODEL[c.provider] }] : []));

  return (
    <div>
      <PageHeader title="Knowledge" description="Your website and documents. The assistant answers from them and shows its sources. New content is live as soon as it is ready, without publishing." />

      <Section title="Collections">
        {collections.length === 0 ? (
          <Empty>No collections yet. Create one below.</Empty>
        ) : (
          collections.map((c) => (
            <Row key={c.id}>
              <div>
                <Link href={`/dashboard/knowledge/${c.id}`} style={{ fontWeight: 600 }}>
                  {c.name}
                </Link>
                <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                  {c.documents} {c.documents === 1 ? 'document' : 'documents'} • <code style={{ fontSize: 11 }}>{c.embeddingModel}</code>
                  {c.description && ` • ${c.description}`}
                </div>
              </div>
              {c.failed > 0 && <Badge tone="bad">{`${c.failed} failed`}</Badge>}
            </Row>
          ))
        )}
      </Section>

      <Section title="New collection" description="A collection holds content that belongs together, such as your help center. Its embedding model cannot be changed later.">
        <ReadOnly when={!canEdit} reason="your role cannot edit knowledge.">
          {usable.length ? (
            <CollectionForm credentials={usable} />
          ) : (
            <Empty>
              Knowledge needs an OpenAI, Gemini or OpenAI-compatible credential. <Link href="/dashboard/providers">Add one under Providers</Link>.
            </Empty>
          )}
        </ReadOnly>
      </Section>
    </div>
  );
}
