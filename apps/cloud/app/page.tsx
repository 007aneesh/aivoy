import Link from 'next/link';
import { AuthSwitch } from '@/components/auth';

import { embedSnippet } from '@/lib/snippet';

const APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? 'https://aivoy.vercel.app';

export default function HomePage() {
  return (
    <>
      <Header />
      <main className="landing">
        <section className="hero">
          <div>
            <h1>Answer every visitor with an AI assistant that knows your business</h1>
            <p>It answers from your website and documents, looks things up on your own systems, and goes on your site with one line of code. Open source, with the AI model you choose.</p>
            <div className="row" style={{ flexWrap: 'wrap' }}>
              <AuthSwitch
                signedOut={
                  <Link href="/sign-up" className="btn btn-primary btn-lg">
                    Build your assistant
                  </Link>
                }
                signedIn={
                  <Link href="/dashboard" className="btn btn-primary btn-lg">
                    Open your console
                  </Link>
                }
              />
              <Link href="/docs" className="btn btn-secondary btn-lg">
                Read the docs
              </Link>
            </div>
          </div>
          <Demo />
        </section>

        <section>
          <h2>Live in four steps</h2>
          <ol className="landing-grid landing-steps">
            <Point title="1. Connect a model" body="Use your own OpenAI, Anthropic, Gemini, Groq or Grok account. You pay them directly." />
            <Point title="2. Describe it" body="Say what your business does and how the assistant should talk. Start from an example." />
            <Point title="3. Try it" body="Ask what your visitors would ask, and adjust until the answers are right." />
            <Point title="4. Add it to your site" body="Paste one line of code. It works on any website, with no other changes." />
          </ol>
          <pre className="code code-block" style={{ marginTop: 32 }}>{embedSnippet(APP_URL, 'pk_…')}</pre>
        </section>

        <section>
          <h2>What you get</h2>
          <ul className="landing-grid">
            <Point title="Answers with sources" body="Add your website or documents. Visitors see which page an answer came from." />
            <Point title="Your live data" body="The assistant asks your server about orders, stock or bookings through signed requests. Your data stays with you." />
            <Point title="Safe changes" body="Edits stay private until you publish them, and you can go back to an older version in one click." />
            <Point title="Made for teams" body="Give colleagues roles, invite them with a link and see who changed what." />
            <Point title="Costs under control" body="Set limits per visitor, per site and per month, and see usage by day." />
            <Point title="Yours to run" body="Apache 2.0 licensed. Host it yourself with Docker and Postgres, and keep every conversation on your servers." />
          </ul>
        </section>

        <section>
          <h2>Questions</h2>
          <Faq q="What does it cost?" a="aivoy is free and open source. You pay your AI provider for the messages your assistant answers. Gemini and Groq have free plans to start with." />
          <Faq q="Do I need a developer?" a="Not to build and test the assistant. Someone who can edit your site's HTML has to paste the code once. Connecting live data does need a developer." />
          <Faq q="Is my AI provider key safe?" a="We store it encrypted and use it only on the server to call your provider. It never reaches your visitors' browsers, and nobody can read it back in the console." />
          <Faq
            q="Can I build my own chat window?"
            a={
              <>
                Yes. The <code className="code">aivoy</code> npm package has React components and a hook without any interface. The <Link href="/docs">docs</Link> show how.
              </>
            }
          />
        </section>
      </main>
      <footer className="row" style={{ borderTop: '1px solid var(--border)', padding: 24, justifyContent: 'center', gap: 20, fontSize: 13 }}>
        <Link href="/docs">Docs</Link>
        <a href="https://github.com/007aneesh/aivoy">GitHub</a>
        <Link href="/dashboard">Console</Link>
      </footer>
    </>
  );
}

/** What visitors see. A picture in HTML, so it stays sharp and follows the theme. */
function Demo() {
  return (
    <div className="demo" role="img" aria-label="Example chat: a visitor asks about returning shoes, and the assistant answers with the source page and looks up the order.">
      <div aria-hidden>
        <div className="demo-head">Ask Juniper Shoes</div>
        <div className="demo-body">
          <span className="bubble">Hi! Looking for something, or need help with an order?</span>
          <span className="bubble is-visitor">Can I return shoes I wore once?</span>
          <span className="bubble">
            Yes, within 30 days, if the soles are clean. Returns are free.
            <br />
            <span className="pill" style={{ marginTop: 8 }}>Source: Returns</span>
          </span>
          <span className="bubble is-visitor">Where is order 1042?</span>
          <span className="bubble">It left our warehouse this morning and should arrive on Thursday.</span>
        </div>
      </div>
    </div>
  );
}

function Point({ title, body }: { title: string; body: string }) {
  return (
    <li style={{ margin: 0 }}>
      <h3>{title}</h3>
      <p>{body}</p>
    </li>
  );
}

function Header() {
  return (
    <header
      style={{
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        padding: '16px 24px',
        borderBottom: '1px solid var(--border)',
        gap: 12,
      }}
    >
      <Link href="/" style={{ fontWeight: 700, fontSize: 18, color: 'inherit' }}>
        aivoy
      </Link>
      <nav style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 14 }}>
        <Link href="/docs" className="header-link">Docs</Link>
        <a
          href="https://www.npmjs.com/package/aivoy"
          target="_blank"
          rel="noopener noreferrer"
          aria-label="aivoy on npm"
          className="header-icon-link"
          title="npm"
        >
          <NpmIcon />
        </a>
        <a
          href="https://github.com/007aneesh/aivoy"
          target="_blank"
          rel="noopener noreferrer"
          aria-label="aivoy on GitHub"
          className="header-icon-link"
          title="GitHub"
        >
          <GitHubIcon />
        </a>
        <AuthSwitch
          signedOut={<>
          <Link href="/sign-in" className="header-link">Sign in</Link>
        </>}
          signedIn={<>
          <Link href="/dashboard" style={{ color: 'var(--accent)', fontWeight: 500, padding: '6px 10px' }}>
            Console
          </Link>
        </>}
        />
      </nav>
    </header>
  );
}

function NpmIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <path d="M0 7.334v8h6.666v1.332H12v-1.332h12v-8H0zm6.666 6.664H5.334v-4H3.999v4H1.335V8.667h5.331v5.331zm4-5.331h5.334v5.333h-2.667v-4h-1.333v4h-1.334v-5.333zm12 5.331h-2.667v-4h-1.333v4h-2.667V8.667h6.667v5.331z"/>
    </svg>
  );
}

function GitHubIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.4 3-.405 1.02.005 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/>
    </svg>
  );
}

function Faq({ q, a }: { q: string; a: React.ReactNode }) {
  return (
    <details
      style={{
        borderBottom: '1px solid var(--border)',
        padding: '14px 0',
      }}
    >
      <summary style={{ cursor: 'pointer', fontWeight: 500 }}>{q}</summary>
      <div style={{ color: 'var(--muted)', marginTop: 8, fontSize: 14 }}>{a}</div>
    </details>
  );
}
