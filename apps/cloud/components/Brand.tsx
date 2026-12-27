import Link from 'next/link';

/** The mark is a lowercase "a" that holds a message. */
export function Brand({ href = '/', suffix }: { href?: string; suffix?: string }) {
  return (
    <Link href={href} className="brand">
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden>
        <circle cx="10" cy="12" r="7" stroke="currentColor" strokeWidth="4" />
        <path d="M19 5v14" stroke="currentColor" strokeWidth="4" strokeLinecap="round" />
        <circle cx="10" cy="12" r="2.2" fill="var(--mark)" />
      </svg>
      aivoy
      {suffix && <small>{suffix}</small>}
    </Link>
  );
}
