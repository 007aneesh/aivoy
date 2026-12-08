import { randomBytes } from 'node:crypto';
import { KEY_BYTES, open, seal } from './aead';
import { SecretsError, type KeyProvider } from './provider';

const ENVELOPE_VERSION = 2;

/**
 * A stored secret, as the credential row holds it. Legacy v1 rows have
 * `wrappedKey`, `keyProvider` and `keyId` set to null and a ciphertext sealed
 * directly with the master key.
 */
export interface SealedSecret {
  ciphertext: string;
  wrappedKey: string | null;
  keyProvider: string | null;
  keyId: string | null;
}

/**
 * Encrypts `plaintext` with a fresh 32-byte data key, then wraps the data key
 * with the provider. `aad` binds the ciphertext to its owner (for example the
 * organization id), so a value copied to another row does not decrypt.
 */
export async function encryptSecret(provider: KeyProvider, plaintext: string, aad?: string): Promise<SealedSecret> {
  const dataKey = randomBytes(KEY_BYTES);
  try {
    const body = seal(dataKey, Buffer.from(plaintext, 'utf8'), aad);
    const { wrapped, keyId } = await provider.wrap(dataKey);
    return {
      ciphertext: Buffer.concat([Buffer.from([ENVELOPE_VERSION]), body]).toString('base64'),
      wrappedKey: wrapped,
      keyProvider: provider.name,
      keyId,
    };
  } finally {
    dataKey.fill(0);
  }
}

export function isLegacy(sealed: SealedSecret): boolean {
  return sealed.wrappedKey === null;
}

/** Decrypts an envelope secret, or a legacy v1 secret when the provider supports it. */
export async function decryptSecret(provider: KeyProvider, sealed: SealedSecret, aad?: string): Promise<string> {
  if (isLegacy(sealed)) {
    if (!provider.openLegacy) {
      throw new SecretsError('decrypt_failed', `Key provider ${provider.name} cannot read legacy secrets. Run \`aivoy secrets rewrap\` with the local provider first.`);
    }
    return provider.openLegacy(sealed.ciphertext).toString('utf8');
  }
  if (sealed.keyProvider !== provider.name || !sealed.keyId) {
    throw new SecretsError('unknown_key', `Secret was sealed by key provider ${sealed.keyProvider}, but ${provider.name} is configured.`);
  }
  const buf = Buffer.from(sealed.ciphertext, 'base64');
  if (buf.length === 0 || buf[0] !== ENVELOPE_VERSION) {
    throw new SecretsError('decrypt_failed', 'Unrecognized secret format.');
  }
  const dataKey = await provider.unwrap(sealed.wrappedKey!, sealed.keyId);
  try {
    return open(dataKey, buf.subarray(1), aad).toString('utf8');
  } catch {
    throw new SecretsError('decrypt_failed', 'Secret does not decrypt: wrong owner or tampered value.');
  } finally {
    dataKey.fill(0);
  }
}

/** True when the secret is legacy or wrapped with a key other than the current one. */
export function needsRewrap(provider: KeyProvider, sealed: SealedSecret): boolean {
  return isLegacy(sealed) || sealed.keyProvider !== provider.name || sealed.keyId !== provider.currentKeyId();
}

/**
 * Brings a secret up to the current key. Envelope secrets keep their
 * ciphertext and only get their data key rewrapped. Legacy secrets are
 * decrypted and sealed as envelopes. Returns null when nothing changes.
 */
export async function rewrapSecret(provider: KeyProvider, sealed: SealedSecret, aad?: string): Promise<SealedSecret | null> {
  if (!needsRewrap(provider, sealed)) return null;
  if (isLegacy(sealed)) {
    return encryptSecret(provider, await decryptSecret(provider, sealed), aad);
  }
  if (sealed.keyProvider !== provider.name) {
    throw new SecretsError('unknown_key', `Cannot rewrap a secret from key provider ${sealed.keyProvider} with ${provider.name}.`);
  }
  const dataKey = await provider.unwrap(sealed.wrappedKey!, sealed.keyId!);
  try {
    const { wrapped, keyId } = await provider.wrap(dataKey);
    return { ciphertext: sealed.ciphertext, wrappedKey: wrapped, keyProvider: provider.name, keyId };
  } finally {
    dataKey.fill(0);
  }
}
