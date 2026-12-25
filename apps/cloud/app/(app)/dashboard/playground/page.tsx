import { authorize } from '@aivoy/core';
import { PageHeader, Section } from '@/components/ui';
import { requireSession } from '@/lib/auth/session';
import { getContainer } from '@/lib/container';
import { listKeys, releaseStatus } from '@/lib/services';
import { Playground } from './Playground';

export const dynamic = 'force-dynamic';

export default async function PlaygroundPage() {
  const { actor } = await requireSession();
  if (!authorize(actor.role, 'playground.use')) {
    return (
      <div>
        <PageHeader title="Playground" description="Your role cannot use the playground." />
      </div>
    );
  }
  const { db } = getContainer();
  const [keys, status] = await Promise.all([listKeys(db, actor), releaseStatus(db, actor)]);
  // Prefer a Development key, so the playground tests what Development runs
  // before it is promoted. The console origin is allowed on every key.
  const active = keys.filter((k) => !k.key.revokedAt);
  const chosen = active.find((k) => k.environment === 'development') ?? active[0];
  const token = chosen?.key;
  const env = status.environments.find((e) => e.slug === chosen?.environment);

  return (
    <div>
      <PageHeader
        title="Playground"
        description="Live test of /embed/v1/chat. It answers with the published version of the key's environment, not the draft."
      />

      {!token ? (
        <Section title="No active key">
          <div style={{ padding: 24, color: 'var(--muted)' }}>
            Create one in <a href="/dashboard/tokens">Keys</a> first.
          </div>
        </Section>
      ) : (
        <Section
          title="Chat"
          description={`${env?.name ?? chosen!.environment} · ${env?.version ? `version ${env.version}` : 'nothing published'} · key ${token.label} (${token.publicToken.slice(0, 12)}…)`}
        >
          <Playground publicToken={token.publicToken} />
        </Section>
      )}
    </div>
  );
}
