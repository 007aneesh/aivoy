import Link from 'next/link';
import { count, eq, sql } from 'drizzle-orm';
import { authorize } from '@aivoy/core';
import { schema } from '@aivoy/db';
import { Code, CopyButton, PageHeader } from '@/components/ui';
import { requireSession } from '@/lib/auth/session';
import { getContainer } from '@/lib/container';
import { setupState, type SetupState } from '@/lib/services';
import { providerOf } from '@/lib/providers';
import { embedSnippet } from '@/lib/snippet';
import { SetupFlow } from './setup/SetupFlow';

export const dynamic = 'force-dynamic';

export default async function DashboardPage() {
  const { actor, activeOrganization } = await requireSession();
  const { db, config } = getContainer();
  const state = await setupState(db, actor, new URL(config.app.publicUrl).origin);

  if (!state.isLive) {
    const { persona, model } = state.draft;
    return (
      <div>
        <PageHeader title="Put an AI assistant on your site" description="Four steps, about five minutes. You need an account with an AI provider." />
        <SetupFlow
          model={model && { id: model.credentialId, model: model.model, provider: providerOf(model) }}
          assistant={{ name: persona.name, greeting: persona.greeting, systemPrompt: persona.instructions || null }}
          testToken={state.development.version !== null ? (state.testKey?.publicToken ?? null) : null}
          can={{
            connect: authorize(actor.role, 'credentials.manage'),
            describe: authorize(actor.role, 'assistant.edit'),
            launch: authorize(actor.role, 'release.production') && authorize(actor.role, 'keys.manage'),
          }}
        />
      </div>
    );
  }
  return <Live state={state} organization={activeOrganization.name} organizationId={actor.organizationId} appUrl={config.app.publicUrl} canEdit={authorize(actor.role, 'assistant.edit')} />;
}

async function Live({ state, organization, organizationId, appUrl, canEdit }: { state: SetupState; organization: string; organizationId: string; appUrl: string; canEdit: boolean }) {
  const { db } = getContainer();
  const { usageEvents, tools } = schema;
  const within = (interval: string) => sql<number>`count(*) filter (where ${usageEvents.createdAt} > now() - ${interval}::interval)::int`;
  const [[usage], [toolRow]] = await Promise.all([
    db
      .select({
        day: within('1 day'),
        week: within('7 days'),
        tokens: sql<number>`coalesce(sum(${usageEvents.inputTokens} + ${usageEvents.outputTokens}), 0)::float8`,
        toolCalls: sql<number>`coalesce(sum(${usageEvents.toolCallCount}), 0)::int`,
      })
      .from(usageEvents)
      .where(sql`${usageEvents.organizationId} = ${organizationId} and ${usageEvents.createdAt} > now() - interval '7 days'`),
    db.select({ n: count() }).from(tools).where(eq(tools.organizationId, organizationId)),
  ]);
  const { draft, production, liveKey } = state;
  const installed = liveKey!.lastUsedAt !== null || liveKey!.allowedOrigins.length === 0;
  const snippet = embedSnippet(appUrl, liveKey!.publicToken);
  const ideas = [
    !draft.knowledge && { href: '/dashboard/knowledge', title: 'Teach it your content', body: 'Add your website or documents, and answers come with sources.' },
    !toolRow?.n && { href: '/dashboard/tools', title: 'Connect live data', body: 'Let it look up orders, stock or bookings on your server.' },
    { href: '/dashboard/assistant', title: 'Match your brand', body: 'Set the color, picture and suggested questions.' },
  ].filter((i) => !!i);

  return (
    <div className="stack" style={{ gap: 24 }}>
      <header className="row-between" style={{ flexWrap: 'wrap' }}>
        <div>
          <h1>{organization}</h1>
          <p className="muted" style={{ marginTop: 4 }}>
            {draft.persona.name} is live, on version {production.version}
            {draft.model ? ` with ${draft.model.model}` : ''}.
          </p>
        </div>
        <Link href="/dashboard/playground" className="btn btn-secondary">
          Open Playground
        </Link>
      </header>

      {!installed && (
        <section className="card stack" aria-labelledby="install">
          <div>
            <h2 id="install">Add this code to your site</h2>
            <p className="muted text-sm" style={{ marginTop: 4 }}>
              Paste it just before <code className="code">&lt;/body&gt;</code> on every page that should have the chat. It works on {liveKey!.allowedOrigins.filter((o) => o !== new URL(appUrl).origin).join(' and ') || new URL(appUrl).origin}.
            </p>
          </div>
          <Code block>{snippet}</Code>
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <CopyButton text={snippet} label="Copy code" variant="primary" />
            <span className="muted text-sm">Waiting for the first message from your site. This box goes away once it arrives.</span>
          </div>
        </section>
      )}

      {production.unpublishedChanges && (
        <section className="callout row-between" style={{ flexWrap: 'wrap' }}>
          <span>You have changes that visitors do not see yet.</span>
          <Link href="/dashboard/releases" className="btn btn-primary btn-sm">
            Review and publish
          </Link>
        </section>
      )}

      <dl className="stat-grid">
        <Stat label="Messages today" value={usage?.day ?? 0} hint="last 24 hours" />
        <Stat label="Messages this week" value={usage?.week ?? 0} hint="last 7 days" />
        <Stat label="Tool calls" value={usage?.toolCalls ?? 0} hint="last 7 days" />
        <Stat label="Tokens used" value={usage?.tokens ?? 0} hint="last 7 days" />
      </dl>

      {canEdit && (
        <section>
          <h2 style={{ marginBottom: 12 }}>Make it better</h2>
          <div className="idea-grid">
            {ideas.map((i) => (
              <Link key={i.href} href={i.href} className="card idea">
                <strong>{i.title}</strong>
                <span className="muted text-sm">{i.body}</span>
              </Link>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

function Stat({ label, value, hint }: { label: string; value: number; hint: string }) {
  return (
    <div className="card">
      <dt className="text-sm muted">{label}</dt>
      <dd>{new Intl.NumberFormat('en', { notation: value >= 10_000 ? 'compact' : 'standard' }).format(value)}</dd>
      <span className="text-xs muted">{hint}</span>
    </div>
  );
}
