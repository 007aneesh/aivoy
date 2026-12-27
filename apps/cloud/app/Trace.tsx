'use client';

import { useState, type ReactNode } from 'react';

interface Scene {
  ask: string;
  answer: ReactNode;
  /** Where the answer came from: a page of the site, or a request to the shop's server. */
  source: [title: string, detail: string];
  proof: ReactNode;
}

const SCENES: Scene[] = [
  {
    ask: 'Can I return shoes I wore once?',
    answer: (
      <>
        Yes, within 30 days, if the soles are clean.<span className="trace-cite">1</span> Returns are free.
      </>
    ),
    source: ['A page on the shop’s site', 'juniper.example/returns'],
    proof: (
      <div className="trace-page">
        <strong>Returns</strong>
        <p>Not the right fit? Send them back at no cost.</p>
        <p>
          <mark>We accept worn shoes for 30 days after delivery, as long as the soles are clean.</mark>
        </p>
        <p>We refund the card you paid with.</p>
      </div>
    ),
  },
  {
    ask: 'Where is order 1042?',
    answer: 'It left our warehouse this morning and should arrive on Thursday.',
    source: ['A signed request to the shop’s server', 'getOrder'],
    proof: (
      <Request call={'{ "tool": "getOrder", "args": { "orderId": "1042" } }'}>
        <span>{'{ "status": '}<mark>{'"shipped"'}</mark>{','}</span>
        <span>{'  "expected": '}<mark>{'"Thursday"'}</mark>{' }'}</span>
      </Request>
    ),
  },
  {
    ask: 'Any trail shoes under $120?',
    answer: (
      <>
        Two pairs are in stock:
        <span className="trace-products">
          <span>Fell Runner <b>$98</b></span>
          <span>Ridge Low <b>$115</b></span>
        </span>
      </>
    ),
    source: ['A signed request to the shop’s server', 'searchShoes'],
    proof: (
      <Request call={'{ "tool": "searchShoes", "args": { "maxPrice": 120 } }'}>
        <span>{'[{ "title": '}<mark>{'"Fell Runner"'}</mark>{', "price": … },'}</span>
        <span>{' { "title": '}<mark>{'"Ridge Low"'}</mark>{', "price": … }]'}</span>
      </Request>
    ),
  },
];

function Request({ call, children }: { call: string; children: ReactNode }) {
  return (
    <div className="trace-code" tabIndex={0} role="group" aria-label="Request and reply">
      <span>POST /aivoy/tools</span>
      <span>X-Aivoy-Signature: t=…,v1=…</span>
      <span> </span>
      <b><span>{call}</span></b>
      <span> </span>
      <span>200 OK</span>
      {children}
    </div>
  );
}

/** Pick a visitor's question, and see the answer next to what stands behind it. */
export function Trace() {
  const [active, setActive] = useState(0);
  const scene = SCENES[active]!;
  return (
    <div className="trace">
      <div className="trace-asks" role="group" aria-label="Example questions">
        <span>Ask it:</span>
        {SCENES.map((s, i) => (
          <button key={s.ask} type="button" className="trace-ask" aria-pressed={i === active} onClick={() => setActive(i)}>
            {s.ask}
          </button>
        ))}
      </div>
      <div className="trace-scene" key={active} aria-live="polite">
        <div className="trace-chat">
          <div className="trace-chat-head"><i aria-hidden />Juniper Shoes</div>
          <div className="trace-chat-body">
            <span className="trace-visitor">{scene.ask}</span>
            <span className="trace-answer">{scene.answer}</span>
          </div>
        </div>
        <div className="trace-wire" aria-hidden />
        <div className="trace-source">
          <div className="trace-source-head">
            <b>{scene.source[0]}</b>
            <span>{scene.source[1]}</span>
          </div>
          {scene.proof}
        </div>
      </div>
    </div>
  );
}
