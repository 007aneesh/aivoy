'use client';

import { useState, useTransition } from 'react';
import { Button, Code, CopyButton } from '@/components/ui';
import { unwrap } from '@/lib/action-result';
import { revealWebhookSigningSecret, rotateWebhookSigningSecret } from '@/lib/console-actions';

/**
 * Organization-level webhook signing secret. Used to sign every webhook aivoy
 * posts to this organization's tools. One env var on the consumer side (AIVOY_WEBHOOK_SECRET);
 * adding a new tool requires zero new env vars.
 *
 * The page does not contain the secret. Reveal fetches it (and is audited),
 * Rotate returns the new one, and Hide forgets it again.
 */
export function WebhookSecretPanel() {
  const [secret, setSecret] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const load = (action: typeof revealWebhookSigningSecret, failure: string) =>
    startTransition(async () => {
      setError(null);
      try {
        setSecret(unwrap(await action()).secret);
      } catch (e) {
        setError(e instanceof Error ? e.message : failure);
      }
    });

  const rotate = () => {
    if (
      !confirm(
        'Rotate the webhook signing secret?\n\nIn-flight requests with the old secret ' +
          'will fail until you update AIVOY_WEBHOOK_SECRET on every consumer server.',
      )
    ) {
      return;
    }
    load(rotateWebhookSigningSecret, 'Rotation failed');
  };

  return (
    <div style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
      <p style={{ margin: 0, fontSize: 13, color: 'var(--muted)' }}>
        aivoy signs every tool webhook with this single secret using HMAC-SHA256.
        Set <code>AIVOY_WEBHOOK_SECRET</code> on your consumer server. Rotating invalidates the old secret immediately.
      </p>

      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <Code>{secret ?? 'whsec_••••••••••••'}</Code>
        <Button variant="secondary" onClick={() => (secret ? setSecret(null) : load(revealWebhookSigningSecret, 'Could not load the secret'))} disabled={pending}>
          {secret ? 'Hide' : 'Reveal'}
        </Button>
        {secret && <CopyButton text={secret} />}
        <Button variant="ghost" onClick={rotate} disabled={pending}>
          Rotate
        </Button>
      </div>

      <details style={{ fontSize: 12, color: 'var(--muted)' }}>
        <summary style={{ cursor: 'pointer' }}>How to verify on your server</summary>
        <div style={{ marginTop: 8, lineHeight: 1.6 }}>
          Header: <Code>{'X-Aivoy-Signature: t={ts},v1={hex}'}</Code>
          <br />
          Sign string: <Code>{'`${ts}.${rawBody}`'}</Code>
          <br />
          Algorithm: <strong>HMAC-SHA256</strong>
          <br />
          Replay window: ±5 minutes recommended on your verifier
        </div>
      </details>

      {error && <p style={{ color: 'var(--danger)', fontSize: 12, margin: 0 }}>{error}</p>}
    </div>
  );
}
