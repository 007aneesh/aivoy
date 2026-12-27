'use client';

import { useState, useTransition } from 'react';
import { Button, Field, Input, keepInput } from '@/components/ui';

export function RenameForm({ action, name }: { action: (fd: FormData) => Promise<{ ok: true } | { ok: false; error: string }>; name: string }) {
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [pending, startTransition] = useTransition();
  return (
    <form
      style={{ padding: 16, display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }}
      onSubmit={keepInput((fd) =>
        startTransition(async () => {
          setError(null);
          setSaved(false);
          const res = await action(fd);
          if (res.ok) setSaved(true);
          else setError(res.error);
        }))}
    >
      <div style={{ flex: 1, minWidth: 220 }}>
        <Field label="Organization name">
          <Input name="name" required maxLength={80} defaultValue={name} />
        </Field>
      </div>
      <Button type="submit" disabled={pending}>
        {pending ? 'Saving…' : 'Rename'}
      </Button>
      {saved && <span role="status" className="text-xs" style={{ color: 'var(--success)' }}>Saved</span>}
      {error && <span role="alert" style={{ color: 'var(--danger)', fontSize: 12 }}>{error}</span>}
    </form>
  );
}
