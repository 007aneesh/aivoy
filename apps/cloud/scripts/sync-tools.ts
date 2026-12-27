/**
 * Pull the live tool registry from a cas-style host (any aivoy-tooled API)
 * and overwrite the draft's tool rows for a given organization. Keeps the
 * LLM-visible JSON Schema in lockstep with the handler's zod schema —
 * fixes the drift class that bit us when `maxPrice` was missing from the
 * cloud row but present in the cas zod schema.
 *
 * Usage:
 *   pnpm --filter @aivoy/cloud exec tsx scripts/sync-tools.ts \
 *     --organization <organizationId> \
 *     --registry http://localhost:3001/api/v1/aivoy \
 *     --webhook-base http://localhost:3001/api/v1/aivoy/tools
 *
 * Reads the GET /aivoy registry endpoint (must return
 *   { tools: [{ name, description, renderAs, parameters }] })
 * and upserts each tool into the organization's draft, with
 * `webhookUrl = <webhook-base>/<name>`. Publish afterwards for chat to see it.
 */
import { loadConfig, loadEnvFiles } from '@aivoy/config';
import { createContainer } from '@aivoy/container';
import * as svc from '../lib/services';
import { scriptActor } from './script-actor';

interface RemoteTool {
  name: string;
  description: string;
  renderAs?: string | null;
  parameters?: Record<string, unknown>;
}

interface Args {
  organizationId: string;
  registryUrl: string;
  webhookBase: string;
}

function parseArgs(): Args {
  const argv = process.argv.slice(2);
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const organizationId = get('--organization') ?? get('--tenant') ?? process.env.SYNC_ORGANIZATION_ID ?? process.env.SYNC_TENANT_ID;
  const registryUrl =
    get('--registry') ?? process.env.SYNC_REGISTRY_URL ?? 'http://localhost:3001/api/v1/aivoy';
  const webhookBase =
    get('--webhook-base') ??
    process.env.SYNC_WEBHOOK_BASE ??
    `${registryUrl.replace(/\/$/, '')}/tools`;
  if (!organizationId) {
    console.error('Missing --organization <organizationId>. Pass via flag or SYNC_ORGANIZATION_ID env var.');
    process.exit(1);
  }
  return { organizationId, registryUrl, webhookBase };
}

async function main() {
  const { organizationId, registryUrl, webhookBase } = parseArgs();

  const res = await fetch(registryUrl, { headers: { Accept: 'application/json' } });
  if (!res.ok) {
    console.error(`registry fetch failed: ${res.status} ${await res.text()}`);
    process.exit(1);
  }
  const body = (await res.json()) as { tools?: RemoteTool[] };
  const remote = body.tools ?? [];
  if (remote.length === 0) {
    console.error('registry returned no tools; nothing to sync');
    process.exit(1);
  }

  loadEnvFiles();
  const container = createContainer<'full'>(loadConfig(), { role: 'cli' });
  const { db } = container;
  // Refuses an unknown organization instead of silently doing nothing.
  const actor = await scriptActor(db, organizationId, 'sync-tools');
  const existingByName = new Map((await svc.listTools(db, organizationId)).map((t) => [t.name, t]));
  const summary: { upserted: string[]; orphaned: string[] } = { upserted: [], orphaned: [] };

  for (const t of remote) {
    const fields = {
      name: t.name,
      description: t.description ?? '',
      inputSchema: t.parameters ?? { type: 'object', properties: {} },
      renderAs: t.renderAs ?? null,
      webhookUrl: `${webhookBase.replace(/\/$/, '')}/${encodeURIComponent(t.name)}`,
      enabled: true,
    };
    const prior = existingByName.get(t.name);
    if (prior) await svc.updateTool(db, actor, prior.id, fields, { allowPrivate: container.config.runtime.webhookAllowPrivate });
    else await svc.createTool(db, actor, fields, { allowPrivate: container.config.runtime.webhookAllowPrivate });
    summary.upserted.push(t.name);
    existingByName.delete(t.name);
  }

  // Left over: on the draft but no longer in the remote registry. Flagged, not
  // deleted; the operator decides.
  summary.orphaned = [...existingByName.keys()];

  console.log(JSON.stringify({ ok: true, organizationId, ...summary, next: 'Publish the draft for chat to use these tools.' }, null, 2));
  await container.stop();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
