'use client';

import { useState, useTransition } from 'react';
import { LocalTime } from '@/components/LocalTime';
import { Badge, Button, Code, CopyButton, keepInput } from '@/components/ui';
import { ActionButton } from '@/components/ActionButton';
import { embedSnippet } from '@/lib/snippet';
import { revokeToken, deleteToken, updateTokenLimits } from './actions';
import { LimitFields } from './AddTokenForm';

export interface TokenViewModel {
  id: string;
  publicToken: string;
  label: string;
  allowedOrigins: string[];
  monthlyMessageCap: number | null;
  sessionsPerMinute: number | null;
  messagesPerMinute: number | null;
  messagesPerSession: number | null;
  revoked: boolean;
  environment: string;
  lastUsedAt: string | null;
  createdAt: string;
}

const APP_URL =
  process.env.NEXT_PUBLIC_APP_URL ?? 'https://aivoy.example';

function LimitsEditor({ token, onDone }: { token: TokenViewModel; onDone: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  return (
    <form
      style={{ marginTop: 8 }}
      onSubmit={keepInput((fd) =>
        startTransition(async () => {
          setError(null);
          fd.set('id', token.id);
          const res = await updateTokenLimits(fd);
          if (res.ok) onDone();
          else setError(res.error);
        }))}
    >
      <LimitFields
        values={{
          sessionsPerMinute: token.sessionsPerMinute,
          messagesPerMinute: token.messagesPerMinute,
          messagesPerSession: token.messagesPerSession,
          monthlyCap: token.monthlyMessageCap,
        }}
      />
      {error && <p style={{ color: 'var(--danger)', fontSize: 12, marginBottom: 8 }}>{error}</p>}
      <Button type="submit" disabled={pending}>
        {pending ? 'Saving…' : 'Save limits'}
      </Button>
    </form>
  );
}

export function TokenRow({ token, canManage }: { token: TokenViewModel; canManage: boolean }) {
  const [showSnippet, setShowSnippet] = useState(false);
  const [showFull, setShowFull] = useState(false);
  const [editLimits, setEditLimits] = useState(false);
  const serverOnly = token.allowedOrigins.length === 0;
  const limitBadges = [
    token.sessionsPerMinute != null && `${token.sessionsPerMinute.toLocaleString()} sessions/min`,
    token.messagesPerMinute != null && `${token.messagesPerMinute.toLocaleString()} msg/min`,
    token.messagesPerSession != null && `${token.messagesPerSession.toLocaleString()} msg/session`,
  ].filter(Boolean) as string[];

  const display = showFull
    ? token.publicToken
    : token.publicToken.slice(0, 8) + '…' + token.publicToken.slice(-4);

  const snippet = embedSnippet(APP_URL, token.publicToken);

  return (
    <div
      style={{
        padding: '14px 16px',
        borderBottom: '1px solid var(--border)',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 12,
        }}
      >
        <div style={{ minWidth: 0, flex: '1 1 260px' }}>
          <div
            style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}
          >
            <strong>{token.label}</strong>
            <Badge>{token.environment}</Badge>
            {token.revoked ? (
              <Badge tone="bad">revoked</Badge>
            ) : (
              <Badge tone="good">active</Badge>
            )}
            {token.monthlyMessageCap != null && (
              <Badge>{token.monthlyMessageCap.toLocaleString()} msg/mo cap</Badge>
            )}
            {limitBadges.map((b) => (
              <Badge key={b}>{b}</Badge>
            ))}
            {serverOnly && <Badge>server-to-server</Badge>}
          </div>
          <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <Code>{display}</Code>
            <Button variant="secondary" onClick={() => setShowFull((v) => !v)}>
              {showFull ? 'Hide' : 'Reveal'}
            </Button>
            {showFull && <CopyButton text={token.publicToken} />}
          </div>
          <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 6 }}>
            Origins:{' '}
            {serverOnly
              ? 'none. Server-to-server only: browser requests with this key are refused, so do not embed it in a page.'
              : token.allowedOrigins.map((o) => <Code key={o}>{o}</Code>)}
          </div>
          <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4 }}>
            Last used: {token.lastUsedAt ? <LocalTime at={token.lastUsedAt} /> : 'never'}
            {' • '}created <LocalTime at={token.createdAt} />
          </div>
        </div>
        <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
          {canManage && !token.revoked && (
            <Button variant="secondary" onClick={() => setEditLimits((v) => !v)}>
              {editLimits ? 'Close limits' : 'Limits'}
            </Button>
          )}
          {canManage && !token.revoked && (
            <ActionButton action={revokeToken} fields={{ id: token.id }} confirm="Revoke this key? Sites using it stop working immediately.">
              Revoke
            </ActionButton>
          )}
          {canManage && <ActionButton action={deleteToken} fields={{ id: token.id }} variant="danger" confirm="Delete this key and its usage history? This cannot be undone.">
            Delete
          </ActionButton>}
        </div>
      </div>
      {editLimits && <LimitsEditor token={token} onDone={() => setEditLimits(false)} />}

      {!serverOnly && <div style={{ fontSize: 12 }}>
        <Button variant="ghost" aria-expanded={showSnippet} onClick={() => setShowSnippet((v) => !v)} style={{ padding: 0 }}>
          {showSnippet ? 'Hide code' : 'Show code for your site'}
        </Button>
        {showSnippet && (
          <div style={{ marginTop: 8 }}>
            <Code block>{snippet}</Code>
            <div style={{ marginTop: 6, display: 'flex', gap: 6 }}>
              <CopyButton text={snippet} label="Copy code" />
            </div>
          </div>
        )}
      </div>}
    </div>
  );
}
