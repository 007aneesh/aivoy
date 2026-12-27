import type { Metadata } from 'next';
import { authorize, releaseActionFor } from '@aivoy/core';
import { ActionButton } from '@/components/ActionButton';
import { LocalTime } from '@/components/LocalTime';
import { Badge, Empty, PageHeader, Section } from '@/components/ui';
import { requireSession } from '@/lib/auth/session';
import { getContainer } from '@/lib/container';
import { listReleases, listVersions, releaseStatus } from '@/lib/services';
import { promoteAction, rollbackAction } from './actions';
import { PublishForm } from './PublishForm';

export const metadata: Metadata = { title: 'Releases' };
export const dynamic = 'force-dynamic';

const ACTION_LABEL = { publish: 'Published', promote: 'Promoted', rollback: 'Rolled back' } as const;

export default async function ReleasesPage() {
  const { actor } = await requireSession();
  const { db } = getContainer();
  const [status, versions, releases] = await Promise.all([releaseStatus(db, actor), listVersions(db, actor), listReleases(db, actor, 30)]);
  const dev = status.environments.find((e) => e.slug === 'development');
  const prod = status.environments.find((e) => e.slug === 'production');
  const canRelease = (slug: string) => authorize(actor.role, releaseActionFor(slug));
  const canPromote = authorize(actor.role, 'release.production') && !!dev?.versionId && dev.versionId !== prod?.versionId;

  return (
    <div>
      <PageHeader
        title="Releases"
        description="Visitors get what Production runs. Publish to Development to test in the Playground, then promote that version to Production. You can go back to an older version at any time."
      />

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 12, marginBottom: 24 }}>
        {status.environments.map((env) => (
          <section key={env.slug} className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }} aria-label={`${env.name} environment`}>
            <div className="row-between">
              <h2 style={{ fontSize: 15, margin: 0 }}>{env.name}</h2>
              {env.version === null ? <Badge tone="bad">nothing published</Badge> : <Badge tone="good">version {env.version}</Badge>}
            </div>
            {env.unpublishedChanges ? (
              <div className="text-sm">
                <span className="pill pill-warning">Draft differs</span>
                <ul style={{ margin: '6px 0 0', paddingLeft: 18, fontSize: 12, color: 'var(--muted)' }}>
                  {env.changes.slice(0, 8).map((c) => (
                    <li key={c.field}>{c.summary}</li>
                  ))}
                  {env.changes.length > 8 && <li>and {env.changes.length - 8} more</li>}
                </ul>
              </div>
            ) : (
              <p className="muted text-sm" style={{ margin: 0 }}>Runs the current draft.</p>
            )}
            {canRelease(env.slug) ? (
              <PublishForm key={env.versionId ?? 'none'} environment={env.slug as 'development' | 'production'} label={env.name} disabled={!env.unpublishedChanges} />
            ) : (
              <p className="muted text-xs" style={{ margin: 0 }}>Your role cannot release to {env.name}.</p>
            )}
            {env.slug === 'production' && (
              <div>
                <ActionButton
                  action={promoteAction}
                  disabled={!canPromote}
                  confirm={`Point Production at version ${dev?.version}? Live chat on production keys changes immediately.`}
                  title={canPromote ? undefined : 'Development must run a different version than Production'}
                >
                  Promote Development{dev?.version ? ` (version ${dev.version})` : ''}
                </ActionButton>
              </div>
            )}
          </section>
        ))}
      </div>

      <Section title="Versions" description="Every published version, newest first. Versions never change.">
        {versions.length === 0 ? (
          <Empty>Nothing published yet.</Empty>
        ) : (
          <div className="table-scroll"><table className="table">
            <thead>
              <tr>
                <th>Version</th>
                <th>Note</th>
                <th>By</th>
                <th>Live in</th>
                <th>Roll back</th>
              </tr>
            </thead>
            <tbody>
              {versions.map((v) => (
                <tr key={v.id}>
                  <td>
                    <strong>v{v.version}</strong>
                    <div className="text-xs muted"><LocalTime at={v.createdAt} /></div>
                  </td>
                  <td>{v.note ?? <span className="muted">—</span>}</td>
                  <td className="text-xs">{v.createdByEmail ?? (v.createdBy ? 'deleted user' : 'migration')}</td>
                  <td>
                    {v.liveIn.length ? v.liveIn.map((e) => <Badge key={e} tone="good">{e}</Badge>) : <span className="muted">—</span>}
                  </td>
                  <td>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {(['development', 'production'] as const)
                        .filter((slug) => !v.liveIn.includes(slug) && canRelease(slug))
                        .map((slug) => (
                          <ActionButton
                            key={slug}
                            action={rollbackAction}
                            fields={{ environment: slug, versionId: v.id }}
                            variant="ghost"
                            confirm={`Point ${slug} at version ${v.version}? Live chat changes on the next message.`}
                          >
                            {slug === 'production' ? 'Prod' : 'Dev'} → v{v.version}
                          </ActionButton>
                        ))}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </Section>

      <Section title="History" description="Every time an environment changed version.">
        {releases.length === 0 ? (
          <Empty>No releases yet.</Empty>
        ) : (
          <div className="table-scroll"><table className="table">
            <tbody>
              {releases.map((r) => (
                <tr key={r.id}>
                  <td className="text-xs muted"><LocalTime at={r.createdAt} /></td>
                  <td>
                    {ACTION_LABEL[r.action]} <strong>{r.environment}</strong> to v{r.version}
                    {r.previousVersion != null && <span className="muted"> (was v{r.previousVersion})</span>}
                  </td>
                  <td className="text-xs">{r.actorEmail ?? 'migration'}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </Section>
    </div>
  );
}
