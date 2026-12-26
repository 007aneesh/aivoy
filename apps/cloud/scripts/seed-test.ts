/**
 * Seeds a provider credential, a tool and a Development key for the first
 * organization, then publishes the draft to Development, so you can curl
 * /embed/v1/chat without the console.
 *
 * Usage:
 *   pnpm --filter @aivoy/cloud exec tsx scripts/seed-test.ts <provider-api-key>
 *
 * Provider/model are configurable via env: SEED_PROVIDER (default grok),
 * SEED_MODEL (default grok-3-mini), SEED_BASE_URL, SEED_ORIGIN, SEED_WEBHOOK,
 * SEED_ORGANIZATION_ID.
 */
import { loadConfig, loadEnvFiles } from '@aivoy/config';
import { createContainer } from '@aivoy/container';
import { openWebhookSecret } from '@aivoy/secrets';
import * as svc from '../lib/services';
import { scriptActor } from './script-actor';

async function main() {
  const apiKey = process.argv[2];
  if (!apiKey) {
    console.error('Usage: tsx scripts/seed-test.ts <provider-api-key>');
    process.exit(1);
  }
  loadEnvFiles();
  const container = createContainer<'full'>(loadConfig(), { role: 'cli' });
  const { db, keys } = container;

  const provider = (process.env.SEED_PROVIDER ?? 'grok') as svc.ProviderName;
  const model = process.env.SEED_MODEL ?? defaultModel(provider);
  const baseUrl = process.env.SEED_BASE_URL ?? null;
  const allowedOrigin = process.env.SEED_ORIGIN ?? 'http://localhost:5173';
  const webhookUrl = process.env.SEED_WEBHOOK ?? 'http://localhost:4111/tools/searchListings';

  const actor = await scriptActor(db, process.env.SEED_ORGANIZATION_ID, 'seed-test');
  const credentialId = await svc.createCredential(db, keys, actor, { provider, label: `${provider} (seeded)`, apiKey, model, baseUrl });
  await svc.saveDraft(db, actor, {
    name: 'Aivoy',
    greeting: "Hi! I'm Aivoy. How can I help today?",
    systemPrompt: null,
    suggestedPrompts: ['Show stays in Paris', 'Book me a hotel'],
    providerCredentialId: credentialId,
    avatarUrl: null,
    theme: {},
  });
  const existing = (await svc.listTools(db, actor.organizationId)).find((t) => t.name === 'searchListings');
  const tool = {
    name: 'searchListings',
    description: 'Search travel stays by city and number of guests',
    webhookUrl,
    inputSchema: {
      type: 'object',
      properties: {
        city: { type: 'string', description: 'Destination city' },
        guests: { type: 'number', description: 'Number of guests' },
      },
      required: ['city', 'guests'],
    },
    renderAs: 'listingCards',
    enabled: true,
  };
  if (existing) await svc.updateTool(db, actor, existing.id, tool, { allowPrivate: container.config.runtime.webhookAllowPrivate });
  else await svc.createTool(db, actor, tool, { allowPrivate: container.config.runtime.webhookAllowPrivate });

  const { version } = await svc.publish(db, actor, 'development', 'Seeded by scripts/seed-test.ts');
  const { publicToken } = await svc.createKey(db, actor, { label: 'seeded', environment: 'development', allowedOrigins: [allowedOrigin], monthlyMessageCap: null });
  const signingSecret = await openWebhookSecret(keys, await svc.getOrganization(db, actor));

  console.log('Seeded successfully:');
  console.log('  organizationId  :', actor.organizationId);
  console.log('  provider/model  :', provider, '/', model);
  console.log('  published       : development, version', version);
  console.log('  webhook         :', webhookUrl);
  console.log('  signingSecret   :', signingSecret, '(set as AIVOY_WEBHOOK_SECRET)');
  console.log('  allowedOrigin   :', allowedOrigin);
  console.log('');
  console.log('  PUBLISHABLE KEY :', publicToken);
  console.log('');
  console.log('  Test:');
  console.log(`    curl -N -X POST http://localhost:3030/embed/v1/chat \\`);
  console.log(`      -H "Authorization: Bearer ${publicToken}" \\`);
  console.log(`      -H "Origin: ${allowedOrigin}" \\`);
  console.log(`      -H "Content-Type: application/json" \\`);
  console.log(`      -d '{"messages":[{"role":"user","content":"hi"}]}'`);

  await container.stop();
}

function defaultModel(p: string): string {
  switch (p) {
    case 'openai':
      return 'gpt-4o-mini';
    case 'anthropic':
      return 'claude-sonnet-4-6';
    case 'gemini':
      return 'gemini-3.6-flash';
    case 'grok':
      return 'grok-3-mini';
    default:
      return '';
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
