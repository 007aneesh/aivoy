'use client';

import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { Button } from '@/components/ui';
import { authRequest, signInMessage } from './auth-client';

const NAMES = { github: 'GitHub', google: 'Google' } as const;

export interface SignInFormProps {
  mode: 'sign-in' | 'sign-up';
  providers: (keyof typeof NAMES)[];
  password: boolean;
  /** A path on this console. */
  next: string;
  errorCode: string | null;
}

export function SignInForm({ mode, providers, password, next, errorCode }: SignInFormProps) {
  const [error, setError] = useState(errorCode ? signInMessage(errorCode) : null);
  const [pending, setPending] = useState(false);
  const signingUp = mode === 'sign-up';

  async function run(path: string, body: object) {
    setError(null);
    setPending(true);
    const res = await authRequest(path, body);
    // A full page load, so that the server sees the new session.
    if (!res.error) return window.location.assign(res.url ?? next);
    setError(res.error);
    setPending(false);
  }

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const [email, secret] = [String(form.get('email')), String(form.get('password'))];
    void run(signingUp ? '/sign-up/email' : '/sign-in/email', { email, password: secret, ...(signingUp ? { name: String(form.get('name')).trim() } : {}) });
  }

  const other = `${signingUp ? '/sign-in' : '/sign-up'}?next=${encodeURIComponent(next)}`;
  return (
    <div className="card" style={{ maxWidth: 380, width: '100%', padding: 24, display: 'grid', gap: 16 }}>
      <h1 style={{ fontSize: 20, margin: 0 }}>{signingUp ? 'Create your aivoy account' : 'Sign in to aivoy'}</h1>
      {error && (
        <p role="alert" style={{ color: 'var(--danger)', fontSize: 13, margin: 0 }}>
          {error}
        </p>
      )}
      {providers.map((id) => (
        <Button key={id} type="button" variant="secondary" disabled={pending} onClick={() => void run('/sign-in/social', { provider: id, callbackURL: next })}>
          Continue with {NAMES[id]}
        </Button>
      ))}
      {password && (
        <form onSubmit={submit} style={{ display: 'grid', gap: 12 }}>
          {signingUp && (
            <label className="field">
              <span className="field-label">Name</span>
              <input className="input" name="name" required maxLength={80} autoComplete="name" />
            </label>
          )}
          <label className="field">
            <span className="field-label">Email</span>
            <input className="input" name="email" type="email" required autoComplete="email" />
          </label>
          <label className="field">
            <span className="field-label">Password</span>
            <input className="input" name="password" type="password" required minLength={signingUp ? 12 : undefined} maxLength={128} autoComplete={signingUp ? 'new-password' : 'current-password'} />
            {signingUp && <span className="field-hint">At least 12 characters.</span>}
          </label>
          <Button type="submit" disabled={pending}>
            {pending ? 'One moment…' : signingUp ? 'Create account' : 'Sign in'}
          </Button>
          <p className="muted text-sm" style={{ margin: 0 }}>
            {signingUp ? 'Have an account? ' : 'New here? '}
            <Link href={other}>{signingUp ? 'Sign in' : 'Create an account'}</Link>
          </p>
          {!signingUp && <p className="muted text-sm" style={{ margin: 0 }}>Forgot your password? Ask the person who runs this console to reset it.</p>}
        </form>
      )}
    </div>
  );
}
