import 'server-only';
import type { ReactNode } from 'react';
import { cookies } from 'next/headers';
import Link from 'next/link';
import { devAuthEnabled, hasSessionCookie } from '@/lib/auth/mode';

/** Renders `signedIn` or `signedOut`. With the dev provider everyone is signed in. */
export async function AuthSwitch({ signedIn, signedOut }: { signedIn: ReactNode; signedOut: ReactNode }) {
  return <>{devAuthEnabled() || hasSessionCookie(await cookies()) ? signedIn : signedOut}</>;
}

export function AccountButton({ email }: { email: string | null }) {
  if (devAuthEnabled()) {
    return (
      <span className="pill" title="AIVOY_AUTH_PROVIDER=dev: everyone is signed in as this user">
        dev · {email}
      </span>
    );
  }
  return (
    <Link href="/dashboard/account" className="pill" title={email ?? undefined} style={{ maxWidth: 130, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
      {email ?? 'Account'}
    </Link>
  );
}
