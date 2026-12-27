'use client';

import { useState, useTransition } from 'react';
import { LocalTime } from '@/components/LocalTime';
import { Button, CopyButton, keepInput } from '@/components/ui';
import { changeRoleAction, createInviteAction } from './actions';

const ROLE_HELP: Record<string, string> = {
  owner: 'Everything, including deleting the organization',
  admin: 'Members, credentials, keys, production releases',
  editor: 'Assistant, tools, development releases, playground',
  analyst: 'Usage and audit log',
  viewer: 'Read-only',
};

export function RoleSelect({ userId, role, roles, disabled }: { userId: string; role: string; roles: readonly string[]; disabled?: boolean }) {
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  return (
    <span style={{ display: 'inline-flex', flexDirection: 'column', gap: 2 }}>
      <select
        aria-label="Role"
        defaultValue={role}
        disabled={disabled || pending}
        onChange={(e) => {
          const next = e.target.value;
          const select = e.target;
          startTransition(async () => {
            setError(null);
            const fd = new FormData();
            fd.set('userId', userId);
            fd.set('role', next);
            const res = await changeRoleAction(fd);
            if (!res.ok) {
              setError(res.error);
              select.value = role;
            }
          });
        }}
        style={{ padding: '4px 6px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--bg)', color: 'inherit', fontSize: 13 }}
      >
        {roles.map((r) => (
          <option key={r} value={r} title={ROLE_HELP[r]}>
            {r}
          </option>
        ))}
      </select>
      {error && <span role="alert" style={{ color: 'var(--danger)', fontSize: 12, maxWidth: 260 }}>{error}</span>}
    </span>
  );
}

/** Creates a shareable invite link. The link is shown once; only its hash is stored. */
export function InviteForm({ roles }: { roles: readonly string[] }) {
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<{ url: string; expiresAt: string } | null>(null);
  const [pending, startTransition] = useTransition();
  return (
    <div style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 10 }}>
      <form
        style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}
        onSubmit={keepInput((fd) =>
          startTransition(async () => {
            setError(null);
            setLink(null);
            const res = await createInviteAction(fd);
            if (res.ok) setLink(res.data);
            else setError(res.error);
          }))}
      >
        <label htmlFor="invite-role" className="text-sm">Role</label>
        <select id="invite-role" name="role" defaultValue="editor" style={{ padding: '6px 8px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--bg)', color: 'inherit', fontSize: 13 }}>
          {roles.map((r) => (
            <option key={r} value={r}>
              {r}: {ROLE_HELP[r]}
            </option>
          ))}
        </select>
        <Button type="submit" disabled={pending}>
          {pending ? 'Creating…' : 'Create invite link'}
        </Button>
      </form>
      {link && (
        <div className="card" style={{ padding: 12, fontSize: 13 }} role="status">
          <div style={{ marginBottom: 6 }}>Send this link to the person you are inviting. It works once and expires <LocalTime at={link.expiresAt} />. It will not be shown again.</div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <code className="code" style={{ wordBreak: 'break-all' }}>{link.url}</code>
            <CopyButton text={link.url} label="Copy link" />
          </div>
        </div>
      )}
      {error && <p role="alert" style={{ color: 'var(--danger)', fontSize: 12, margin: 0 }}>{error}</p>}
    </div>
  );
}
