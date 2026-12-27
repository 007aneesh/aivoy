import Link from 'next/link';
import type { EnvironmentStatus } from '@/lib/services';

/**
 * Tells editors that draft changes are not live yet, per environment. Draft
 * edits never reach chat until someone publishes.
 */
export function ReleaseBanner({ environments }: { environments: EnvironmentStatus[] }) {
  const pending = environments.filter((e) => e.unpublishedChanges);
  if (pending.length === 0) {
    return (
      <div className="card" style={{ padding: '10px 14px', marginBottom: 16, fontSize: 13 }}>
        <span className="pill pill-success">Published</span>{' '}
        Development and Production run the current draft.
      </div>
    );
  }
  return (
    <div className="card" style={{ padding: '10px 14px', marginBottom: 16, fontSize: 13, display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
      <span className="pill pill-warning">Unpublished changes</span>
      <span style={{ flex: 1, minWidth: 200 }}>
        {pending
          .map((e) => (e.version === null ? `${e.name}: nothing published yet` : `${e.name} runs version ${e.version}`))
          .join(' · ')}
        . Visitors see your edits after you publish.
      </span>
      <Link href="/dashboard/playground" className="btn btn-secondary btn-sm">
        Try it
      </Link>
      <Link href="/dashboard/releases" className="btn btn-primary btn-sm">
        Review and publish
      </Link>
    </div>
  );
}

/** Wraps a form so it renders read-only for roles that cannot change it. The server enforces the same rule. */
export function ReadOnly({ when, children, reason }: { when: boolean; children: React.ReactNode; reason: string }) {
  if (!when) return <>{children}</>;
  return (
    <div>
      <p className="muted text-xs" style={{ padding: '8px 16px 0', margin: 0 }}>
        Read-only: {reason}
      </p>
      <fieldset disabled style={{ border: 0, margin: 0, padding: 0, opacity: 0.7 }}>
        {children}
      </fieldset>
    </div>
  );
}
