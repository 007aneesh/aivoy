import Link from 'next/link';
import { requireSession } from '@/lib/auth/session';
import { getContainer } from '@/lib/container';
import { previewInvite } from '@/lib/services';
import { AcceptInvite } from './AcceptInvite';

export const dynamic = 'force-dynamic';

/** Shows who is inviting and to what role, then accepts on click. Signing in comes first (middleware). */
export default async function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const { user } = await requireSession();
  const invite = await previewInvite(getContainer().db, token);

  return (
    <main style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', padding: 24 }}>
      <div className="card" style={{ maxWidth: 440, width: '100%', padding: 24 }}>
        {invite ? (
          <>
            <h1 style={{ fontSize: 20, marginTop: 0 }}>Join {invite.organizationName}</h1>
            <p className="muted text-sm">
              You were invited as <strong>{invite.role}</strong>. You are signed in as {user.email ?? user.name ?? 'this account'}.
            </p>
            <AcceptInvite token={token} />
          </>
        ) : (
          <>
            <h1 style={{ fontSize: 20, marginTop: 0 }}>This invite link does not work</h1>
            <p className="muted text-sm">It may have expired, been used already or been revoked. Ask the person who sent it for a new one.</p>
            <Link href="/dashboard" className="btn btn-secondary">Go to the console</Link>
          </>
        )}
      </div>
    </main>
  );
}
