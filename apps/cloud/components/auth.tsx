import 'server-only';
import type { ReactNode } from 'react';
import { ClerkProvider, SignedIn, SignedOut, UserButton } from '@clerk/nextjs';
import { devAuthEnabled } from '@/lib/auth/mode';

/** True when the console runs with the dev auth provider (never in production). */
export function isDevAuth(): boolean {
  return devAuthEnabled();
}

/** Wraps the app in Clerk's provider unless the dev provider is active. */
export function AuthRoot({ children }: { children: ReactNode }) {
  return isDevAuth() ? <>{children}</> : <ClerkProvider>{children}</ClerkProvider>;
}

/** Renders `signedIn` or `signedOut`. With the dev provider everyone is signed in. */
export function AuthSwitch({ signedIn, signedOut }: { signedIn: ReactNode; signedOut: ReactNode }) {
  if (isDevAuth()) return <>{signedIn}</>;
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
  return <UserButton />;
}
