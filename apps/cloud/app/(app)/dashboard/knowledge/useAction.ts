'use client';

import { useState, useTransition } from 'react';

type Result = { ok: true } | { ok: false; error: string };

/** Runs a server action from a form: pending state, the error to show, and `onDone` after success. */
export function useAction(action: (fd: FormData) => Promise<Result>, onDone?: () => void) {
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const run = (fd: FormData) => {
    // Outside the transition: React would keep the old message on screen until the action ends.
    setError(null);
    startTransition(async () => {
      const result = await action(fd);
      if (!result) return; // The action redirected.
      if (result.ok) onDone?.();
      else setError(result.error);
    });
  };
  return { run, error, pending };
}
