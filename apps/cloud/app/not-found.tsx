import type { Metadata } from 'next';
import Link from 'next/link';

export const metadata: Metadata = { title: 'Page not found' };

export default function NotFound() {
  return (
    <main className="message-page">
      <h1>Page not found</h1>
      <p>It may have moved, or the link is incomplete.</p>
      <Link href="/dashboard" className="btn btn-primary">
        Go to your console
      </Link>
    </main>
  );
}
