import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { headers } from 'next/headers';
import { PageHeader, Section } from '@/components/ui';
import { devAuthEnabled } from '@/lib/auth/mode';
import { getOwnAuth } from '@/lib/auth/own';
import { requireSession } from '@/lib/auth/session';
import { ChangePassword, SignOutButtons } from './AccountControls';

export const metadata: Metadata = { title: 'Your account' };
export const dynamic = 'force-dynamic';

export default async function AccountPage() {
  if (devAuthEnabled()) notFound();
  const { user } = await requireSession();
  const hasPassword = await getOwnAuth().hasPassword(await headers());
  return (
    <div>
      <PageHeader title="Your account" description={`Signed in as ${user.email}.`} />
      <Section title="Sign out">
        <div style={{ padding: 16 }}>
          <SignOutButtons />
        </div>
      </Section>
      {hasPassword && (
        <Section title="Change your password">
          <div style={{ padding: 16 }}>
            <ChangePassword />
          </div>
        </Section>
      )}
    </div>
  );
}
