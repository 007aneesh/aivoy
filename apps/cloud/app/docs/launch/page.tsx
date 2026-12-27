import type { Metadata } from 'next';
import Link from 'next/link';
import { C, Note, Page, Table } from '../parts';

export const metadata: Metadata = { title: 'Releases, keys and limits' };

export default function Launch() {
  return (
    <Page
      path="/docs/launch"
      title="Releases, keys and limits"
      lead="Decide what visitors get, which sites may use it and how much it may cost."
      sections={[['releases', 'Releases'], ['keys', 'Keys'], ['origins', 'Allowed sites'], ['limits', 'Limits']]}
    >
      <h2 id="releases">Releases</h2>
      <p>
        Your edits to the assistant and its tools are a draft. Publishing saves the draft as a numbered version that never changes. There are two environments, and each runs one version:
      </p>
      <ul>
        <li>
          <b>Development</b> is for your team. The Playground and Development keys use it.
        </li>
        <li>
          <b>Production</b> is what visitors get.
        </li>
      </ul>
      <p>
        On the <Link href="/dashboard/releases">Releases</Link> page, publish to Development, try it, and promote that version to Production. If something goes wrong, roll back to an older version. The next message uses it.
      </p>
      <Note>Knowledge is the exception. New content in a collection is used as soon as it is ready, in both environments.</Note>

      <h2 id="keys">Keys</h2>
      <p>
        A publishable key starts with <C>pk_</C> and connects the chat on your site to an environment. It is meant to be public: it can only start chats, from the sites you allow. Create one for each site, so that you can limit or revoke them one by one.
      </p>

      <h2 id="origins">Allowed sites</h2>
      <p>List each site as the browser sends it: the protocol, the name, and the port if there is one.</p>
      <Table
        head={['Entry', 'Allows']}
        rows={[
          [<C key="o">https://shop.example</C>, 'That site only'],
          [<C key="o">https://www.shop.example</C>, 'The www address, which counts as another site'],
          [<C key="o">http://localhost:3000</C>, 'Testing on your computer'],
        ]}
      />
      <p>There are no wildcards. Every site on the list can spend your AI budget. A key without any site works only from a server, never from a browser.</p>

      <h2 id="limits">Limits</h2>
      <p>
        The defaults suit a normal site. Set your own for a key on the <Link href="/dashboard/tokens">Keys</Link> page, and for the whole organization on the <Link href="/dashboard/limits">Limits</Link> page. The first limit reached applies.
      </p>
      <Table
        head={['Limit', 'Default']}
        rows={[
          ['Messages per minute, per internet address', '60'],
          ['Messages per minute, per chat', '20'],
          ['Messages per chat', '200'],
          ['New chats per minute, per key', '120'],
          ['Messages per minute, per key', '600'],
          ['Messages per minute, whole organization', '1,200'],
          ['Answers written at the same time, whole organization', '100'],
          ['Messages per month, per key or organization', 'No cap'],
          ['Model tokens per day, whole organization', 'No cap'],
        ]}
      />
      <Note>Set a monthly cap or a daily token budget before you launch, and a spending limit with your AI provider as well.</Note>
      <p>
        Per-chat limits apply to chats that use v2. The <Link href="/dashboard/usage">Usage</Link> page shows messages and tokens by key and by day.
      </p>
    </Page>
  );
}
