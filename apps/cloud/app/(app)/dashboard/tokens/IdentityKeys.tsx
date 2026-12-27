'use client';

import { useState, useTransition } from 'react';
import { ActionButton } from '@/components/ActionButton';
import { LocalTime } from '@/components/LocalTime';
import { Badge, Button, Code, CopyButton, Empty, Field, keepInput, Select } from '@/components/ui';
import { createIdentityKeyAction, revokeIdentityKeyAction } from './actions';

export interface IdentityKeyViewModel {
  id: string;
  kid: string;
  environment: string;
  createdAt: string;
  lastUsedAt: string | null;
  revoked: boolean;
}

const SIGN_EXAMPLE = (kid: string) => `import { signIdentityToken } from '@aivoy/server';

// On your server, for the signed-in user:
const user = await signIdentityToken({
  secret: process.env.AIVOY_IDENTITY_SECRET,
  kid: '${kid}',
  user: { id: currentUser.id, email: currentUser.email },
  expiresIn: '1h',
});
// Start the visitor's chat session with it:
// POST /v2/session  Authorization: Bearer <publishable key>  body: { "user": user }`;

/**
 * Identity signing keys: the customer's backend signs a short JWT naming the
 * signed-in visitor, so chats follow them across devices and tools receive
 * who they are. Two active keys per environment allow rotation.
 */
export function IdentityKeys({ keys, canManage }: { keys: IdentityKeyViewModel[]; canManage: boolean }) {
  const [created, setCreated] = useState<{ kid: string; secret: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  return (
    <div style={{ padding: 16 }}>
      {keys.length === 0 ? (
        <Empty>No identity keys. Visitors chat anonymously, one browser at a time.</Empty>
      ) : (
        keys.map((k) => (
          <div key={k.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, padding: '8px 0', borderBottom: '1px solid var(--border)' }}>
            <div>
              <Code>{k.kid}</Code> <Badge>{k.environment}</Badge> {k.revoked ? <Badge tone="bad">revoked</Badge> : <Badge tone="good">active</Badge>}
              <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4 }}>
                Last used: {k.lastUsedAt ? <LocalTime at={k.lastUsedAt} /> : 'never'} • created <LocalTime at={k.createdAt} />
              </div>
            </div>
            {canManage && !k.revoked && (
              <ActionButton action={revokeIdentityKeyAction} fields={{ id: k.id }} confirm="Revoke this identity key? Tokens signed with it stop working within a minute.">
                Revoke
              </ActionButton>
            )}
          </div>
        ))
      )}

      {created && (
        <div role="status" style={{ marginTop: 12, padding: 12, border: '1px solid var(--border)', borderRadius: 6 }}>
          <p style={{ fontSize: 12, marginBottom: 8 }}>
            Copy the secret now and store it on your server, for example as <Code>AIVOY_IDENTITY_SECRET</Code>. It is not shown again.
          </p>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 }}>
            <Code>{created.secret}</Code>
            <CopyButton text={created.secret} label="Copy secret" />
          </div>
          <Code block>{SIGN_EXAMPLE(created.kid)}</Code>
          <div style={{ marginTop: 8 }}>
            <Button variant="secondary" onClick={() => setCreated(null)}>
              Done
            </Button>
          </div>
        </div>
      )}

      {canManage && !created && (
        <form
          style={{ marginTop: 12, display: 'flex', gap: 8, alignItems: 'flex-end' }}
          onSubmit={keepInput((fd) =>
            startTransition(async () => {
              setError(null);
              const res = await createIdentityKeyAction(fd);
              if (res.ok) setCreated(res.data);
              else setError(res.error);
            }))}
        >
          <Field label="Environment">
            <Select name="environment" defaultValue="production">
              <option value="production">Production</option>
              <option value="development">Development</option>
            </Select>
          </Field>
          <div style={{ marginBottom: 12 }}>
            <Button type="submit" disabled={pending}>
              {pending ? 'Generating…' : 'Generate identity key'}
            </Button>
          </div>
        </form>
      )}
      {error && <p style={{ color: 'var(--danger)', fontSize: 12 }}>{error}</p>}
    </div>
  );
}
