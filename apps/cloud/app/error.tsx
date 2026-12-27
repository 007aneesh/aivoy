'use client';

import Link from 'next/link';

/** The server has logged the error; `digest` finds it there. */
export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <main className="message-page">
      <h1>This page did not load</h1>
      <p>Your work is saved. Try again, and if it keeps happening, tell the person who runs this console.</p>
      <div className="row">
        <button type="button" className="btn btn-primary" onClick={reset}>
          Try again
        </button>
        <Link href="/dashboard" className="btn btn-secondary">
          Go to Overview
        </Link>
      </div>
      {error.digest && <span className="muted text-xs">Error {error.digest}</span>}
    </main>
  );
}
