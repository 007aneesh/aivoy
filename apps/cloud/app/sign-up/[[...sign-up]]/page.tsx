import { SignUp } from '@clerk/nextjs';
import { redirect } from 'next/navigation';
import { isDevAuth } from '@/components/auth';
import { OwnSignIn } from '@/components/OwnSignIn';
import { ownAuthEnabled } from '@/lib/auth/mode';

export const dynamic = 'force-dynamic';

export default function SignUpPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  // The dev auth provider signs everyone in; there is nothing to sign in to.
  if (isDevAuth()) redirect('/dashboard');
  return (
    <main
      style={{
        minHeight: '100vh',
        display: 'grid',
        placeItems: 'center',
        padding: 24,
      }}
    >
      {ownAuthEnabled() ? <OwnSignIn mode="sign-up" searchParams={searchParams} /> : <SignUp />}
    </main>
  );
}
