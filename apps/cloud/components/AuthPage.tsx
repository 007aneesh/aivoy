import type { ReactNode } from 'react';
import { Brand } from './Brand';

/** The frame around signing in: the form, and next to it what it leads to. */
export function AuthPage({ children }: { children: ReactNode }) {
  return (
    <div className="auth">
      <div className="auth-form">
        <Brand />
        <main>{children}</main>
      </div>
      <aside className="auth-stage">
        <p>Your website can answer back</p>
        <ul>
          <li>Answers from your pages and documents, with the source</li>
          <li>Looks up orders, stock and bookings on your systems</li>
          <li>Goes live with one line of code</li>
        </ul>
      </aside>
    </div>
  );
}
