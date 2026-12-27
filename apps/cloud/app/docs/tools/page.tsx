import type { Metadata } from 'next';
import Link from 'next/link';
import { C, Code, Note, Page, Table } from '../parts';

export const metadata: Metadata = { title: 'Tools' };

export default function Tools() {
  return (
    <Page
      path="/docs/tools"
      title="Tools"
      lead="A tool lets the assistant use live data: orders, stock, bookings, account details. The model decides when to use it, and aivoy sends a signed request to your server."
      sections={[['create', 'Create a tool'], ['description', 'Descriptions'], ['schema', 'Input schema'], ['actions', 'Tools that change things'], ['improve', 'When it picks wrong']]}
    >
      <h2 id="create">Create a tool</h2>
      <p>
        You need an address on your server that answers the request. <Link href="/docs/webhooks">Tool webhooks</Link> shows how to build one. Then add the tool on the <Link href="/dashboard/tools">Tools</Link> page, starting from a template or from scratch:
      </p>
      <Table
        head={['Field', 'What to enter']}
        rows={[
          ['Name', <>A verb and a noun, such as <C>searchProducts</C> or <C>getOrder</C>. Letters, digits and underscores, up to 48.</>],
          ['Description', 'What it returns and when to use it, up to 400 characters. The model chooses by this text.'],
          ['Webhook URL', 'Where aivoy sends the request. It must be reachable from the internet.'],
          ['Input schema', 'The arguments the model fills in, as JSON Schema.'],
          ['Render as', <>Optional. Shows the result as <Link href="/docs/cards">cards</Link> as well as text.</>],
        ]}
      />
      <p>Publish to Development, try it in the Playground, and then promote it to Production.</p>

      <h2 id="description">Write the description for the model</h2>
      <p>Say what comes back, when to use it, and when to use another tool instead.</p>
      <Code>{`Too vague:  Searches stuff

Good:       Searches the catalog by words, category or price. Returns up to
            12 products. Use it when the visitor wants to find or compare
            products. For one product they already named, use getProduct.`}</Code>

      <h2 id="schema">Input schema</h2>
      <Code>{`{
  "type": "object",
  "properties": {
    "query":    { "type": "string", "description": "Words to search for" },
    "category": { "type": "string", "enum": ["clothing", "electronics", "home"] },
    "maxPrice": { "type": "number", "minimum": 0 },
    "deliverBy":{ "type": "string", "description": "Date as YYYY-MM-DD" }
  },
  "required": ["query"]
}`}</Code>
      <p>
        The schema tells the model what to send. It is not a guarantee: models make mistakes, so check the arguments on your server and reply with a clear error if they are wrong. The model reads the error and can try again.
      </p>
      <ul>
        <li>Describe every property. The model reads the descriptions.</li>
        <li>List the values with <C>enum</C> when there is a fixed set. Otherwise the model invents some.</li>
        <li>Require only what you cannot do without. The assistant asks the visitor for anything required.</li>
        <li>
          <b>Never take a user or customer id as an argument to decide what someone may see.</b> A visitor can talk the model into any value. Use <Link href="/docs/visitors">signed-in visitors</Link> instead.
        </li>
      </ul>

      <h2 id="actions">Tools that change things</h2>
      <p>For a tool that cancels, refunds or books:</p>
      <ul>
        <li>Write “Ask the visitor to confirm before you call this” in the description. This makes a mistake less likely, but it is no guarantee.</li>
        <li>Check on your server that this visitor may do it.</li>
        <li>Make repeating the request harmless. aivoy sends the same call only once per answer, but a visitor can ask twice.</li>
      </ul>

      <h2 id="improve">When it picks the wrong tool</h2>
      <p>First change the description. That fixes most cases. If two tools are easy to confuse, say in each when to use the other, or merge them.</p>
      <Note>Keep the number of tools small. Each one is sent to the model with every message, which costs tokens and makes the choice harder.</Note>
    </Page>
  );
}
