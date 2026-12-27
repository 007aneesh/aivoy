import type { Metadata } from 'next';
import Link from 'next/link';
import { embedSnippet } from '@/lib/snippet';
import { C, Code, HOST, Note, Page } from '../parts';

export const metadata: Metadata = { title: 'Signed-in visitors' };

export default function Visitors() {
  return (
    <Page
      path="/docs/visitors"
      title="Signed-in visitors"
      lead="Tell aivoy who is signed in on your site. Their chats follow them to other devices, and your tools know whose data to look up."
      sections={[['sign', 'Sign a token'], ['pass', 'Give it to the chat'], ['receive', 'Use it in tools'], ['keys', 'Change keys']]}
    >
      <h2 id="sign">Sign a token on your server</h2>
      <p>
        Create an identity key on the <Link href="/dashboard/tokens">Keys</Link> page, for the same environment as your publishable key. Keep its secret on your server. Then add an endpoint that returns a token for the signed-in user:
      </p>
      <Code>{`// app/api/aivoy-token/route.ts
import { SignJWT } from 'jose';

export async function GET() {
  const me = await currentUser(); // however your site does it
  if (!me) return new Response(null, { status: 204 });

  const token = await new SignJWT({ email: me.email, name: me.name, attributes: { plan: me.plan } })
    .setProtectedHeader({ alg: 'HS256', kid: process.env.AIVOY_IDENTITY_KEY_ID! })
    .setSubject(me.id)
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode(process.env.AIVOY_IDENTITY_SECRET!));

  return new Response(token);
}`}</Code>
      <ul>
        <li>Any JWT library works. The token must use HS256, name the key in <C>kid</C> and expire within 24 hours.</li>
        <li>
          <C>sub</C> is your id for the user. Use one that never changes, not an email address.
        </li>
        <li>
          <C>email</C>, <C>name</C> and <C>attributes</C> are optional. They go to your tools and never to the AI model. Attributes can hold 4 KB.
        </li>
      </ul>

      <h2 id="pass">Give it to the chat</h2>
      <Code>{`<script>
  window.aivoyGetUserToken = () =>
    fetch('/api/aivoy-token').then((r) => (r.status === 200 ? r.text() : null));
</script>
${embedSnippet(HOST, 'pk_...')}`}</Code>
      <p>If people sign in or out without a page load, tell the chat:</p>
      <Code>{`window.Aivoy.identify(); // after signing in: keeps the current chat
window.Aivoy.logout();   // after signing out: starts a new, anonymous one`}</Code>
      <p>
        In React, pass <C>getUserToken</C> to <C>V2Client</C>, and call <C>client.identify()</C>.
      </p>

      <h2 id="receive">Use it in tools</h2>
      <p>
        Your webhook then gets a <C>user</C> with the id, email, name and attributes from your token. Look up data by <C>user.id</C>. See the <Link href="/docs/webhooks#examples">example</Link>.
      </p>
      <Note warning>Do not let the model pass a user id as an argument. Only the signed user can be trusted.</Note>

      <h2 id="keys">Change keys</h2>
      <p>Two identity keys can be active in each environment. To replace one, create the second, switch your server to it, and revoke the first.</p>
    </Page>
  );
}
