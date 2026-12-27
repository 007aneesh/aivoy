/**
 * Migration 0005 against a v1-shaped database: migrate to 0004, load v1 data,
 * then apply 0005 and check every v1 tenant keeps serving the same config.
 * Needs TEST_DATABASE_URL (see migrations.integration.test.ts); skipped when unset.
 */
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSnapshot, parseSnapshot, snapshotsEqual, type DraftInput } from '@aivoy/core';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrationsDir, migrationStatus, readJournal, runMigrations } from './index';

const url = process.env.TEST_DATABASE_URL;
const cfg = { url: '', ssl: 'auto' as const };
let sql: postgres.Sql;

/** The dates the original v1 journal gave 0000 to 0004, as v1 databases have them recorded. */
const v1Whens = [1778039616752, 1778052803586, 1778324000000, 1778346575927, 1778390892392];

/** A migrations folder holding only the entries before `tag`, dated as v1 released them. */
function migrationsBefore(tag: string): string {
  const entries = readJournal();
  const keep = entries.slice(0, entries.findIndex((e) => e.tag === tag)).map((e, i) => ({ ...e, when: v1Whens[i]! }));
  const dir = mkdtempSync(join(tmpdir(), 'aivoy-v1-migrations-'));
  mkdirSync(join(dir, 'meta'));
  for (const e of keep) copyFileSync(join(migrationsDir(), `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
  writeFileSync(join(dir, 'meta', '_journal.json'), JSON.stringify({ version: '7', dialect: 'postgresql', entries: keep }));
  return dir;
}

const ids = {
  teamOrg: '00000000-0000-4000-8000-00000000000a',
  personalB: '00000000-0000-4000-8000-00000000000b',
  personalC: '00000000-0000-4000-8000-00000000000c',
  credOld: '00000000-0000-4000-8000-0000000000c1',
  credNew: '00000000-0000-4000-8000-0000000000c2',
  credB: '00000000-0000-4000-8000-0000000000c3',
  token: '00000000-0000-4000-8000-0000000000f1',
};

const teamTools = [
  { name: 'zeta', enabled: true, renderAs: null },
  { name: 'alpha', enabled: true, renderAs: 'card' },
  { name: 'Beta', enabled: true, renderAs: null },
  { name: 'off', enabled: false, renderAs: null },
];

describe.skipIf(!url)('migration 0005 on v1 data', () => {
  beforeAll(async () => {
    const name = `aivoy_test_v2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const admin = postgres(url!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`create database ${name}`);
    await admin.end();
    const target = new URL(url!);
    target.pathname = `/${name}`;
    cfg.url = target.toString();

    await runMigrations(cfg, migrationsBefore('0005_v2_organizations'));
    sql = postgres(cfg.url, { max: 1, onnotice: () => {} });

    // v1 data: one Clerk team org, two personal orgs.
    await sql`insert into tenants (id, clerk_org_id, clerk_user_id, name, webhook_signing_secret) values
      (${ids.teamOrg}, 'org_team', null, 'Team', 'whsec_a'),
      (${ids.personalB}, 'personal_user_b', 'user_b', 'B', 'whsec_b'),
      (${ids.personalC}, 'personal_user_c', null, 'C', 'whsec_c')`;
    await sql`insert into provider_credentials (id, tenant_id, provider, label, encrypted_key, model, base_url, created_at) values
      (${ids.credOld}, ${ids.teamOrg}, 'anthropic', 'old', 'AQ==', 'claude-x', null, now() - interval '2 days'),
      (${ids.credNew}, ${ids.teamOrg}, 'openai', 'new', 'AQ==', 'gpt-4o-mini', 'https://proxy', now() - interval '1 day'),
      (${ids.credB}, ${ids.personalB}, 'grok', 'b', 'AQ==', 'grok-3', null, now())`;
    // Team: the assistant points at the older credential, which chat uses over the newer one.
    await sql`insert into assistants (tenant_id, name, greeting, suggested_prompts, system_prompt, theme, provider_credential_id, enabled_client_tools) values
      (${ids.teamOrg}, 'Helper', 'Hi', ${sql.json(['Track order'])}, 'Be brief.', ${sql.json({ accent: '#123' })}, ${ids.credOld}, ${sql.json(['getUserLocation'])})`;
    // C: an assistant with nulls and no credential at all.
    await sql`insert into assistants (tenant_id, name, greeting, system_prompt, suggested_prompts, theme) values (${ids.personalC}, 'Cee', '  ', '', null, null)`;
    for (const t of teamTools) {
      await sql`insert into tools (tenant_id, name, description, webhook_url, input_schema, render_as, enabled) values
        (${ids.teamOrg}, ${t.name}, ${`does ${t.name}`}, ${`https://hooks/${t.name}`}, ${sql.json({ type: 'object' })}, ${t.renderAs}, ${t.enabled})`;
    }
    await sql`insert into integration_tokens (id, tenant_id, public_token, label, allowed_origins) values
      (${ids.token}, ${ids.teamOrg}, 'pk_team', 'site', ${sql.json(['https://shop.example'])})`;
    await sql`insert into usage_events (tenant_id, token_id, provider, model, input_tokens) values (${ids.teamOrg}, ${ids.token}, 'anthropic', 'claude-x', 42)`;

    expect((await migrationStatus(cfg)).pending).toEqual(readJournal().slice(v1Whens.length).map((e) => e.tag));
    await runMigrations(cfg);
  });

  afterAll(async () => {
    await sql?.end();
  });

  async function activeSnapshots(orgId: string) {
    return sql<{ slug: string; snapshot: unknown; version: number }[]>`
      select e.slug, v.snapshot, v.version from environments e
      join assistant_versions v on v.id = e.active_version_id
      where e.organization_id = ${orgId} order by e.slug`;
  }

  it('keeps every organization and its legacy Clerk ids', async () => {
    const rows = await sql`select id, legacy_clerk_org_id, legacy_clerk_user_id from organizations order by id`;
    expect(rows.map((r) => r.legacy_clerk_org_id)).toEqual(['org_team', 'personal_user_b', 'personal_user_c']);
    expect(rows[1]!.legacy_clerk_user_id).toBe('user_b');
  });

  it('serves the team the same config v1 chat built: its own credential, enabled tools in code point order', async () => {
    const snaps = await activeSnapshots(ids.teamOrg);
    expect(snaps.map((s) => s.slug)).toEqual(['development', 'production']);
    const expected = buildSnapshot({
      assistant: {
        name: 'Helper',
        avatarUrl: null,
        greeting: 'Hi',
        suggestedPrompts: ['Track order'],
        systemPrompt: 'Be brief.',
        theme: { accent: '#123' },
        enabledClientTools: ['getUserLocation'],
      },
      credential: { id: ids.credOld, provider: 'anthropic', model: 'claude-x', baseUrl: null },
      tools: (await sql`select id, name from tools where organization_id = ${ids.teamOrg}`).map((r) => {
        const t = teamTools.find((x) => x.name === r.name)!;
        return { id: r.id, name: t.name, description: `does ${t.name}`, inputSchema: { type: 'object' }, webhookUrl: `https://hooks/${t.name}`, renderAs: t.renderAs, enabled: t.enabled };
      }),
    } satisfies DraftInput);
    for (const s of snaps) {
      expect(s.version).toBe(1);
      const parsed = parseSnapshot(s.snapshot);
      expect(parsed.tools.map((t) => t.name)).toEqual(['Beta', 'alpha', 'zeta']);
      expect(snapshotsEqual(parsed, expected)).toBe(true);
    }
  });

  it('creates a draft for an organization that had none, using the newest credential', async () => {
    const [draft] = await sql`select name from assistants where organization_id = ${ids.personalB}`;
    expect(draft!.name).toBe('Ask Aivoy');
    const [s] = await activeSnapshots(ids.personalB);
    const parsed = parseSnapshot(s!.snapshot);
    expect(parsed.persona.name).toBe('Ask Aivoy');
    expect(parsed.model).toEqual({ credentialId: ids.credB, provider: 'grok', model: 'grok-3', baseUrl: null });
    expect(parsed.tools).toEqual([]);
  });

  it('stores a null model and defaults when v1 columns were null or blank', async () => {
    const [s] = await activeSnapshots(ids.personalC);
    const parsed = parseSnapshot(s!.snapshot);
    expect(parsed.model).toBeNull();
    expect(parsed.persona).toMatchObject({ name: 'Cee', suggestedPrompts: [], greeting: null, instructions: null });
    expect(parsed.ui).toEqual({ theme: {}, enabledClientTools: [] });
  });

  it('makes personal users owners and leaves team orgs to the Clerk bridge', async () => {
    const rows = await sql`select m.organization_id, m.role, u.auth_provider, u.auth_subject
      from memberships m join users u on u.id = m.user_id order by u.auth_subject`;
    expect(rows.map((r) => [r.organization_id, r.role, r.auth_provider, r.auth_subject])).toEqual([
      [ids.personalB, 'owner', 'clerk', 'user_b'],
      [ids.personalC, 'owner', 'clerk', 'user_c'],
    ]);
  });

  it('attaches existing keys to production and keeps usage linked', async () => {
    const [key] = await sql`select e.slug from publishable_keys k join environments e on e.id = k.environment_id where k.id = ${ids.token}`;
    expect(key!.slug).toBe('production');
    const [usage] = await sql`select key_id, organization_id, input_tokens from usage_events`;
    expect(usage).toMatchObject({ key_id: ids.token, organization_id: ids.teamOrg, input_tokens: 42 });
  });

  it('records a publish release per environment and one audit row per organization', async () => {
    const [releases] = await sql`select count(*)::int as n from releases where action = 'publish'`;
    expect(releases!.n).toBe(6);
    const audit = await sql`select actor_label, action from audit_events`;
    expect(audit).toHaveLength(3);
    expect(audit.every((a) => a.actor_label === 'system' && a.action === 'organization.migrated_v2')).toBe(true);
  });

  it('rejects updates to versions and audit events', async () => {
    await expect(sql`update assistant_versions set note = 'changed'`).rejects.toThrow(/immutable/);
    await expect(sql`update audit_events set action = 'changed'`).rejects.toThrow(/immutable/);
  });

  it('still lets an organization be deleted with everything it owns', async () => {
    await sql`delete from organizations where id = ${ids.teamOrg}`;
    const [left] = await sql`select
      (select count(*) from assistant_versions where organization_id = ${ids.teamOrg})::int as versions,
      (select count(*) from audit_events where organization_id = ${ids.teamOrg})::int as audit,
      (select count(*) from publishable_keys where organization_id = ${ids.teamOrg})::int as keys`;
    expect(left).toEqual({ versions: 0, audit: 0, keys: 0 });
  });
});
