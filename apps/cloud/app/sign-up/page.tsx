import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { AuthPage } from '@/components/AuthPage';
import { OwnSignIn } from '@/components/OwnSignIn';
import { devAuthEnabled } from '@/lib/auth/mode';

export const metadata: Metadata = { title: 'Create your account' };
export const dynamic = 'force-dynamic';

export default function SignUpPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  // The dev auth provider signs everyone in; there is nothing to sign in to.
  if (devAuthEnabled()) redirect('/dashboard');
  return (
    <AuthPage>
      <OwnSignIn mode="sign-up" searchParams={searchParams} />
    </AuthPage>
  );
}
