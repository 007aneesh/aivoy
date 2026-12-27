import type { Metadata } from 'next';
import Link from 'next/link';
import { embedSnippet } from '@/lib/snippet';
import { C, Code, HOST, Note, Page, Table } from '../parts';

export const metadata: Metadata = { title: 'Add it to your site' };

export default function Install() {
  return (
    <Page
      path="/docs/install"
      title="Add it to your site"
      lead="One script tag works on any website: plain HTML, Webflow, Shopify, WordPress or an app you built."
      sections={[['tag', 'The script tag'], ['frameworks', 'Next.js'], ['react', 'React package'], ['browser-tools', 'Browser tools'], ['privacy', 'What is stored']]}
    >
      <h2 id="tag">The script tag</h2>
      <p>
        Copy the code from <Link href="/dashboard/tokens">Keys</Link> and paste it just before <C>&lt;/body&gt;</C> on every page that should have the chat. It looks like this:
      </p>
      <Code>{embedSnippet(HOST, 'pk_...')}</Code>
      <p>The key is safe to publish. It works only on the sites you allow.</p>
      <Table
        head={['Attribute', 'What it does']}
        rows={[
          [<C key="a">data-token</C>, 'Your publishable key. Required.'],
          [<C key="a">data-protocol</C>, <>Use <C>v2</C>. It shows sources, keeps the conversation across pages and reloads, and reconnects when the network drops. Without it, the chat uses the older v1, which does none of these.</>],
          [<C key="a">data-host</C>, 'Where aivoy runs, if that is not where the script comes from.'],
          [<C key="a">data-target</C>, 'A CSS selector of the element to add the chat to. By default it goes at the end of the page.'],
        ]}
      />
      <Note>
        Added the chat before v2? Your tag keeps working. Add <C>data-protocol=&quot;v2&quot;</C> to it to show sources and keep conversations.
      </Note>

      <h2 id="frameworks">Next.js</h2>
      <p>Load it once in the root layout:</p>
      <Code>{`// app/layout.tsx
import Script from 'next/script';

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        {children}
        <Script
          src="${HOST}/embed/loader.js"
          data-token={process.env.NEXT_PUBLIC_AIVOY_KEY}
          data-protocol="v2"
          strategy="afterInteractive"
        />
      </body>
    </html>
  );
}`}</Code>

      <h2 id="react">React package</h2>
      <p>
        Use the <C>aivoy</C> npm package when you want your own card components or your own chat window.
      </p>
      <Code>{`npm install aivoy`}</Code>
      <Code>{`import { Concierge, V2Client } from 'aivoy';
import 'aivoy/styles.css';

const client = new V2Client({ host: '${HOST}/embed', publishableKey: 'pk_...' });

export function Chat() {
  return (
    <Concierge
      cloud={{ client, storageKey: 'my-site-chat' }}
      assistant={{ name: 'Juniper', greeting: 'Hi! How can I help?' }}
      theme={{ accent: '#1f3dff', position: 'bottom-right' }}
    />
  );
}`}</Code>
      <Note warning>
        <C>V2Client</C> needs a version of the package newer than 0.1.2. Until that is on npm, use the script tag.
      </Note>
      <p>For your own chat window, wrap your components in the provider and use the hook:</p>
      <Code>{`import { ConciergeProvider, useConcierge } from 'aivoy';

function MyChat() {
  const { messages, send, stop, clear, isStreaming, error } = useConcierge();
  // Render messages, and call send(text).
}

<ConciergeProvider cloud={{ client, storageKey: 'my-site-chat' }} assistant={{ name: 'Juniper' }}>
  <MyChat />
</ConciergeProvider>`}</Code>

      <h2 id="browser-tools">Browser tools</h2>
      <p>The assistant can also use functions of your page, for example to read the cart. Define them before the script tag:</p>
      <Code>{`<script>
  window.aivoyClientTools = [{
    name: 'getCart',
    description: 'What the visitor has in the cart. Use it when they ask about their cart or checkout.',
    parameters: { type: 'object', properties: {} },
    run: () => fetch('/cart.json').then((r) => r.json()),
  }];
</script>`}</Code>
      <p>The function runs in the visitor’s browser, and the model gets what it returns. Do not return anything the visitor may not see.</p>

      <h2 id="privacy">What is stored</h2>
      <p>
        With v2, conversations are stored on the aivoy server for 90 days by default. The visitor’s browser keeps a session token in <C>localStorage</C>, so that a reload finds the conversation again. Mention both in your privacy notice.
      </p>
    </Page>
  );
}
