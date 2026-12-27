import type { Metadata } from 'next';
import Link from 'next/link';
import { Note, Page } from './parts';

export const metadata: Metadata = { title: 'Docs', description: 'Build an AI assistant for your website with aivoy: set it up, teach it your content, connect your systems and put it on your site.' };

export default function GetStarted() {
  return (
    <Page
      path="/docs"
      title="Get started"
      lead="aivoy puts an AI assistant on your website. It answers from your content, looks things up on your systems and shows where an answer came from."
      sections={[['quickstart', 'Go live'], ['how', 'How it works'], ['next', 'Make it better']]}
    >
      <h2 id="quickstart">Go live in five minutes</h2>
      <p>
        You need an account with an AI provider. Gemini and Groq have free plans. <Link href="/sign-up">Create your aivoy account</Link>, and the console leads you through four steps:
      </p>
      <ol>
        <li>
          <b>Connect an AI model.</b> Choose a provider and paste its API key. aivoy checks the key, encrypts it and never shows it again.
        </li>
        <li>
          <b>Describe your assistant.</b> Give it a name, a first message and instructions. Start from one of the examples and fill in the parts in [brackets].
        </li>
        <li>
          <b>Try it.</b> Ask what your visitors would ask. Only your team can see this chat.
        </li>
        <li>
          <b>Put it on your site.</b> Enter your site’s address and copy the code it gives you. Paste it just before <code className="code">&lt;/body&gt;</code>.
        </li>
      </ol>
      <p>The Overview page tells you when the first message from your site arrives.</p>

      <h2 id="how">How it works</h2>
      <p>When a visitor sends a message:</p>
      <ol>
        <li>The chat on your site sends it to aivoy with your publishable key. aivoy checks that the key may be used on that site and that no limit is reached.</li>
        <li>aivoy finds the passages of your content that fit the question, if you added any.</li>
        <li>Your AI model writes the answer. It can ask your server for live data on the way, through tools you set up.</li>
        <li>The answer appears word by word, with links to its sources.</li>
      </ol>
      <Note>Your own systems stay where they are. aivoy never connects to your database: it sends signed requests to addresses you choose.</Note>

      <h2 id="next">Make it better</h2>
      <ul>
        <li>
          <Link href="/docs/knowledge">Add your website or documents</Link>, so answers come from your content.
        </li>
        <li>
          <Link href="/docs/tools">Connect live data</Link>, such as orders, stock or bookings.
        </li>
        <li>
          <Link href="/docs/assistant#look">Match your brand</Link> with your color, picture and suggested questions.
        </li>
        <li>
          <Link href="/docs/visitors">Recognize signed-in visitors</Link>, so chats follow them to other devices.
        </li>
      </ul>
      <p>
        Want to run aivoy yourself? See <Link href="/docs/self-hosting">Self-hosting</Link>.
      </p>
    </Page>
  );
}
