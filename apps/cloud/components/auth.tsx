import 'server-only';
import type { ReactNode } from 'react';
import { cookies } from 'next/headers';
import Link from 'next/link';
import { ClerkProvider, SignedIn, SignedOut, UserButton } from '@clerk/nextjs';
import { devAuthEnabled, hasSessionCookie, ownAuthEnabled } from '@/lib/auth/mode';

/** True when the console runs with the dev auth provider (never in production). */
export function isDevAuth(): boolean {
  return devAuthEnabled();
}

/** Wraps the app in Clerk's provider when Clerk signs people in. */
export function AuthRoot({ children }: { children: ReactNode }) {
  return isDevAuth() || ownAuthEnabled() ? <>{children}</> : <ClerkProvider>{children}</ClerkProvider>;
}

/** Renders `signedIn` or `signedOut`. With the dev provider everyone is signed in. */
export async function AuthSwitch({ signedIn, signedOut }: { signedIn: ReactNode; signedOut: ReactNode }) {
  if (isDevAuth()) return <>{signedIn}</>;
  if (ownAuthEnabled()) return <>{hasSessionCookie(await cookies()) ? signedIn : signedOut}</>;
  return (
    <>
      <SignedIn>{signedIn}</SignedIn>
      <SignedOut>{signedOut}</SignedOut>
    </>
  );
}

export function AccountButton({ email }: { email: string | null }) {
  if (isDevAuth()) {
    return (
      <span className="pill" title="AIVOY_AUTH_PROVIDER=dev: everyone is signed in as this user">
        dev · {email}
      </span>
    );
  }
  if (ownAuthEnabled()) {
    return (
      <Link href="/dashboard/account" className="pill" title={email ?? undefined} style={{ maxWidth: 130, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {email ?? 'Account'}
      </Link>
    );
  }
  return <UserButton />;
}
