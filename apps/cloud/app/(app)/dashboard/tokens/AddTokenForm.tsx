'use client';

import { useState, useTransition } from 'react';
import { Button, Field, Input, Select, Textarea } from '@/components/ui';
import { unwrap } from '@/lib/action-result';
import { createToken } from './actions';

/** Optional per-key limits. Empty fields use the organization's limits or the instance defaults. */
export function LimitFields({ values }: { values?: Partial<Record<'sessionsPerMinute' | 'messagesPerMinute' | 'messagesPerSession' | 'monthlyCap', number | null>> }) {
  const v = (n: number | null | undefined) => (n == null ? '' : String(n));
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
      <Field label="Sessions per minute" hint="New chats this key may start each minute.">
        <Input name="sessionsPerMinute" type="number" min="1" placeholder="(default)" defaultValue={v(values?.sessionsPerMinute)} />
      </Field>
      <Field label="Messages per minute" hint="Messages across every chat on this key.">
        <Input name="messagesPerMinute" type="number" min="1" placeholder="(default)" defaultValue={v(values?.messagesPerMinute)} />
      </Field>
      <Field label="Messages per session" hint="After this many, a visitor starts a new chat.">
        <Input name="messagesPerSession" type="number" min="1" placeholder="(default)" defaultValue={v(values?.messagesPerSession)} />
      </Field>
      <Field label="Monthly message cap" hint="Empty for no cap. Over the cap, chat returns 429.">
        <Input name="monthlyCap" type="number" min="1" placeholder="(no cap)" defaultValue={v(values?.monthlyCap)} />
      </Field>
    </div>
  );
}

export function AddTokenForm() {
  const [error, setError] = useState<string | null>(null);
  const [serverOnly, setServerOnly] = useState(false);
  const [pending, startTransition] = useTransition();

  return (
    <form
      style={{ padding: 16 }}
      action={(fd) =>
        startTransition(async () => {
          setError(null);
          try {
            unwrap(await createToken(fd));
            (document.getElementById('add-token-form') as HTMLFormElement | null)?.reset();
            setServerOnly(false);
          } catch (e) {
            setError(e instanceof Error ? e.message : 'Failed to create');
          }
        })
      }
      id="add-token-form"
    >
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
        <Field label="Label" hint="Internal name. Not exposed to widget users.">
          <Input name="label" required placeholder="Production" />
        </Field>
        <Field label="Environment" hint="Which published version this key serves. Use Development keys on staging sites.">
          <Select name="environment" defaultValue="production">
            <option value="production">Production</option>
            <option value="development">Development</option>
          </Select>
        </Field>
      </div>
      <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12, marginBottom: 12 }}>
        <input type="checkbox" name="serverOnly" checked={serverOnly} onChange={(e) => setServerOnly(e.target.checked)} />
        Server-to-server only (no browser origins). Browser requests with this key are refused.
      </label>
      {!serverOnly && (
        <Field label="Allowed origins" hint="One per line, or comma-separated. Browser requests with a different Origin header are refused.">
          <Textarea name="allowedOrigins" required rows={3} placeholder={'https://your-app.com\nhttp://localhost:5173'} />
        </Field>
      )}
      <LimitFields />

      {error && <p style={{ color: '#b91c1c', fontSize: 12, marginBottom: 12 }}>{error}</p>}

      <Button type="submit" disabled={pending}>
        {pending ? 'Generating…' : 'Generate key'}
      </Button>
    </form>
  );
}
