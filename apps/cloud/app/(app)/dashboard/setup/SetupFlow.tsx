'use client';

import { useState, type ReactNode } from 'react';
import Link from 'next/link';
import { Button, Field, FormError, Input, keepInput, Textarea } from '@/components/ui';
import { useAction } from '@/components/useAction';
import { PROVIDERS, type ProviderId } from '@/lib/providers';
import { Playground } from '../playground/Playground';
import { createProvider } from '../providers/actions';
import { ModelPicker, type Account } from '../providers/ModelPicker';
import { describeAndPreview, goLiveAction, previewAction } from './actions';

export interface SetupProps {
  model: Account | null;
  assistant: { name: string; greeting: string | null; systemPrompt: string | null };
  /** The key for the test chat, once the draft runs in Development. */
  testToken: string | null;
  can: { connect: boolean; describe: boolean; launch: boolean };
}

/** Starting points, so nobody faces an empty box. */
const STARTERS: Record<string, { greeting: string; systemPrompt: string }> = {
  'Customer support': {
    greeting: 'Hi! What can I help you with?',
    systemPrompt:
      'You help customers of [your company], which [what you do].\n\nAnswer questions about orders, accounts and how things work. Keep answers short and friendly.\n\nIf you are not sure, say so and point people to [support email].',
  },
  'Online shop': {
    greeting: 'Hi! Looking for something, or need help with an order?',
    systemPrompt:
      'You help visitors of [your shop], which sells [what you sell].\n\nHelp people choose a product: ask what they need it for and their budget. Delivery takes [days]. Returns are free within [days].\n\nNever invent prices or stock. If you do not know, say so.',
  },
  'Bookings': {
    greeting: 'Hi! When would you like to visit us?',
    systemPrompt:
      'You help guests of [your business] in [place].\n\nAnswer questions about availability, opening hours and prices. We are open [hours].\n\nTo book, people [call, or use this link]. Never confirm a booking yourself.',
  },
};

function Step({ n, title, state, summary, onChange, children }: { n: number; title: string; state: 'done' | 'open' | 'later'; summary?: ReactNode; onChange?: () => void; children?: ReactNode }) {
  return (
    <li className={`setup-step is-${state}`} aria-current={state === 'open' ? 'step' : undefined}>
      <span className="setup-marker" aria-hidden>
        {state === 'done' ? '✓' : n}
      </span>
      <div className="setup-body">
        <div className="row-between">
          <h2>
            {title}
            {state === 'done' && <span className="sr-only"> (done)</span>}
          </h2>
          {state === 'done' && onChange && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={onChange}>
              Change
            </button>
          )}
        </div>
        {summary && <p className="muted text-sm">{summary}</p>}
        {state === 'open' && children}
      </div>
    </li>
  );
}

/** How many [parts] of a starting point are still to fill in. A [link](address) is not one. */
const blanksIn = (prompt: string | null) => prompt?.match(/\[[^\]\n]+\](?!\()/g)?.length ?? 0;

const ASK = 'Ask an owner or admin of this organization to do this step.';

export function SetupFlow({ model, assistant, testToken, can }: SetupProps) {
  const [changing, setChanging] = useState<1 | 2 | null>(null);
  /** In step 1: connect another account, instead of changing the model of this one. */
  const [another, setAnother] = useState(false);
  const described = testToken !== null;
  const close = () => {
    setChanging(null);
    setAnother(false);
  };
  // The test chat in step 3 answers with what is in Development, so put the new model there too.
  const { run: refreshTest, error } = useAction(previewAction);
  const modelChanged = () => {
    close();
    if (described) refreshTest(new FormData());
  };
  const open = changing ?? (!model ? 1 : !described ? 2 : 3);
  return (
    <>
    <FormError>{error}</FormError>
    <ol className="setup">
      <Step
        n={1}
        title="Connect an AI model"
        state={open === 1 ? 'open' : 'done'}
        summary={open === 1 ? 'Your assistant answers with your own account at one of these providers. You pay them directly; aivoy adds nothing.' : model && `Answers with ${model.model}.`}
        onChange={can.connect ? () => setChanging(1) : undefined}
      >
        {!can.connect ? (
          <p className="callout">{ASK}</p>
        ) : model && !another ? (
          <>
            <ModelPicker account={model} onDone={modelChanged} onCancel={close} />
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAnother(true)}>
              Connect another account instead
            </button>
          </>
        ) : (
          <ConnectModel onDone={modelChanged} onCancel={model ? close : undefined} />
        )}
      </Step>
      <Step
        n={2}
        title="Describe your assistant"
        state={open === 2 ? 'open' : open < 2 && !described ? 'later' : 'done'}
        summary={open === 2 ? 'What it is called, what it knows and how it should talk. You can change all of this later.' : described ? <Described {...assistant} /> : undefined}
        onChange={described && can.describe ? () => setChanging(2) : undefined}
      >
        {can.describe ? <Describe assistant={assistant} onDone={() => setChanging(null)} onCancel={described ? () => setChanging(null) : undefined} /> : <p className="callout">Your role cannot edit the assistant.</p>}
      </Step>
      <Step n={3} title="Try it" state={open === 3 ? 'open' : 'later'} summary={open === 3 ? 'Ask what your visitors would ask. Only your team can see this chat. Not right yet? Change step 2 and ask again.' : undefined}>
        {testToken && (
          <div className="card card-flush">
            <Playground publicToken={testToken} greeting={assistant.greeting} height={360} />
          </div>
        )}
      </Step>
      <Step n={4} title="Put it on your site" state={open === 3 ? 'open' : 'later'} summary={open === 3 ? 'Where will visitors chat? The assistant works only on the sites you allow, and you can add more later.' : undefined}>
        {can.launch ? <Launch /> : <p className="callout">{ASK}</p>}
      </Step>
    </ol>
    </>
  );
}

