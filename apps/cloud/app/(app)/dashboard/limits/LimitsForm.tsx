'use client';

import { useState, useTransition } from 'react';
import { Button, Field, Input } from '@/components/ui';
import type { OrganizationLimitsInput } from '@/lib/services/limits';
import { saveOrganizationLimits } from './actions';

type Defaults = { messagesPerMinute: number; concurrentRuns: number };

export function LimitsForm({ values, defaults, canManage }: { values: OrganizationLimitsInput; defaults: Defaults; canManage: boolean }) {
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, startTransition] = useTransition();
  const v = (n: number | null) => (n == null ? '' : String(n));
  return (
    <form
      style={{ padding: 16 }}
      action={(fd) =>
        startTransition(async () => {
          setMessage(null);
          const res = await saveOrganizationLimits(fd);
          setMessage(res.ok ? { ok: true, text: 'Saved. Every runtime applies the new limits within a few seconds.' } : { ok: false, text: res.error });
        })
      }
    >
      <fieldset disabled={!canManage} style={{ border: 0, padding: 0, margin: 0 }}>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
          <Field label="Messages per minute" hint={`Across every key in the organization. Default ${defaults.messagesPerMinute.toLocaleString()}.`}>
            <Input name="messagesPerMinute" type="number" min="1" placeholder={String(defaults.messagesPerMinute)} defaultValue={v(values.messagesPerMinute)} />
          </Field>
          <Field label="Concurrent answers" hint={`Answers being generated at once. Default ${defaults.concurrentRuns.toLocaleString()}.`}>
            <Input name="concurrentRuns" type="number" min="1" placeholder={String(defaults.concurrentRuns)} defaultValue={v(values.concurrentRuns)} />
          </Field>
          <Field label="Monthly message cap" hint="All keys together, per calendar month (UTC). Empty for no cap.">
            <Input name="monthlyMessageCap" type="number" min="1" placeholder="(no cap)" defaultValue={v(values.monthlyMessageCap)} />
          </Field>
          <Field label="Daily token budget" hint="Model tokens per day (UTC), all keys together. Empty for no budget.">
            <Input name="dailyTokenBudget" type="number" min="1" placeholder="(no budget)" defaultValue={v(values.dailyTokenBudget)} />
          </Field>
        </div>
        {message && <p style={{ color: message.ok ? 'var(--muted)' : '#b91c1c', fontSize: 12, marginBottom: 12 }}>{message.text}</p>}
        {canManage && (
          <Button type="submit" disabled={pending}>
            {pending ? 'Saving…' : 'Save limits'}
          </Button>
        )}
      </fieldset>
    </form>
  );
}
