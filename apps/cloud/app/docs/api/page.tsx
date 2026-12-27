import type { Metadata } from 'next';
import Link from 'next/link';
import { C, Code, HOST, Note, Page, Table } from '../parts';

export const metadata: Metadata = { title: 'Chat API' };

export default function Api() {
  return (
    <Page
      path="/docs/api"
      title="Chat API"
      lead="The API behind the chat window. Use it to build your own, for example in a mobile app."
      sections={[['session', 'Sessions'], ['conversations', 'Conversations'], ['send', 'Send a message'], ['events', 'Events'], ['browser', 'Browser tools'], ['errors', 'Errors'], ['v1', 'Version 1']]}
    >
      <p>
        The base address is <C>{HOST}/embed/v2</C>. If you host aivoy yourself, you can also call the chat service directly, at <C>/v2</C>. In a React app, use <Link href="/docs/install#react">V2Client</Link>, which does all of this for you.
      </p>

      <h2 id="session">1. Start a session</h2>
      <Code>{`curl -X POST ${HOST}/embed/v2/session \\
  -H "Authorization: Bearer pk_..." \\
  -H "Origin: https://shop.example" \\
  -H "Content-Type: application/json" -d '{}'`}</Code>
      <Code>{`{
  "token": "eyJ...",
  "sessionId": "ses_...",
  "expiresAt": "2027-01-01T10:15:00.000Z",
  "config": {
    "assistant": { "name": "Juniper", "greeting": "Hi!", "avatarUrl": null, "suggestedPrompts": [], "theme": {}, "enabledClientTools": [] },
    "release": { "environment": "production", "version": 7 }
  },
  "user": null
}`}</Code>
      <ul>
        <li>
          For a signed-in visitor, send <C>{'{ "user": "<token>" }'}</C> with a <Link href="/docs/visitors">token your server signed</Link>.
        </li>
        <li>
          Use the session token for all other requests: <C>Authorization: Bearer eyJ...</C>. It lasts 15 minutes and works only from the site that started it.
        </li>
        <li>
          Before it expires, or after, get a new one with <C>POST /session/refresh</C>. Send a <C>user</C> to sign in a visitor in the middle of a chat. A session ends for good after 24 hours by default.
        </li>
      </ul>

      <h2 id="conversations">2. Conversations</h2>
      <Table
        head={['Request', 'Returns']}
        rows={[
          [<C key="r">POST /conversations</C>, 'A new, empty conversation with its id.'],
          [<C key="r">GET /conversations</C>, 'The conversations of this visitor, or of this session if the visitor is anonymous. Newest first.'],
          [<C key="r">GET /conversations/:id</C>, <>Its messages, and <C>activeRunId</C> if an answer is still being written.</>],
        ]}
      />

      <h2 id="send">3. Send a message</h2>
      <Code>{`POST /conversations/:id/messages
{ "text": "Can I return worn shoes?" }`}</Code>
      <p>
        The text can have 8,000 characters. The answer is a stream of server-sent events. Each has an <C>id</C>:
      </p>
      <Code>{`id: 2
event: message.delta
data: {"type":"message.delta","text":"Yes, within 30 days."}

id: 3
event: citation
data: {"type":"citation","number":1,"title":"Returns","headingPath":["Returns"],"url":"https://shop.example/returns"}`}</Code>
      <p>
        If the connection drops, the answer continues on the server. Pick it up with <C>GET /runs/:id/events</C> and the header <C>Last-Event-ID</C>. The run’s id is in the first event and in the <C>X-Aivoy-Run-Id</C> header. To stop an answer, send <C>POST /runs/:id/cancel</C>.
      </p>

      <h2 id="events">Events</h2>
      <Table
        head={['Type', 'Fields', 'Meaning']}
        rows={[
          [<C key="t">run.started</C>, 'runId, conversationId', 'The answer begins.'],
          [<C key="t">message.delta</C>, 'text', 'The next piece of text.'],
          [<C key="t">citation</C>, 'number, title, headingPath, url', 'A source for the text so far. The url is null for files and texts.'],
          [<C key="t">tool.started</C>, 'callId, name, display', 'A tool is being called.'],
          [<C key="t">tool.completed</C>, 'callId, name, status, display', <>It finished, with status <C>ok</C> or <C>error</C>.</>],
          [<C key="t">ui.part</C>, 'component, props', <>A <Link href="/docs/cards">card</Link> to show.</>],
          [<C key="t">client_tool.requested</C>, 'callId, name, args', 'The model wants a browser tool. See below.'],
          [<C key="t">error</C>, 'code, message, retryable', 'Something failed. The message can be shown to visitors.'],
          [<C key="t">run.completed</C>, 'reason, usage', 'The stream ends here.'],
        ]}
      />
      <Note>Ignore events you do not know. New ones may be added.</Note>

      <h2 id="browser">Browser tools</h2>
      <p>
        Offer them with the message, as <C>clientTools</C>: a list of <C>name</C>, <C>description</C> and <C>parameters</C>. When the model uses one, the run ends with the reason <C>awaiting_client_tool</C>. Send the results of all requested calls, and the rest of the answer comes back as a stream:
      </p>
      <Code>{`POST /runs/:id/client-tool-results
{ "results": [{ "callId": "call_1", "output": { "items": 2 } }] }`}</Code>

      <h2 id="errors">Errors</h2>
      <Code>{`{ "error": { "code": "rate_limited", "message": "...", "retryable": true } }`}</Code>
      <Table
        head={['Code', 'What to do']}
        rows={[
          [<C key="c">invalid_session</C>, 'Refresh the session, or start a new one.'],
          [<C key="c">origin_not_allowed</C>, 'Add the site to the key.'],
          [<><C>identity_invalid</C>, <C>identity_mismatch</C></>, 'Sign a new token. For a different user, start a new session.'],
          [<C key="c">rate_limited</C>, <>Wait for the seconds in <C>Retry-After</C>.</>],
          [<C key="c">budget_exceeded</C>, 'A message or token limit is used up.'],
          [<><C>nothing_published</C>, <C>assistant_misconfigured</C></>, 'Publish an assistant that has an AI model.'],
          [<><C>model_unavailable</C>, <C>shutdown</C>, <C>internal</C></>, 'Try again.'],
          [<><C>model_auth_failed</C>, <C>context_overflow</C>, <C>content_filtered</C></>, 'The AI provider refused the key, the length or the content.'],
        ]}
      />

      <h2 id="v1">Version 1</h2>
      <p>Script tags without <C>data-protocol=&quot;v2&quot;</C> use it. It keeps working, but has no sources, sessions or signed-in visitors. The browser holds the conversation and sends all of it each time.</p>
      <Code>{`GET  ${HOST}/embed/v1/config     # name, greeting and look
POST ${HOST}/embed/v1/chat
Authorization: Bearer pk_...

{ "messages": [{ "role": "user", "content": "Hello" }] }`}</Code>
      <p>The answer has one JSON object per line:</p>
      <Code>{`{"type":"text","delta":"Hi!"}
{"type":"tool_status","id":"call_1","name":"searchProducts","status":"running","renderAs":"productCards"}
{"type":"card","cardType":"productCards","data":[...]}
{"type":"error","error":"..."}
{"type":"done"}`}</Code>
    </Page>
  );
}
