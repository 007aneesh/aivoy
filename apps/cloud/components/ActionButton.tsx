'use client';

import { useState, useTransition, type ReactNode } from 'react';
import { Button } from '@/components/ui';

type Result = { ok: true } | { ok: false; error: string };

/**
 * A button that runs a server action returning `{ ok, error }` and shows the
 * error next to it. `fields` become the action's FormData.
 */
export function ActionButton({
  action,
  fields = {},
  children,
  pendingLabel,
  confirm: confirmText,
  variant = 'secondary',
  disabled,
  title,
}: {
  action: (fd: FormData) => Promise<Result>;
  fields?: Record<string, string>;
  children: ReactNode;
  pendingLabel?: string;
  confirm?: string;
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
  disabled?: boolean;
  title?: string;
}) {
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  return (
    <span style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4 }}>
      <Button
        type="button"
        variant={variant}
        disabled={disabled || pending}
        title={title}
        onClick={() => {
          if (confirmText && !window.confirm(confirmText)) return;
          startTransition(async () => {
            setError(null);
            const fd = new FormData();
            for (const [k, v] of Object.entries(fields)) fd.set(k, v);
            const res = await action(fd);
            if (!res.ok) setError(res.error);
          });
        }}
      >
        {pending && pendingLabel ? pendingLabel : children}
      </Button>
      {error && (
        <span role="alert" style={{ color: 'var(--danger)', fontSize: 12, maxWidth: 360, textAlign: 'right' }}>
          {error}
        </span>
      )}
    </span>
  );
}
