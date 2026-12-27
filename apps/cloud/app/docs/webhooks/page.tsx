import type { Metadata } from 'next';
import Link from 'next/link';
import { C, Code, Note, Page } from '../parts';

export const metadata: Metadata = { title: 'Tool webhooks' };

export default function Webhooks() {
  return (
    <Page
      path="/docs/webhooks"
      title="Tool webhooks"
      lead="What aivoy sends to your server when the assistant uses a tool, how to check that it is genuine, and what to send back."
      sections={[['request', 'Request'], ['verify', 'Check the signature'], ['reply', 'Reply'], ['examples', 'Examples'], ['test', 'Test it']]}
    >
      <h2 id="request">Request</h2>
      <Code>{`POST https://api.shop.example/aivoy/tools
Content-Type: application/json
X-Aivoy-Signature: t=1767225600,v1=5257a869e7...
User-Agent: aivoy-webhook/1.0

{
  "tool": "getOrder",
  "args": { "orderId": "1042" },
  "tenantId": "612eaf6b-...",
  "tokenId": "653e841e-...",
  "user": { "id": "u_81", "email": "sam@example.com", "name": "Sam", "attributes": { "plan": "pro" } }
}`}</Code>
      <ul>
        <li>
          <C>tenantId</C> is your organization, and <C>tokenId</C> the publishable key the chat uses. Neither tells you who the visitor is.
        </li>
        <li>
          <C>user</C> is there only when <Link href="/docs/visitors">your server signed the visitor in</Link>. You can trust it, because it comes from a token you signed. Without it, treat the visitor as anonymous.
        </li>
      </ul>

      <h2 id="verify">Check the signature</h2>
      <p>
        Copy the webhook signing secret from the <Link href="/dashboard/tools">Tools</Link> page to your server as <C>AIVOY_WEBHOOK_SECRET</C>. The signature is an HMAC-SHA256 of the time, a dot and the body. Refuse the request if the signature differs or the time is more than five minutes off.
      </p>
      <Code>{`// verify-aivoy.ts
import { createHmac, timingSafeEqual } from 'node:crypto';

export function fromAivoy(header: string | null | undefined, rawBody: string): boolean {
  const [, time, signature] = /^t=(\\d+),v1=([0-9a-f]{64})$/.exec(header ?? '') ?? [];
  if (!time || !signature) return false;
  if (Math.abs(Date.now() / 1000 - Number(time)) > 300) return false;
  const expected = createHmac('sha256', process.env.AIVOY_WEBHOOK_SECRET!)
    .update(\`\${time}.\${rawBody}\`)
    .digest();
  return timingSafeEqual(Buffer.from(signature, 'hex'), expected);
}`}</Code>
      <Note warning>
        Use the body exactly as it arrived. If your framework parses the JSON and writes it out again, the bytes differ and the check fails.
      </Note>
      <p>Rotating the secret takes effect at once. Update your server right after, because requests fail its check until then.</p>

      <h2 id="reply">Reply</h2>
      <p>Send any JSON with status 200. The model reads it and answers. A few rules:</p>
      <ul>
        <li>
          <b>Reply within 15 seconds</b>, with at most 1 MB.
        </li>
        <li>
          <b>Send only what the answer needs.</b> Six to twelve items are plenty. Everything you send goes to your AI provider, and the assistant may repeat it to the visitor.
        </li>
        <li>
          <b>Check the arguments</b> as you would check a form. The model writes them, and a visitor can influence what it writes.
        </li>
        <li>
          <b>For an error, use a 4xx or 5xx status</b> and a short reason, such as <C>{'{ "error": "No order with this number" }'}</C>. The model uses it to explain.
        </li>
        <li>
          <b>With Render as</b>, reply in the <Link href="/docs/cards">shape of that card</Link>.
        </li>
      </ul>
      <p>aivoy does not call private or local network addresses, unless whoever runs it allows that.</p>

      <h2 id="examples">Examples</h2>
      <h3>Next.js</h3>
      <Code>{`// app/aivoy/tools/route.ts
import { fromAivoy } from '@/lib/verify-aivoy';
import { db } from '@/lib/db';

export async function POST(req: Request) {
  const raw = await req.text();
  if (!fromAivoy(req.headers.get('x-aivoy-signature'), raw)) {
    return Response.json({ error: 'Bad signature' }, { status: 401 });
  }
  const { tool, args, user } = JSON.parse(raw);

  if (tool === 'getOrder') {
    if (!user) return Response.json({ error: 'Ask the visitor to sign in first' }, { status: 403 });
    if (typeof args.orderId !== 'string') return Response.json({ error: 'orderId must be text' }, { status: 400 });
    const order = await db.order.findFirst({ where: { number: args.orderId, customerId: user.id } });
    if (!order) return Response.json({ error: 'No order with this number' }, { status: 404 });
    return Response.json({ status: order.status, expected: order.expectedDelivery });
  }
  return Response.json({ error: 'Unknown tool' }, { status: 400 });
}`}</Code>

      <h3>Express</h3>
      <Code>{`import express from 'express';
import { fromAivoy } from './verify-aivoy';

const app = express();

app.post('/aivoy/tools', express.text({ type: 'application/json' }), async (req, res) => {
  if (!fromAivoy(req.get('x-aivoy-signature'), req.body)) {
    return res.status(401).json({ error: 'Bad signature' });
  }
  const { tool, args } = JSON.parse(req.body);
  if (tool !== 'searchProducts') return res.status(400).json({ error: 'Unknown tool' });
  if (typeof args.query !== 'string') return res.status(400).json({ error: 'query must be text' });

  const products = await searchProducts(args.query, { maxPrice: args.maxPrice, limit: 12 });
  // The shape of productCards:
  res.json(products.map((p) => ({
    id: p.id,
    title: p.name,
    imageUrl: p.image,
    price: { amount: p.price, currency: 'USD' },
    href: \`https://shop.example/p/\${p.slug}\`,
  })));
});

app.listen(3000);`}</Code>

      <h3>Python (FastAPI)</h3>
      <Code>{`import hashlib, hmac, json, os, re, time
from fastapi import FastAPI, HTTPException, Request

app = FastAPI()
SECRET = os.environ["AIVOY_WEBHOOK_SECRET"].encode()

def from_aivoy(header: str, raw: bytes) -> bool:
    match = re.fullmatch(r"t=(\\d+),v1=([0-9a-f]{64})", header)
    if not match or abs(time.time() - int(match[1])) > 300:
        return False
    expected = hmac.new(SECRET, match[1].encode() + b"." + raw, hashlib.sha256).hexdigest()
    return hmac.compare_digest(match[2], expected)

@app.post("/aivoy/tools")
async def tools(req: Request):
    raw = await req.body()
    if not from_aivoy(req.headers.get("x-aivoy-signature", ""), raw):
        raise HTTPException(401, "Bad signature")
    call = json.loads(raw)
    if call["tool"] == "getOpeningHours":
        return {"today": "9:00 to 18:00"}
    raise HTTPException(400, "Unknown tool")`}</Code>

      <h2 id="test">Test it</h2>
      <p>Send yourself a signed request before you connect the assistant:</p>
      <Code>{`SECRET="your webhook signing secret"
URL="http://localhost:3000/aivoy/tools"
BODY='{"tool":"searchProducts","args":{"query":"shoe"},"tenantId":"t","tokenId":"k"}'
TIME=$(date +%s)
SIGNATURE=$(printf '%s.%s' "$TIME" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" | awk '{print $NF}')

curl -i "$URL" \\
  -H "Content-Type: application/json" \\
  -H "X-Aivoy-Signature: t=$TIME,v1=$SIGNATURE" \\
  -d "$BODY"`}</Code>
      <p>A 401 means that the secret differs or that your framework changed the body.</p>
    </Page>
  );
}
