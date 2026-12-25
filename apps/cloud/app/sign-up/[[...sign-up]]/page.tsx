import { SignUp } from '@clerk/nextjs';
import { redirect } from 'next/navigation';
import { isDevAuth } from '@/components/auth';

export default function SignUpPage() {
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
      <SignUp />
    </main>
  );
}
