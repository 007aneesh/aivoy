'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { Button, Field, FormError, Input, keepInput, Select } from '@/components/ui';
import { useAction } from '@/components/useAction';
import { PROVIDERS, type ProviderId } from '@/lib/providers';
import { changeModel, loadModels } from './actions';

export interface Account {
  id: string;
  model: string;
  /** Null for an address a customer typed: we cannot list its models. */
  provider: ProviderId | null;
}

const OTHER = '';

/** Changes the model of a connected account, from the provider's own list. */
export function ModelPicker({ account, onDone, onCancel }: { account: Account; onDone: () => void; onCancel: () => void }) {
  const provider = account.provider && PROVIDERS[account.provider];
  const [models, setModels] = useState<string[] | null | 'loading'>(provider ? 'loading' : null);
  const [choice, setChoice] = useState(account.model);
  const { run, error, pending } = useAction(changeModel, onDone);

  useEffect(() => {
    if (!account.provider) return;
    let stopped = false;
    const fd = new FormData();
    fd.set('id', account.id);
    loadModels(fd)
      .then((r) => (r.ok ? r.data : null))
      .catch(() => null)
      .then((list) => !stopped && setModels(list));
    return () => {
      stopped = true;
    };
  }, [account.id, account.provider]);

  const listed = Array.isArray(models);
  // The current model stays a choice, also when the provider no longer lists it.
  const options = listed && !models.includes(account.model) ? [account.model, ...models] : listed ? models : [];
  const typed = models === null || (listed && choice === OTHER);
  const typeHint = !provider ? 'Write it as your server does.' : models === null ? `We could not load ${provider.name}'s models. Write the name as ${provider.name} does.` : `Write it as ${provider.name} does. We do not check it.`;

  return (
    <form onSubmit={keepInput(run)} className="setup-form" style={{ width: '100%', maxWidth: 420 }}>
      <input type="hidden" name="id" value={account.id} />
      {models === 'loading' && (
        <Field label="Model">
          <Select disabled aria-busy="true">
            <option>Loading {provider?.name} models…</option>
          </Select>
        </Field>
      )}
      {listed && (
        <Field label="Model">
          <Select name={typed ? undefined : 'model'} value={choice} onChange={(e) => setChoice(e.target.value)}>
            {options.map((m) => (
              <option key={m} value={m}>
                {m}
                {m === provider?.model ? ' (suggested)' : ''}
              </option>
            ))}
            <option value={OTHER}>Other…</option>
          </Select>
        </Field>
      )}
      {typed && (
        <Field label="Model name" hint={typeHint}>
          <Input name="model" required maxLength={80} defaultValue={models === null ? account.model : ''} autoComplete="off" spellCheck={false} />
        </Field>
      )}
      <FormError>{error}</FormError>
      <div className="row" style={{ gap: 8 }}>
        <Button type="submit" disabled={pending || models === 'loading'}>
          {pending ? 'Saving…' : 'Save'}
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel} disabled={pending}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

/** The buttons of a connected account. Changing its model takes their place, on a line of its own. */
export function AccountActions({ account, label, children }: { account: Account; label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  if (open) {
    return (
      <div style={{ flexBasis: '100%' }}>
        <ModelPicker account={account} onDone={() => setOpen(false)} onCancel={() => setOpen(false)} />
      </div>
    );
  }
  return (
    <div className="row" style={{ gap: 8 }}>
      <Button type="button" variant="secondary" onClick={() => setOpen(true)} aria-label={`Change model of ${label}`}>
        Change model
      </Button>
      {children}
    </div>
  );
}
