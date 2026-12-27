/** The guided setup on the Overview page: from an empty organization to a chat on the customer's site. */
import { authorize } from '@aivoy/core';
import type { Db } from '@aivoy/db';
import { getDraft, saveDraft } from './assistant';
import { createKey, listKeys } from './keys';
import type { EnvironmentSlug } from './organizations';
import { promote, publish, releaseStatus } from './releases';
import { ServiceError, type DbOrTx, type ServiceActor } from './types';

type Key = Awaited<ReturnType<typeof listKeys>>[number];

/** An active key that browsers can use from `origin`. A server-to-server key has no origins, so it never matches. */
const browserKey = (keys: Key[], environment: EnvironmentSlug, origin: string) =>
  keys.find((k) => k.environment === environment && !k.key.revokedAt && k.key.allowedOrigins.includes(origin))?.key ?? null;

export async function setupState(db: DbOrTx, actor: ServiceActor, consoleOrigin: string) {
  const [{ draft, environments }, keys] = await Promise.all([releaseStatus(db, actor), listKeys(db, actor)]);
  const env = (slug: EnvironmentSlug) => environments.find((e) => e.slug === slug)!;
  const live = keys.filter((k) => k.environment === 'production' && !k.key.revokedAt);
  // A site needs a key with origins; a server-to-server key alone also counts as live.
  const liveKey = (live.find((k) => k.key.allowedOrigins.length > 0) ?? live[0])?.key ?? null;
  return {
    draft,
    development: env('development'),
    production: env('production'),
    /** For the console's own chat: Development, so it tests what is not live yet. */
    testKey: browserKey(keys, 'development', consoleOrigin),
    liveKey,
    isLive: env('production').version !== null && liveKey !== null,
  };
}
export type SetupState = Awaited<ReturnType<typeof setupState>>;

/** Puts the draft in Development and makes sure the console has a key to chat with it. Safe to repeat. */
export async function previewDraft(db: Db, actor: ServiceActor, consoleOrigin: string): Promise<{ environmentId: string }> {
  const { development, testKey } = await setupState(db, actor, consoleOrigin);
  // Publish first: an editor may do this part even when the key has to wait for someone else.
  const { environmentId } = development.unpublishedChanges ? await publish(db, actor, 'development') : { environmentId: development.id };
  if (!testKey) {
    if (!authorize(actor.role, 'keys.manage')) throw new ServiceError('Saved. To chat with it, ask an owner or admin to open the Playground once and choose Start chatting. That creates the key it needs.', 409);
    await createKey(db, actor, { label: 'Playground', environment: 'development', allowedOrigins: [consoleOrigin], monthlyMessageCap: null });
  }
  return { environmentId };
}

/** Saves what the setup asks about and leaves the rest of the draft alone. */
export async function describeAssistant(db: Db, actor: ServiceActor, fields: { name: string; greeting: string | null; systemPrompt: string | null }): Promise<void> {
  const draft = await getDraft(db, actor.organizationId);
  await saveDraft(db, actor, {
    suggestedPrompts: draft?.suggestedPrompts ?? [],
    providerCredentialId: draft?.providerCredentialId ?? null,
    avatarUrl: draft?.avatarUrl ?? null,
    theme: (draft?.theme as Record<string, unknown> | null) ?? {},
    ...fields,
  });
}

/**
 * Puts the version tested in Development live and makes a key for the site.
 * Safe to repeat: a second click changes nothing.
 */
export async function goLive(db: Db, actor: ServiceActor, siteOrigins: string[], consoleOrigin: string): Promise<{ environmentId: string }> {
  const { development, production } = await setupState(db, actor, consoleOrigin);
  if (!development.versionId) throw new ServiceError('Try the assistant first, then put it on your site.', 409);
  const keys = await listKeys(db, actor);
  const covered = keys.some((k) => k.environment === 'production' && !k.key.revokedAt && siteOrigins.every((o) => k.key.allowedOrigins.includes(o)));
  if (production.versionId !== development.versionId) await promote(db, actor);
  if (!covered) {
    await createKey(db, actor, {
      label: new URL(siteOrigins[0]!).host.slice(0, 60),
      environment: 'production',
      allowedOrigins: [...new Set([...siteOrigins, consoleOrigin])],
      monthlyMessageCap: null,
    });
  }
  return { environmentId: production.id };
}

/**
 * The origins to allow for an address someone typed: `shop.com`,
 * `https://www.shop.com/contact`, `localhost:5173`. A site's `www.` and bare
 * addresses are different origins to a browser, so both are allowed.
 */
export function siteOrigins(input: string): string[] {
  const text = input.trim();
  const local = /^(https?:\/\/)?(localhost|127\.0\.0\.1)(:|\/|$)/i.test(text);
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `${local ? 'http' : 'https'}://${text}`);
  } catch {
    throw new ServiceError('Enter your site’s address, such as https://shop.example.');
  }
  if (!/^https?:$/.test(url.protocol) || (!local && !url.hostname.includes('.'))) throw new ServiceError('Enter your site’s address, such as https://shop.example.');
  const origins = [url.origin];
  const port = url.port ? `:${url.port}` : '';
  if (url.hostname.startsWith('www.')) origins.push(`${url.protocol}//${url.hostname.slice(4)}${port}`);
  else if (/^[^.]*[a-z][^.]*\.[a-z][^.]*$/i.test(url.hostname)) origins.push(`${url.protocol}//www.${url.hostname}${port}`);
  return origins;
}
