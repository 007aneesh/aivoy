import 'server-only';
import { redirect } from 'next/navigation';
import { passwordSignIn } from '@aivoy/config';
import { safeReturnPath } from '@/lib/auth/mode';
import { getOwnAuth, ownAuthConfig } from '@/lib/auth/own';
import { headers } from 'next/headers';
import { SignInForm } from './SignInForm';

type Params = Promise<Record<string, string | string[] | undefined>>;

/** The sign-in and sign-up page of aivoy's own sign-in. */
export async function OwnSignIn({ mode, searchParams }: { mode: 'sign-in' | 'sign-up'; searchParams: Params }) {
  const params = await searchParams;
  const one = (name: string) => (typeof params[name] === 'string' ? params[name] : null);
  const next = safeReturnPath(one('next'));
  if (await getOwnAuth().currentUser(await headers())) redirect(next);
  const config = ownAuthConfig();
  return (
    <SignInForm
      mode={mode}
      providers={[...(config.github ? (['github'] as const) : []), ...(config.google ? (['google'] as const) : [])]}
      password={passwordSignIn(config)}
      next={next}
      errorCode={one('error')}
    />
  );
}