function Described({ name, systemPrompt }: SetupProps['assistant']) {
  if (!systemPrompt) return <>{name}, with no instructions yet.</>;
  const blanks = blanksIn(systemPrompt);
  if (!blanks) return <>{name}.</>;
  return (
    <>
      {name}. <strong style={{ color: 'var(--warning)' }}>The instructions still have {blanks === 1 ? 'a part' : `${blanks} parts`} in [brackets] to fill in.</strong>
    </>
  );
}

function ConnectModel({ onDone, onCancel }: { onDone: () => void; onCancel?: () => void }) {
  const [provider, setProvider] = useState<ProviderId>('openai');
  const { error, pending, run } = useAction(createProvider, onDone);
  const p = PROVIDERS[provider];
  return (
    <form onSubmit={keepInput(run)} className="setup-form">
      <fieldset className="choice-grid">
        <legend className="sr-only">Provider</legend>
        {(Object.keys(PROVIDERS) as ProviderId[]).map((id) => (
          <label key={id} className="choice">
            <input type="radio" name="provider" value={id} checked={provider === id} onChange={() => setProvider(id)} />
            <span>
              <strong>{PROVIDERS[id].name}</strong>
              <span className="muted text-xs">{PROVIDERS[id].note}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <input type="hidden" name="label" value={p.name} />
      <input type="hidden" name="model" value={p.model} />
      <Field label={`${p.name} API key`} hint="We encrypt it and never show it again.">
        <Input name="apiKey" type="password" required minLength={8} placeholder={p.keyHint} autoComplete="off" />
      </Field>
      <p className="text-sm muted">
        No key yet?{' '}
        <a href={p.keyUrl} target="_blank" rel="noopener noreferrer">
          Create one at {p.name} ↗
        </a>
      </p>
      <FormError>{error}</FormError>
      <Buttons pending={pending} label="Connect" busy="Checking the key…" onCancel={onCancel} />
    </form>
  );
}

function Describe({ assistant, onDone, onCancel }: { assistant: SetupProps['assistant']; onDone: () => void; onCancel?: () => void }) {
  const [greeting, setGreeting] = useState(assistant.greeting ?? '');
  const [prompt, setPrompt] = useState(assistant.systemPrompt ?? '');
  const { error, pending, run } = useAction(describeAndPreview, onDone);
  const blanks = blanksIn(prompt);
  return (
    <form onSubmit={keepInput(run)} className="setup-form">
      <Field label="Name" hint="Visitors see it at the top of the chat.">
        <Input name="name" required maxLength={60} defaultValue={assistant.name} />
      </Field>
      <Field label="First message">
        <Input name="greeting" maxLength={280} value={greeting} onChange={(e) => setGreeting(e.target.value)} placeholder="Hi! How can I help you today?" />
      </Field>
      <div>
        <div className="row text-sm" style={{ gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
          <span className="muted">Start from:</span>
          {Object.entries(STARTERS).map(([name, s]) => (
            <button
              key={name}
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                if (prompt.trim() && !Object.values(STARTERS).some((o) => o.systemPrompt === prompt) && !window.confirm('Replace the instructions you wrote?')) return;
                setPrompt(s.systemPrompt);
                setGreeting(s.greeting);
              }}
            >
              {name}
            </button>
          ))}
        </div>
        <Field label="Instructions" hint={blanks ? `Fill in the ${blanks === 1 ? 'part' : `${blanks} parts`} in [brackets].` : 'Write it as you would brief a new colleague.'}>
          <Textarea name="systemPrompt" rows={8} maxLength={4000} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="Who are you, what do you offer, and what should the assistant never do?" />
        </Field>
      </div>
      <FormError>{error}</FormError>
      <Buttons pending={pending} label="Save and try it" busy="Saving…" onCancel={onCancel} />
    </form>
  );
}

function Launch() {
  const { error, pending, run } = useAction(goLiveAction);
  return (
    <form onSubmit={keepInput(run)} className="setup-form">
      <Field label="Your site's address" hint="Testing on your computer first? Enter its address, such as localhost:3000.">
        <Input name="site" required placeholder="https://shop.example" autoComplete="url" inputMode="url" />
      </Field>
      <FormError>{error}</FormError>
      <Buttons pending={pending} label="Go live and get the code" busy="Going live…" />
      <p className="text-xs muted">
        Visitors see nothing until you add the code to your site. Prefer to set this up by hand? Use <Link href="/dashboard/releases">Releases</Link> and <Link href="/dashboard/tokens">Keys</Link>.
      </p>
    </form>
  );
}

function Buttons({ pending, label, busy, onCancel }: { pending: boolean; label: string; busy: string; onCancel?: () => void }) {
  return (
    <div className="row" style={{ gap: 8 }}>
      <Button type="submit" disabled={pending}>
        {pending ? busy : label}
      </Button>
      {onCancel && (
        <Button type="button" variant="ghost" onClick={onCancel} disabled={pending}>
          Cancel
        </Button>
      )}
    </div>
  );
}
