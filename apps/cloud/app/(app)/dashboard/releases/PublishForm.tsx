'use client';

import { useState, useTransition } from 'react';
import { Button, keepInput } from '@/components/ui';
import { publishAction } from './actions';

/** Publishes the draft to one environment, with an optional note. */
export function PublishForm({ environment, label, disabled }: { environment: 'development' | 'production'; label: string; disabled?: boolean }) {
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  return (
    <form
      style={{ display: 'flex', gap: 8, alignItems: 'flex-start', flexWrap: 'wrap' }}
      onSubmit={keepInput((fd, form) =>
        startTransition(async () => {
          setError(null);
          setDone(null);
          fd.set('environment', environment);
          const res = await publishAction(fd);
          if (res.ok) {
            setDone(`Published version ${res.data.version}.`);
            form.reset();
          } else setError(res.error);
        }))}
    >
      <input
        name="note"
        maxLength={280}
        placeholder="What changed? (optional)"
        aria-label={`Release note for ${label}`}
        disabled={disabled || pending}
        style={{ flex: 1, minWidth: 180, padding: '6px 8px', fontSize: 13, borderRadius: 6, border: '1px solid var(--border)', background: 'var(--bg)', color: 'inherit' }}
      />
      <Button type="submit" disabled={disabled || pending}>
        {pending ? 'Publishing…' : `Publish draft to ${label}`}
      </Button>
      {error && <p role="alert" style={{ color: 'var(--danger)', fontSize: 12, margin: 0, width: '100%' }}>{error}</p>}
      {done && <p role="status" style={{ color: 'var(--success)', fontSize: 12, margin: 0, width: '100%' }}>{done}</p>}
    </form>
  );
}
