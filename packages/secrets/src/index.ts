export { LocalKeyProvider, SecretsError, localKeyId, type KeyProvider, type LocalKeyProviderOptions } from './provider';
export { decryptSecret, encryptSecret, isLegacy, needsRewrap, rewrapSecret, type SealedSecret } from './envelope';
export { credentialAad, generateIdentityKey, identityKeyAad, rewrapAll, rewrapStatus, type RewrapReport, type StoredSecret } from './rewrap';
export { openWebhookSecret, sealWebhookSecret, sealedWebhookSecret, webhookSecretAad, webhookSecretColumns, type WebhookSecretColumns } from './webhook';

import { LocalKeyProvider, type KeyProvider } from './provider';

/** Builds the configured key provider. Only `local` exists today. */
export function createKeyProvider(config: {
  provider: 'local';
  masterKey: string;
  previousMasterKeys?: readonly string[];
}): KeyProvider {
  return new LocalKeyProvider({ masterKey: config.masterKey, previousMasterKeys: config.previousMasterKeys });
}
