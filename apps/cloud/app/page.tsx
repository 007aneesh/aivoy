import Link from 'next/link';
import { AuthSwitch } from '@/components/auth';
import { Brand } from '@/components/Brand';
import { embedSnippet } from '@/lib/snippet';
import { Trace } from './Trace';

const APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? 'https://aivoy.vercel.app';

export default function HomePage() {
  const snippet = embedSnippet(APP_URL, 'pk_…');
  return (
    <>
      <Header />
      <main className="landing">
        <section className="hero">
          <h1>Your website can answer back</h1>
          <div className="hero-lead">
            <p>aivoy is an AI assistant for your site. It reads your pages and documents, looks things up on your own systems, and shows visitors where an answer came from. Open source, with the AI model you choose.</p>
            <div className="hero-actions">
              <Start className="btn btn-primary btn-lg" />
              <Link href="/docs" className="btn btn-secondary btn-lg">
                Read the docs
              </Link>
            </div>
          </div>
          <Trace />
        </section>

        <section>
          <h2>Live in four steps</h2>
          <ol className="steps">
            <Point title="Connect a model" body="Use your own OpenAI, Anthropic, Gemini, Groq or Grok account. You pay them directly." />
            <Point title="Describe it" body="Say what your business does and how the assistant should talk. Start from an example." />
            <Point title="Try it" body="Ask what your visitors would ask, and adjust until the answers are right." />
            <Point title="Add one line" body="Paste the code into your site. It works on any website, with no other changes." />
          </ol>
          <div className="snippet">
            <code tabIndex={0}>{snippet.replace(/\s+/g, ' ').replace(' >', '>')}</code>
          </div>
        </section>

        <section className="split">
          <div>
            <h2>Built for the day after launch</h2>
            <p>Getting a chat window on a page is easy. These are the parts you need once visitors depend on it.</p>
          </div>
          <ul className="facts">
            <Point title="Answers with sources" body="Add your website or documents. The assistant cites the page it used, so visitors can check." />
            <Point title="Your live data" body="It asks your server about orders, stock or bookings through signed requests. Your database stays where it is." />
            <Point title="Safe changes" body="Edits stay private until you publish them, and you can go back to an older version in one click." />
            <Point title="Made for teams" body="Give colleagues roles, invite them with a link and see who changed what." />
            <Point title="Costs under control" body="Set limits per visitor, per site and per month, and see usage by day." />
            <Point title="Yours to run" body="Apache 2.0 licensed. Host it yourself with Docker and Postgres, and keep every conversation on your servers." />
          </ul>
        </section>

        <section className="split">
          <h2>Questions people ask first</h2>
          <div>
            <Faq q="What does it cost?" a="aivoy is free and open source. You pay your AI provider for the messages your assistant answers. Gemini and Groq have free plans to start with." />
            <Faq q="Do I need a developer?" a="Not to build and test the assistant. Someone who can edit your site's HTML has to paste the code once. Connecting live data does need a developer." />
            <Faq q="Is my AI provider key safe?" a="We store it encrypted and use it only on the server to call your provider. It never reaches your visitors' browsers, and nobody can read it back in the console." />
            <Faq
              q="Can I build my own chat window?"
              a={
                <>
                  Yes. The <code className="code">aivoy</code> npm package has React components and a hook without any interface. The <Link href="/docs/install#react">docs</Link> show how.
                </>
              }
            />
          </div>
        </section>

        <section className="closing">
          <h2>Ask your own site a question today</h2>
          <Start className="btn btn-mark btn-lg" />
        </section>
      </main>
      <footer className="site-footer">
        <div>
          <Brand />
          <span className="spacer" />
          <Link href="/docs">Docs</Link>
          <Link href="/docs/self-hosting">Self-hosting</Link>
          <a href="https://github.com/007aneesh/aivoy">GitHub</a>
          <a href="https://www.npmjs.com/package/aivoy">npm</a>
          <Link href="/dashboard">Console</Link>
        </div>
      </footer>
    </>
  );
}

/** The way in, worded for who is looking. */
function Start({ className }: { className: string }) {
  return (
    <AuthSwitch
      signedOut={
        <Link href="/sign-up" className={className}>
          Build your assistant
        </Link>
      }
      signedIn={
        <Link href="/dashboard" className={className}>
          Open your console
        </Link>
      }
    />
  );
}

function Point({ title, body }: { title: string; body: string }) {
  return (
    <li>
      <h3>{title}</h3>
      <p>{body}</p>
    </li>
  );
}

function Header() {
  return (
    <header className="site-header">
      <div>
        <Brand />
        <nav aria-label="Site">
          <Link href="/docs" className="header-link">Docs</Link>
          <a href="https://github.com/007aneesh/aivoy" className="header-icon-link" aria-label="aivoy on GitHub">
            <GitHubIcon />
          </a>
          <AuthSwitch
            signedOut={<Link href="/sign-in" className="btn btn-secondary">Sign in</Link>}
            signedIn={<Link href="/dashboard" className="btn btn-secondary">Console</Link>}
          />
        </nav>
      </div>
    </header>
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
    <details className="faq">
      <summary>{q}</summary>
      <div>{a}</div>
    </details>
  );
}
