'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { Button } from '@/components/ui';
import { acceptInviteAction } from '@/lib/console-actions';

export function AcceptInvite({ token }: { token: string }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  return (
    <div>
      <Button
        disabled={pending}
        onClick={() =>
          startTransition(async () => {
            setError(null);
            const res = await acceptInviteAction(token);
            if (res.ok) router.push('/dashboard');
            else setError(res.error);
          })
        }
      >
        {pending ? 'Joining…' : 'Accept invite'}
      </Button>
      {error && <p role="alert" style={{ color: 'var(--danger)', fontSize: 13 }}>{error}</p>}
    </div>
  );
}
