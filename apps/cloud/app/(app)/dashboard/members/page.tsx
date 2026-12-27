import type { Metadata } from 'next';
import { authorize, ROLES } from '@aivoy/core';
import { ActionButton } from '@/components/ActionButton';
import { LocalTime } from '@/components/LocalTime';
import { Badge, Empty, PageHeader, Section } from '@/components/ui';
import { requireSession } from '@/lib/auth/session';
import { renameOrganizationAction } from '@/lib/console-actions';
import { getContainer } from '@/lib/container';
import { listInvites, listMembers } from '@/lib/services';
import { removeMemberAction, revokeInviteAction } from './actions';
import { InviteForm, RoleSelect } from './MemberControls';
import { RenameForm } from './RenameForm';

export const metadata: Metadata = { title: 'Members' };
export const dynamic = 'force-dynamic';

export default async function MembersPage() {
  const { actor, activeOrganization } = await requireSession();
  const { db } = getContainer();
  const canManage = authorize(actor.role, 'members.manage');
  const [members, invites] = await Promise.all([listMembers(db, actor), canManage ? listInvites(db, actor) : Promise.resolve([])]);
  // Admins cannot grant owner; the server enforces the same rule.
  const assignable = actor.role === 'owner' ? ROLES : ROLES.filter((r) => r !== 'owner');

  return (
    <div>
      <PageHeader title="Members" description={`People in ${activeOrganization.name} and what they can do.`} />

      <Section title="Members">
        {members.map((m) => {
          const isSelf = m.userId === actor.userId;
          const touchesOwner = m.role === 'owner' && actor.role !== 'owner';
          return (
            <div key={m.userId} className="row-between" style={{ padding: '12px 16px', borderBottom: '1px solid var(--border)', gap: 12, flexWrap: 'wrap' }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 500 }}>
                  {m.name ?? m.email ?? 'Unnamed user'} {isSelf && <Badge>you</Badge>}
                </div>
                <div className="text-xs muted">
                  {m.email} · joined <LocalTime at={m.joinedAt} dateOnly />
                  {m.lastSeenAt && (
                    <>
                      {' '}· last seen <LocalTime at={m.lastSeenAt} dateOnly />
                    </>
                  )}
                </div>
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                {canManage && !isSelf && !touchesOwner ? (
                  <RoleSelect userId={m.userId} role={m.role} roles={m.role === 'owner' ? ROLES : assignable} />
                ) : (
                  <Badge>{m.role}</Badge>
                )}
                {isSelf ? (
                  <ActionButton action={removeMemberAction} fields={{ userId: m.userId }} variant="ghost" confirm={`Leave ${activeOrganization.name}? You will lose access until someone invites you again.`}>
                    Leave
                  </ActionButton>
                ) : (
                  canManage &&
                  !touchesOwner && (
                    <ActionButton action={removeMemberAction} fields={{ userId: m.userId }} variant="danger" confirm={`Remove ${m.email ?? 'this member'}?`}>
                      Remove
                    </ActionButton>
                  )
                )}
              </div>
            </div>
          );
        })}
      </Section>

      {canManage && (
        <>
          <Section title="Invite someone" description="Invite links work once and expire after 7 days.">
            <InviteForm roles={assignable} />
          </Section>
          <Section title="Open invites">
            {invites.length === 0 ? (
              <Empty>No open invites.</Empty>
            ) : (
              invites.map((i) => (
                <div key={i.id} className="row-between" style={{ padding: '10px 16px', borderBottom: '1px solid var(--border)' }}>
                  <span className="text-sm">
                    <Badge>{i.role}</Badge> created <LocalTime at={i.createdAt} /> · expires <LocalTime at={i.expiresAt} />
                  </span>
                  <ActionButton action={revokeInviteAction} fields={{ id: i.id }} variant="ghost">
                    Revoke
                  </ActionButton>
                </div>
              ))
            )}
          </Section>
        </>
      )}

      {authorize(actor.role, 'org.manage') && (
        <Section title="Organization">
          <RenameForm action={renameOrganizationAction} name={activeOrganization.name} />
        </Section>
      )}
    </div>
  );
}
