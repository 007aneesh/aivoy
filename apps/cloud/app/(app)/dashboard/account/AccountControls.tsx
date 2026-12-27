'use client';

import { useState, type FormEvent } from 'react';
import { authRequest } from '@/components/auth-client';
import { Button } from '@/components/ui';

function Message({ error, done }: { error: string | null; done?: string | null }) {
  if (error) return <p role="alert" style={{ color: 'var(--danger)', fontSize: 13 }}>{error}</p>;
  return done ? <p role="status" className="text-sm">{done}</p> : null;
}

export function SignOutButtons() {
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  async function signOut(everywhere: boolean) {
    setPending(true);
    // Ending every session includes this one. Signing out then clears the cookie.
    const first = everywhere ? await authRequest('/revoke-sessions') : { error: null };
    const res = first.error ? first : await authRequest('/sign-out');
    if (!res.error) return window.location.assign('/sign-in');
    setError(res.error);
    setPending(false);
  }
  return (
    <div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <Button type="button" disabled={pending} onClick={() => void signOut(false)}>Sign out</Button>
        <Button type="button" variant="secondary" disabled={pending} onClick={() => void signOut(true)}>Sign out everywhere</Button>
      </div>
      <p className="muted text-sm">Everywhere ends your sessions in every browser, including this one.</p>
      <Message error={error} />
    </div>
  );
}

export function ChangePassword() {
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const element = e.currentTarget;
    const form = new FormData(element);
    setPending(true);
    setDone(null);
    const res = await authRequest('/change-password', { currentPassword: String(form.get('current')), newPassword: String(form.get('new')), revokeOtherSessions: true });
    setPending(false);
    setError(res.error);
    if (res.error) return;
    element.reset();
    setDone('Password changed. Your other browsers were signed out.');
  }
  return (
    <form onSubmit={submit} style={{ display: 'grid', gap: 12, maxWidth: 340 }}>
      <label className="field">
        <span className="field-label">Current password</span>
        <input className="input" name="current" type="password" required autoComplete="current-password" />
      </label>
      <label className="field">
        <span className="field-label">New password</span>
        <input className="input" name="new" type="password" required minLength={12} maxLength={128} autoComplete="new-password" />
        <span className="field-hint">At least 12 characters.</span>
      </label>
      <Button type="submit" disabled={pending}>{pending ? 'Changing…' : 'Change password'}</Button>
      <Message error={error} done={done} />
    </form>
  );
}
