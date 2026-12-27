'use client';

import { useState, useTransition } from 'react';
import { Button, Field, Input, keepInput, Select } from '@/components/ui';
import { unwrap } from '@/lib/action-result';
import { PROVIDERS, type ProviderId } from '@/lib/providers';
import { createProvider } from './actions';

export function AddProviderForm() {
  const [provider, setProvider] = useState<ProviderId>('openai');
  const [model, setModel] = useState<string>(PROVIDERS.openai.model);
  const [baseUrl, setBaseUrl] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  return (
    <form
      style={{ padding: 16 }}
      onSubmit={keepInput((fd, form) =>
        startTransition(async () => {
          setError(null);
          try {
            unwrap(await createProvider(fd));
            form.reset();
            setProvider('openai');
            setModel(PROVIDERS.openai.model);
            setBaseUrl('');
          } catch (e) {
            setError(e instanceof Error ? e.message : 'Failed to save');
          }
        }))}
    >
      <div
        className="form-2col"
      >
        <Field label="Provider">
          <Select
            name="provider"
            value={provider}
            onChange={(e) => {
              const p = e.target.value as ProviderId;
              setProvider(p);
              setModel(PROVIDERS[p].model);
            }}
          >
            {Object.entries(PROVIDERS).map(([id, p]) => (
              <option key={id} value={id}>
                {p.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Label" hint="A name to recognize it by.">
          <Input name="label" required placeholder="Production" />
        </Field>
      </div>
      <Field label="API key" hint="We check it with the provider when you save.">
        <Input name="apiKey" required type="password" placeholder="sk-…" autoComplete="off" />
      </Field>
      <div className="form-2col">
        <Field
          label="Base URL"
          hint={`Optional. Defaults to ${PROVIDERS[provider].baseHint}.`}
        >
          <Input name="baseUrl" placeholder="(default)" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
        </Field>
        {baseUrl.trim() ? (
          <Field label="Model" hint="Write it as your server does.">
            <Input name="model" required maxLength={80} value={model} onChange={(e) => setModel(e.target.value)} />
          </Field>
        ) : (
          <div className="text-sm">
            <input type="hidden" name="model" value={PROVIDERS[provider].model} />
            <span style={{ display: 'block', fontSize: 13, marginBottom: 4, fontWeight: 500 }}>Model</span>
            <span className="muted">
              Starts with {PROVIDERS[provider].model}. You can choose another from {PROVIDERS[provider].name}&apos;s list once it is connected.
            </span>
          </div>
        )}
      </div>

      {error && (
        <p style={{ color: 'var(--danger)', fontSize: 12, marginBottom: 12 }}>{error}</p>
      )}

      <Button type="submit" disabled={pending}>
        {pending ? 'Checking the key…' : 'Connect'}
      </Button>
    </form>
  );
}
