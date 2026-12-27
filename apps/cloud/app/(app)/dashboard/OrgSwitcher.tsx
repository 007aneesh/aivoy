'use client';

import { useState, useTransition } from 'react';
import { createOrganizationAction, switchOrganization } from '@/lib/console-actions';
import { keepInput } from '@/components/ui';

interface Org {
  id: string;
  name: string;
  role: string;
}

/** Lists the user's organizations and switches the active one. */
export function OrgSwitcher({ organizations, activeId }: { organizations: Org[]; activeId: string }) {
  const [pending, startTransition] = useTransition();
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const active = organizations.find((o) => o.id === activeId);

  return (
    <div style={{ marginTop: 14, padding: '0 4px' }}>
      <label htmlFor="org-switcher" className="text-xs muted" style={{ display: 'block', marginBottom: 4 }}>
        Organization
      </label>
      <select
        id="org-switcher"
        aria-label="Active organization"
        value={activeId}
        disabled={pending}
        onChange={(e) => {
          const value = e.target.value;
          if (value === '__new') {
            setCreating(true);
            return;
          }
          startTransition(async () => {
            setError(null);
            const res = await switchOrganization(value);
            if (!res.ok) setError(res.error);
          });
        }}
        style={{ width: '100%', padding: '6px 8px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--bg)', color: 'inherit', fontSize: 13 }}
      >
        {organizations.map((o) => (
          <option key={o.id} value={o.id}>
            {o.name}
          </option>
        ))}
        <option value="__new">+ New organization…</option>
      </select>
      {active && <div className="text-xs muted" style={{ marginTop: 4 }}>Your role: {active.role}</div>}
      {creating && (
        <form
          style={{ marginTop: 8, display: 'flex', gap: 6 }}
          onSubmit={keepInput((fd) =>
            startTransition(async () => {
              setError(null);
              const res = await createOrganizationAction(fd);
              if (!res.ok) setError(res.error);
              else setCreating(false);
            }))}
        >
          <input
            name="name"
            required
            maxLength={80}
            placeholder="Organization name"
            aria-label="New organization name"
            style={{ flex: 1, minWidth: 0, padding: '4px 6px', fontSize: 12, borderRadius: 6, border: '1px solid var(--border)', background: 'var(--bg)', color: 'inherit' }}
          />
          <button type="submit" className="btn btn-primary btn-sm" disabled={pending}>
            Create
          </button>
        </form>
      )}
      {error && <div role="alert" style={{ color: 'var(--danger)', fontSize: 12, marginTop: 4 }}>{error}</div>}
    </div>
  );
}
