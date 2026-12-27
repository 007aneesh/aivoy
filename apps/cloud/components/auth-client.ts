'use client';

const MESSAGES: Record<string, string> = {
  account_not_linked: 'You already have an account with this email address. Sign in the way you did the first time.',
  email_not_verified: 'Confirm your email address with GitHub or Google first, then try again.',
  email_not_found: 'GitHub or Google did not share an email address. Add one there, then try again.',
  signup_disabled: 'New accounts need an invitation. Open the invite link you were sent, then sign in.',
  access_denied: 'You cancelled signing in.',
  invalid_email_or_password: 'Wrong email address or password.',
  invalid_password: 'That is not your current password.',
  invalid_email: 'Enter a valid email address.',
  password_too_short: 'Use at least 12 characters.',
  password_too_long: 'Use at most 128 characters.',
  user_already_exists: 'There is already an account with this email address. Sign in instead.',
  user_already_exists_use_another_email: 'There is already an account with this email address. Sign in instead.',
  too_many_attempts: 'Too many attempts. Wait a minute, then try again.',
};

/** What to tell a person about an error code. Never shows the code's own text, which can come from the address bar. */
export function signInMessage(code: string | null | undefined): string {
  return MESSAGES[code?.toLowerCase() ?? ''] ?? 'That did not work. Try again.';
}

/** Calls the console's sign-in API. Resolves with an error message, or null. */
export async function authRequest(path: string, body: object = {}): Promise<{ error: string | null; url?: string }> {
  try {
    const res = await fetch(`/api/auth${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = (await res.json().catch(() => null)) as { code?: string; url?: string } | null;
    return res.ok ? { error: null, url: data?.url } : { error: signInMessage(data?.code) };
  } catch {
    return { error: 'The console could not be reached. Check your connection and try again.' };
  }
}
