# aivoy

The chat widget of [aivoy](https://github.com/007aneesh/aivoy), an open-source AI assistant for websites. It streams answers, shows their sources, runs tools and renders cards. Use it with an aivoy server, or with any server that streams NDJSON.

```bash
npm install aivoy
```

No React on your site? Use the [script tag](https://aivoy.vercel.app/docs/install) instead. It needs no build step.

## Quick start

```tsx
import { Concierge, V2Client } from 'aivoy';
import 'aivoy/styles.css';

const client = new V2Client({ host: 'https://your-aivoy-host/embed', publishableKey: 'pk_...' });

export function Chat() {
  return (
    <Concierge
      cloud={{ client, storageKey: 'my-site-chat' }}
      assistant={{
        name: 'Juniper',
        greeting: 'Hi! How can I help?',
        suggestedPrompts: ['Can I return worn shoes?', 'Where is my order?'],
      }}
      theme={{ accent: '#1f3dff', position: 'bottom-right' }}
    />
  );
}
```

`V2Client` needs version 0.2.0 or newer. It talks to the aivoy server's v2 protocol: the server keeps the conversation, answers show their sources, and a dropped connection resumes where it stopped.

Some hosts stop an idle server and need up to a minute to start it. The widget wakes it when the page loads, holds a message until it is up, and tells the visitor. This needs version 0.2.1 or newer and a `host` that ends in `/embed`.

For signed-in visitors, pass `getUserToken`, a function that returns a [token your server signed](https://aivoy.vercel.app/docs/visitors). Call `client.identify()` after someone signs in and `client.logout()` when they sign out.

## Your own server, or protocol v1

Pass an `adapter` instead of `cloud`. The widget then keeps the conversation in the browser and sends all of it with each message. There are no sources.

```tsx
import { proxyAdapter } from 'aivoy/adapters';

<Concierge
  adapter={proxyAdapter({
    url: 'https://your-aivoy-host/embed/v1/chat',
    headers: () => ({ Authorization: 'Bearer pk_...' }),
  })}
  assistant={{ name: 'Juniper' }}
/>;
```

### Adapters

| Adapter | Use it for | Browser-safe |
|---|---|---|
| `proxyAdapter({ url })` | Production. Your server proxies to the LLM. | Yes |
| `openaiAdapter({ apiKey })` | Local dev / demos | No (leaks key) |
| `anthropicAdapter({ apiKey })` | Local dev / demos | No (leaks key) |
| `geminiAdapter({ apiKey })` | Local dev / demos | No (leaks key) |
| `mockAdapter()` | Tests, offline | Yes |

`proxyAdapter` POSTs `{ messages }` to your server and expects `application/x-ndjson` back, one chunk per line:

```
{"type":"text","delta":"Hello"}
{"type":"tool_status","id":"t_1","name":"searchListings","status":"running"}
{"type":"card","cardType":"listingCards","data":[…]}
{"type":"text","delta":" Here are five options."}
{"type":"done"}
```

## Tools

Tools are how the assistant pulls live data. The widget itself doesn't define them. Your server does. With the [aivoy cloud](https://github.com/007aneesh/aivoy) you register tools in a dashboard; with your own server, you implement the chat endpoint to dispatch them.

Each tool call surfaces in the widget as a status chip while running, and the result either renders as a card (when the server sets `renderAs`) or feeds back to the LLM as raw JSON for narration.

## Custom cards

Match your brand by shipping your own card components. Each receives the raw tool result via `data`:

```tsx
<Concierge
  cards={{
    flightCard: ({ data }) => <FlightCard {...(data as Flight)} />,
    eventCard: ({ data }) => <EventCard {...(data as Event)} />,
  }}
  ...
/>
```

The key (`flightCard`) must match the `renderAs` the server returns.

For the script-tag embed, set `window.aivoyCards` before the loader script:

```html
<script>
  window.aivoyCards = {
    flightCard: (data) => `<div class="my-flight">…</div>`,
  };
</script>
```

Return an `HTMLElement` or a string of HTML. Escape every value you put in a string.

## Persistence

Only with an `adapter`. With `cloud`, the server keeps the conversation.

| `persistence` | The conversation stays |
|---|---|
| `{ strategy: 'local', key }` | In this browser. The default. |
| `{ strategy: 'session', key }` | Until the tab closes. |
| `{ strategy: 'remote', load, save }` | Where your functions put it. |
| `{ strategy: 'none' }` | Until the page reloads. |

## Theming

The `theme` prop covers common knobs:

| Key | Values |
|---|---|
| `accent` | A dark enough hex color, such as `#1f3dff`. Text on it is white. |
| `mode` | `light` / `dark` / `auto` |
| `position` | `bottom-right` / `bottom-left` |
| `radius` | `sm` / `md` / `lg` / `xl` |

For finer control, set CSS variables. All of them are at the top of `aivoy/styles.css`:

```css
.aivoy-root {
  --aivoy-radius: 20px;
  --aivoy-bubble-assistant-bg: #f3f0ea;
}
```

Set the accent with the `theme` prop, which wins over the variable.

## Your own chat window

Use the state without the interface:

```tsx
import { ConciergeProvider, useConcierge } from 'aivoy';

<ConciergeProvider cloud={{ client, storageKey: 'my-site-chat' }} assistant={{ name: 'Juniper' }}>
  <YourCustomUI />
</ConciergeProvider>;

function YourCustomUI() {
  const { messages, send, isStreaming, open, setOpen } = useConcierge();
  // render anything
}
```

## Exports

| Export | From | What it is |
|---|---|---|
| `Concierge` | `aivoy` | Launcher and chat window |
| `ConciergeProvider`, `useConcierge` | `aivoy` | The state without the interface |
| `V2Client`, `V2Error` | `aivoy` | Client for the v2 protocol |
| `Readiness` | `aivoy` | Wakes a sleeping server for an `adapter`: pass its `fetch` to `proxyAdapter` and the object as the `readiness` prop |
| `defineTool` | `aivoy` | A typed tool that runs in the browser |
| `CardRenderer`, `ListingCards`, `ProductCards`, `LinkCard` | `aivoy` | The built-in cards |
| `proxyAdapter`, `openaiAdapter`, `anthropicAdapter`, `geminiAdapter`, `mockAdapter` | `aivoy/adapters` | Chat back ends for `adapter` |
| `'aivoy/styles.css'` | | Default styles |

Types ship with the package.

## Browser support

Current versions of Chrome, Edge, Firefox and Safari.

## License

[Apache-2.0](https://github.com/007aneesh/aivoy/blob/main/LICENSE)
