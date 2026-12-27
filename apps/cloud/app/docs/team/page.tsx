import type { Metadata } from 'next';
import Link from 'next/link';
import { ROLES, authorize, type Action } from '@aivoy/core';
import { Note, Page, Table } from '../parts';

export const metadata: Metadata = { title: 'Team and audit log' };

const CAN: [string, Action][] = [
  ['See the settings', 'config.read'],
  ['See usage', 'usage.read'],
  ['Read the audit log', 'audit.read'],
  ['Use the Playground', 'playground.use'],
  ['Edit the assistant and tools', 'assistant.edit'],
  ['Edit knowledge', 'knowledge.edit'],
  ['Publish to Development', 'release.development'],
  ['Publish to Production', 'release.production'],
  ['Manage keys', 'keys.manage'],
  ['Set limits', 'limits.manage'],
  ['Manage AI provider keys', 'credentials.manage'],
  ['Invite and remove people', 'members.manage'],
  ['Manage the organization', 'org.manage'],
];

export default function Team() {
  return (
    <Page
      path="/docs/team"
      title="Team and audit log"
      lead="Work on an assistant together, with a role for each person and a record of every change."
      sections={[['invite', 'Invite people'], ['roles', 'Roles'], ['audit', 'Audit log']]}
    >
      <h2 id="invite">Invite people</h2>
      <p>
        Create an invite link on the <Link href="/dashboard/members">Members</Link> page, choose a role and send the link yourself. aivoy sends no email. A link works once and expires after 7 days.
      </p>
      <p>You can belong to several organizations. Switch between them at the top of the menu.</p>

      <h2 id="roles">Roles</h2>
      <Table
        head={['', ...ROLES.map((r) => r[0]!.toUpperCase() + r.slice(1))]}
        rows={CAN.map(([label, action]) => [label, ...ROLES.map((r) => (authorize(r, action) ? 'Yes' : ''))])}
      />
      <Note>Nobody can change their own role, and an organization always keeps at least one owner.</Note>

      <h2 id="audit">Audit log</h2>
      <p>
        The <Link href="/dashboard/audit">Audit log</Link> lists every change: who made it, when, from which address and what changed. Entries cannot be edited or deleted in the console.
      </p>
    </Page>
  );
}
