import type { Metadata } from 'next';
import Link from 'next/link';
import { C, Code, Note, Page } from '../parts';

export const metadata: Metadata = { title: 'Cards' };

export default function Cards() {
  return (
    <Page
      path="/docs/cards"
      title="Cards"
      lead="Show a tool’s result as product cards, listings, a link or your own design, instead of only text."
      sections={[['built-in', 'Built-in cards'], ['own', 'Your own cards'], ['react', 'In React']]}
    >
      <h2 id="built-in">Built-in cards</h2>
      <p>
        Choose one under <b>Render as</b> when you edit a tool. Your <Link href="/docs/webhooks#reply">webhook’s reply</Link> must have the matching shape. If it does not, the chat shows the raw data, which is easy to spot when you test.
      </p>
      <h3>Product cards</h3>
      <p>
        <C>productCards</C>, a list of:
      </p>
      <Code>{`{
  id:        string | number,
  title:     string,
  imageUrl?: string,
  price?:    { amount: number, currency: string },   // "USD" if you leave it out
  href?:     string
}`}</Code>
      <h3>Listing cards</h3>
      <p>
        <C>listingCards</C>, for stays, properties and events. A list of:
      </p>
      <Code>{`{
  id:        string | number,
  title:     string,
  subtitle?: string,
  imageUrl?: string,
  price?:    { amount: number, currency: string, per?: string },   // per: "night"
  rating?:   number,
  badges?:   string[],
  href?:     string
}`}</Code>
      <h3>Link card</h3>
      <p>
        <C>link</C>, one object:
      </p>
      <Code>{`{ title: string, description?: string, href: string, imageUrl?: string }`}</Code>

      <h2 id="own">Your own cards</h2>
      <p>
        Choose the custom option under <b>Render as</b> and give the card a name, such as <C>flightCard</C>. Then define a function with that name before the script tag. It gets your webhook’s reply and returns an element or a piece of HTML.
      </p>
      <Code>{`<script>
  window.aivoyCards = {
    flightCard: (flight) => {
      const card = document.createElement('a');
      card.className = 'my-flight';
      card.href = flight.url;
      card.textContent = flight.from + ' to ' + flight.to + ', ' + flight.departs;
      return card;
    },
  };
</script>`}</Code>
      <Note warning>
        If you return HTML as text, escape every value you put in it. Setting <C>textContent</C>, as above, is safe without that.
      </Note>
      <p>
        Use the name of a built-in card, such as <C>productCards</C>, to replace its design.
      </p>

      <h2 id="react">In React</h2>
      <Code>{`<Concierge
  cards={{ flightCard: ({ data }) => <FlightCard flight={data as Flight} /> }}
  ...
/>`}</Code>
    </Page>
  );
}
