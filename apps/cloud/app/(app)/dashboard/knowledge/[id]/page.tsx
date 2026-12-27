import { authorize } from '@aivoy/core';
import { MAX_BLOB_BYTES, MAX_PAGES, UPLOAD_EXTENSIONS } from '@aivoy/knowledge';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { after } from 'next/server';
import { ActionButton } from '@/components/ActionButton';
import { ReadOnly } from '@/components/ReleaseBanner';
import { Badge, Empty, PageHeader, Row, Section } from '@/components/ui';
import { requireSession } from '@/lib/auth/session';
import { getContainer } from '@/lib/container';
import { keepRuntimeAwake } from '@/lib/runtimeReady';
import { DOCUMENTS_SHOWN, getCollection, ServiceError } from '@/lib/services';
import { deleteCollection, deleteDocument, deleteWebsite, retryDocument, syncWebsite } from '../actions';
import { AutoRefresh, TextForm, UploadForm, WebsiteForm } from './forms';

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const muted = { fontSize: 12, color: 'var(--muted)', marginTop: 2 } as const;
const problem = { fontSize: 12, color: 'var(--danger)', marginTop: 2 } as const;
const STATUS = { pending: 'Waiting', processing: 'Processing', ready: 'Ready', failed: 'Failed' } as const;

export default async function CollectionPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { actor } = await requireSession();
  if (!UUID.test(id)) notFound();
  const { collection, sources, documents, counts } = await getCollection(getContainer().db, actor, id).catch((e) => {
    if (e instanceof ServiceError && e.status === 404) notFound();
    throw e;
  });
  const canEdit = authorize(actor.role, 'knowledge.edit');
  const websites = sources.filter((s) => s.type === 'crawl');
  const busy = counts.ready + counts.failed < counts.total || websites.some((s) => s.status === 'syncing');
  // This page renders after every upload and again every 3 s while work is left.
  if (busy) after(keepRuntimeAwake);

  return (
    <div>
      <AutoRefresh active={busy} />
      <p style={{ margin: '0 0 8px', fontSize: 13 }}>
        <Link href="/dashboard/knowledge">← Knowledge</Link>
      </p>
      <PageHeader
        title={collection.name}
        description={`${counts.ready} of ${counts.total} documents ready, ${counts.chunks} passages. Embedding model: ${collection.embeddingModel}.`}
        action={
          canEdit && (
            <ActionButton action={deleteCollection} fields={{ id }} variant="danger" confirm={`Delete "${collection.name}" and its ${counts.total} documents? This cannot be undone.`}>
              Delete collection
            </ActionButton>
          )
        }
      />

      <Section title="Websites">
        {websites.length === 0 ? (
          <Empty>No websites yet.</Empty>
        ) : (
          websites.map((s) => (
            <Row key={s.id}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 600 }}>{s.name}</div>
                <div style={muted}>
                  {s.lastSyncedAt ? `Last crawled ${s.lastSyncedAt.toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'Not crawled yet'}
                  {s.resyncHours ? ` • every ${s.resyncHours / 24} ${s.resyncHours === 24 ? 'day' : 'days'}` : ' • only when asked'}
                </div>
                {s.error && <div style={problem}>{s.error}</div>}
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                {s.status === 'syncing' && <Badge>Crawling</Badge>}
                {s.status === 'failed' && <Badge tone="bad">Failed</Badge>}
                {canEdit && (
                  <>
                    <ActionButton action={syncWebsite} fields={{ id: s.id }} disabled={s.status === 'syncing'}>
                      Crawl now
                    </ActionButton>
                    <ActionButton action={deleteWebsite} fields={{ id: s.id }} variant="danger" confirm={`Remove ${s.name} and its pages? This cannot be undone.`}>
                      Remove
                    </ActionButton>
                  </>
                )}
              </div>
            </Row>
          ))
        )}
      </Section>

      <Section title="Documents" description={counts.total > DOCUMENTS_SHOWN ? `Showing ${DOCUMENTS_SHOWN} of ${counts.total}: failed ones first, then the latest.` : undefined}>
        {documents.length === 0 ? (
          <Empty>No documents yet. Add some below.</Empty>
        ) : (
          documents.map((d) => (
            <Row key={d.id}>
              <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                <div style={{ fontWeight: 600 }}>{d.title}</div>
                <div style={muted}>
                  {d.uri !== d.title && `${d.uri} • `}
                  {d.chunkCount} {d.chunkCount === 1 ? 'passage' : 'passages'}
                </div>
                {d.error && <div style={problem}>{d.error}</div>}
                {d.status === 'failed' && d.chunkCount > 0 && <div style={muted}>The previous version is still used.</div>}
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexShrink: 0 }}>
                <Badge tone={d.status === 'ready' ? 'good' : d.status === 'failed' ? 'bad' : 'neutral'}>{STATUS[d.status]}</Badge>
                {canEdit && d.status === 'failed' && (
                  <ActionButton action={retryDocument} fields={{ id: d.id }}>
                    Try again
                  </ActionButton>
                )}
                {canEdit && (
                  <ActionButton action={deleteDocument} fields={{ id: d.id }} variant="danger" confirm={`Delete "${d.title}"? This cannot be undone.`}>
                    Delete
                  </ActionButton>
                )}
              </div>
            </Row>
          ))
        )}
      </Section>

      <Section title="Upload files" description={`${UPLOAD_EXTENSIONS.map((e) => `.${e}`).join(', ')}, up to ${MAX_BLOB_BYTES / 1024 / 1024} MB each. A file with the same name replaces the old one.`}>
        <ReadOnly when={!canEdit} reason="your role cannot edit knowledge.">
          <UploadForm collectionId={id} accept={UPLOAD_EXTENSIONS.map((e) => `.${e}`).join(',')} maxBytes={MAX_BLOB_BYTES} />
        </ReadOnly>
      </Section>

      <Section title="Add a website" description="Starts at a page and follows links on the same site, or reads a sitemap. Follows robots.txt.">
        <ReadOnly when={!canEdit} reason="your role cannot edit knowledge.">
          <WebsiteForm collectionId={id} maxPages={MAX_PAGES} />
        </ReadOnly>
      </Section>

      <Section title="Write text" description="For answers that are not on a page anywhere. Text with the same title replaces the old one.">
        <ReadOnly when={!canEdit} reason="your role cannot edit knowledge.">
          <TextForm collectionId={id} />
        </ReadOnly>
      </Section>
    </div>
  );
}
