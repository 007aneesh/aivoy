import type { Metadata } from 'next';
import Link from 'next/link';
import { Note, Page, Table } from '../parts';

export const metadata: Metadata = { title: 'Knowledge' };

export default function Knowledge() {
  return (
    <Page
      path="/docs/knowledge"
      title="Knowledge"
      lead="Add your website and documents. The assistant answers from them and shows visitors the source."
      sections={[['add', 'Add content'], ['use', 'Use it'], ['answers', 'How answers are found'], ['better', 'Better answers']]}
    >
      <h2 id="add">Add content</h2>
      <ol>
        <li>
          On the <Link href="/dashboard/knowledge">Knowledge</Link> page, create a collection. It holds content that belongs together, such as your help center. Choose an OpenAI or Gemini key, or an OpenAI-compatible one with an embedding model.
        </li>
        <li>Open the collection and add content in any of these ways.</li>
      </ol>
      <Table
        head={['Source', 'Details']}
        rows={[
          ['Website', 'Enter a page or a sitemap. aivoy follows links on the same site, respects robots.txt, and reads up to 500 pages. Limit it to some paths, or skip some. It reads the site again every day, week or 30 days, or only when you ask.'],
          ['Files', 'PDF, Word (.docx), Markdown, HTML, CSV and text, up to 20 MB each.'],
          ['Text', 'Write or paste it in the console. Markdown works.'],
        ]}
      />
      <Note>A collection’s embedding model cannot be changed later. To use another one, create a new collection.</Note>

      <h2 id="use">Use it</h2>
      <p>
        On the <Link href="/dashboard/assistant">Assistant</Link> page, choose up to five collections, then publish. After that, new and changed content is used as soon as it is ready, without publishing again.
      </p>
      <p>You also choose when the assistant searches:</p>
      <ul>
        <li>
          <b>Before every answer.</b> The more reliable choice. It adds up to 4,000 input tokens to each message.
        </li>
        <li>
          <b>When the model decides to.</b> Costs less when most messages need no documents.
        </li>
      </ul>

      <h2 id="answers">How answers are found</h2>
      <p>
        aivoy splits your content into passages by heading. For each question it searches them by meaning and by keyword, and gives the best ones to the model. The model marks which passages it used. aivoy checks each mark against the passages it gave, so a made-up source never reaches a visitor.
      </p>
      <p>Visitors see a small number in the text and a list of sources below it. Web pages are links. Files and texts show their title.</p>
      <Note>
        Sources need <Link href="/docs/install">data-protocol=&quot;v2&quot;</Link> in your script tag. The code in the console has it. The Playground shows answers without their sources.
      </Note>
      <p>When a source changes, only the changed passages are processed again. If an update fails, the last good version stays in use.</p>

      <h2 id="better">Better answers</h2>
      <ul>
        <li>Use clear headings. A passage is found by its heading as well as its text.</li>
        <li>Leave out pages that contradict each other, such as old price lists.</li>
        <li>Write down what people ask and your site does not say, as a short text.</li>
        <li>Everything in a collection can be quoted to any visitor. Do not add internal documents.</li>
      </ul>
    </Page>
  );
}
