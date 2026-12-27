import type { Metadata } from 'next';
import Link from 'next/link';
import { authorize } from '@aivoy/core';
import { ActionButton } from '@/components/ActionButton';
import { PageHeader, Section } from '@/components/ui';
import { requireSession } from '@/lib/auth/session';
import { getContainer } from '@/lib/container';
import { setupState } from '@/lib/services';
import { previewAction } from '../setup/actions';
import { Playground } from './Playground';

export const metadata: Metadata = { title: 'Playground' };
export const dynamic = 'force-dynamic';

export default async function PlaygroundPage() {
  const { actor } = await requireSession();
  if (!authorize(actor.role, 'playground.use')) return <PageHeader title="Playground" description="Your role cannot use the Playground. Ask an owner or admin for the editor role." />;
  const { db, config } = getContainer();
  const { draft, development, testKey } = await setupState(db, actor, new URL(config.app.publicUrl).origin);
  const ready = development.version !== null && testKey !== null;

  return (
    <div>
      <PageHeader title="Playground" description="Chat with your assistant before your visitors do. Nothing here affects your live site." />
      {!draft.model ? (
        <div className="card stack">
          <p>Your assistant needs an AI model before it can answer.</p>
          <div>
            <Link href="/dashboard/providers" className="btn btn-primary">
              Connect an AI model
            </Link>
          </div>
        </div>
      ) : (
        <>
          {(!ready || development.unpublishedChanges) && (
            <div className="callout row-between" style={{ marginBottom: 16, flexWrap: 'wrap' }}>
              <span>{ready ? 'You changed the assistant since this version. Update the Playground to try the changes.' : 'Load your assistant to start chatting.'}</span>
              <ActionButton action={previewAction} variant="primary" pendingLabel="Updating…">
                {ready ? 'Try my changes' : 'Start chatting'}
              </ActionButton>
            </div>
          )}
          {ready && (
            // A new version starts a new chat, so old answers do not steer it.
            <Section title={draft.persona.name} description={`Development, version ${development.version}`}>
              <Playground key={development.versionId} publicToken={testKey.publicToken} greeting={draft.persona.greeting} />
            </Section>
          )}
        </>
      )}
    </div>
  );
}
