import type { Metadata } from 'next';
import Link from 'next/link';
import { C, Note, Page, Table } from '../parts';

export const metadata: Metadata = { title: 'Assistant and models' };

export default function Assistant() {
  return (
    <Page
      path="/docs/assistant"
      title="Assistant and models"
      lead="What the assistant is called, how it talks, which model answers and how the chat looks."
      sections={[['instructions', 'Instructions'], ['models', 'AI models'], ['look', 'Look']]}
    >
      <p>
        Edit these on the <Link href="/dashboard/assistant">Assistant</Link> page. Changes stay a draft until you <Link href="/docs/launch">publish</Link> them.
      </p>
      <h2 id="instructions">Instructions</h2>
      <p>Write them as you would brief a new colleague:</p>
      <ul>
        <li>Who you are and what you offer.</li>
        <li>What visitors usually need, and what a good answer looks like.</li>
        <li>What the assistant must never do, such as promise a refund or invent a price.</li>
        <li>What to do when it does not know: say so, and point to an address or a page.</li>
      </ul>
      <Note>
        Put facts that change, such as prices and opening hours, in <Link href="/docs/knowledge">Knowledge</Link> or behind a <Link href="/docs/tools">tool</Link>. Instructions are for behavior.
      </Note>
      <p>
        <b>Suggested questions</b> appear as buttons when the chat opens. Use three or four that you know it answers well.
      </p>

      <h2 id="models">AI models</h2>
      <p>
        You use your own account at a provider and pay them directly. Add keys on the <Link href="/dashboard/providers">AI models</Link> page. Only owners and admins can.
      </p>
      <Table
        head={['Provider', 'Suggested model', 'Can search knowledge']}
        rows={[
          ['OpenAI', <C key="m">gpt-4o-mini</C>, 'Yes'],
          ['Anthropic', <C key="m">claude-sonnet-4-6</C>, 'No'],
          ['Gemini', <C key="m">gemini-3.6-flash</C>, 'Yes'],
          ['Groq', <C key="m">llama-3.3-70b-versatile</C>, 'No'],
          ['Grok (xAI)', <C key="m">grok-3-mini</C>, 'No'],
        ]}
      />
      <p>
        Each account starts with the suggested model. To use another, choose <b>Change model</b> and pick one from the provider’s own list. Try it in the Playground; visitors get it after you publish.
      </p>
      <p>
        The last column is about finding passages in your content, which needs an embedding model. An assistant that answers with Anthropic can use a second key, such as a Gemini key, for its knowledge.
      </p>
      <p>
        Anything that speaks the OpenAI API works too, such as vLLM or Ollama. Choose OpenAI and enter its base URL.
      </p>
      <p>aivoy encrypts each key with its own data key and decrypts it on the server only to call the provider. Nobody can read a key back, and it never reaches a browser.</p>

      <h2 id="look">Look</h2>
      <Table
        head={['Setting', 'What it changes']}
        rows={[
          ['Accent color', 'The chat button, the send button and the visitor’s messages. Text on it is white, so choose a color dark enough to read.'],
          ['Color mode', 'Light, dark, or follow the visitor’s system.'],
          ['Launcher position', 'The bottom right or bottom left of the page.'],
          ['Avatar URL', 'A square picture for the chat button and header, served over HTTPS.'],
        ]}
      />
      <p>
        For finer control, set the chat’s CSS variables on your site, such as <C>--aivoy-radius</C>, <C>--aivoy-bg</C> or <C>--aivoy-bubble-assistant-bg</C>:
      </p>
      <pre className="code code-block">{`.aivoy-root { --aivoy-radius: 20px; }`}</pre>
    </Page>
  );
}
