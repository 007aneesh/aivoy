import { decryptSecret, encryptSecret, type SealedSecret } from './envelope';
import type { KeyProvider } from './provider';

/**
 * How an `organizations` row holds its webhook signing secret. Without a
 * wrapped key, `webhookSigningSecret` is the readable secret of a row from
 * before it was encrypted.
 */
export interface WebhookSecretColumns {
  webhookSigningSecret: string;
  webhookWrappedKey: string | null;
  webhookKeyProvider: string | null;
  webhookKeyId: string | null;
}

/** Binds each webhook secret to its organization, so a value copied to another row does not decrypt. */
export function webhookSecretAad(organizationId: string): string {
  return `webhook:${organizationId}`;
}

export function sealedWebhookSecret(row: WebhookSecretColumns): SealedSecret {
  return { ciphertext: row.webhookSigningSecret, wrappedKey: row.webhookWrappedKey, keyProvider: row.webhookKeyProvider, keyId: row.webhookKeyId };
}

export function webhookSecretColumns(sealed: SealedSecret): WebhookSecretColumns {
  return { webhookSigningSecret: sealed.ciphertext, webhookWrappedKey: sealed.wrappedKey, webhookKeyProvider: sealed.keyProvider, webhookKeyId: sealed.keyId };
}

/** Encrypts a webhook secret into the columns to store. */
export async function sealWebhookSecret(keys: KeyProvider, organizationId: string, secret: string): Promise<WebhookSecretColumns> {
  return webhookSecretColumns(await encryptSecret(keys, secret, webhookSecretAad(organizationId)));
}

/** The secret itself, whether or not the row is encrypted yet. */
export async function openWebhookSecret(keys: KeyProvider, organization: WebhookSecretColumns & { id: string }): Promise<string> {
  if (organization.webhookWrappedKey === null) return organization.webhookSigningSecret;
  return decryptSecret(keys, sealedWebhookSecret(organization), webhookSecretAad(organization.id));
}
