import type { Metadata } from 'next';
import Link from 'next/link';
import { C, Page, Table } from '../parts';

export const metadata: Metadata = { title: 'Troubleshooting' };

const REPO_ISSUES = 'https://github.com/007aneesh/aivoy/issues';

export default function Troubleshooting() {
  return (
    <Page
      path="/docs/troubleshooting"
      title="Troubleshooting"
      lead="What you see, why, and what to do."
      sections={[['chat', 'The chat'], ['answers', 'Answers'], ['tools', 'Tools'], ['help', 'Get help']]}
    >
      <h2 id="chat">The chat does not work</h2>
      <Table
        head={['What you see', 'Why', 'What to do']}
        rows={[
          ['No chat button', 'The script did not load or the key was refused.', <>Open the browser’s console and look for lines that start with <C>[aivoy]</C>. They name the reason.</>],
          ['“Origin … is not allowed for this token”', 'The site is not on the key’s list.', <>Add the address shown in the message to the <Link href="/docs/launch#origins">allowed sites</Link>, exactly as it is written.</>],
          ['“This key is for server use only”', 'The key has no allowed sites.', 'Add your site to the key.'],
          ['“Invalid or revoked token”', 'The key was revoked or copied in part.', 'Copy the code again from Keys.'],
          ['“Nothing is published to Production yet”', 'The key’s environment has no version.', <>Publish on the <Link href="/dashboard/releases">Releases</Link> page.</>],
          ['“Waking up, this can take a minute”', 'The chat service sleeps when nobody uses it, on free hosting.', 'Wait. The message is sent when the service is up. A host that is always on avoids this.'],
          ['“Monthly message cap … reached”', 'A limit you set is used up.', <>Raise it under <Link href="/docs/launch#limits">Limits</Link>, or wait for the date in the message.</>],
        ]}
      />

      <h2 id="answers">The answers are not right</h2>
      <Table
        head={['What you see', 'Why', 'What to do']}
        rows={[
          ['My changes do not show', 'They are still a draft.', 'Publish to Production.'],
          ['No sources under the answers', 'The script tag is an old one, or the answer used no document.', <>Add <C>data-protocol=&quot;v2&quot;</C> to the <Link href="/docs/install">script tag</Link>.</>],
          ['It does not know something on my site', 'The page was not read, or the collection is not selected.', 'Open the collection and look for the page. Then check the Assistant page.'],
          ['“The model provider rejected the configured API key”', 'The key was deleted or replaced at the provider.', <>Add a working key under <Link href="/dashboard/providers">AI models</Link>, select it and publish.</>],
          ['“The model provider is rate limiting requests”', 'Your plan with the provider allows fewer requests.', 'Try again later or raise the plan. Free plans have low limits.'],
        ]}
      />

      <h2 id="tools">A tool fails</h2>
      <Table
        head={['What you see', 'Why', 'What to do']}
        rows={[
          ['The tool is never used', 'The description does not fit how people ask.', <>Rewrite the <Link href="/docs/tools#description">description</Link>, and check that the tool is enabled and published.</>],
          ['Your server answers 401', 'The secret differs, or the body was changed before the check.', <>See <Link href="/docs/webhooks#verify">Check the signature</Link>.</>],
          ['It fails after 15 seconds', 'Your server is too slow.', 'Return less, or prepare the data in advance.'],
          ['Raw data instead of cards', 'The reply does not have the card’s shape.', <>Compare it with <Link href="/docs/cards">Cards</Link>.</>],
        ]}
      />

      <h2 id="help">Get help</h2>
      <p>
        <a href={REPO_ISSUES}>Open an issue on GitHub</a> with what you did, what you expected and the message you saw. Leave out keys and secrets. Issues are public.
      </p>
    </Page>
  );
}
