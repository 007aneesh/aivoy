import { createHash } from 'node:crypto';
import { KEY_BYTES, open, seal } from './aead';

/** Why a secrets operation failed. Never carries key material or plaintext. */
export class SecretsError extends Error {
  readonly code: 'unknown_key' | 'decrypt_failed' | 'invalid_key';
  constructor(code: SecretsError['code'], message: string) {
    super(message);
    this.name = 'SecretsError';
    this.code = code;
  }
}

/**
 * Port for wrapping data keys with a key-encryption key (KEK). The local
 * provider holds the KEK in memory; KMS and Vault providers keep it remote
 * and only ever see data keys.
 */
export interface KeyProvider {
  /** Stored with each credential as `key_provider`. */
  readonly name: string;
  /** Id of the KEK new data keys are wrapped with. */
  currentKeyId(): string;
  wrap(dataKey: Buffer): Promise<{ wrapped: string; keyId: string }>;
  unwrap(wrapped: string, keyId: string): Promise<Buffer>;
  /**
   * Decrypts a v1 value sealed directly with a master key (no data key).
   * Only the local provider can do this; others return undefined.
   */
  openLegacy?(sealed: string): Buffer;
}

const LEGACY_VERSION = 1;

function decodeKey(base64: string, label: string): Buffer {
  const key = Buffer.from(base64, 'base64');
  if (key.length !== KEY_BYTES) {
    throw new SecretsError('invalid_key', `${label} must decode from base64 to exactly ${KEY_BYTES} bytes`);
  }
  return key;
}

/** Short, non-reversible id for a KEK: `local-` + 12 hex chars of SHA-256. */
export function localKeyId(key: Buffer): string {
  return `local-${createHash('sha256').update('aivoy-kek-id:').update(key).digest('hex').slice(0, 12)}`;
}

export interface LocalKeyProviderOptions {
  /** `AIVOY_MASTER_KEY`, base64 of 32 bytes. */
  masterKey: string;
  /** `AIVOY_MASTER_KEYS_PREVIOUS`, still accepted for unwrap and legacy decrypt. */
  previousMasterKeys?: readonly string[];
}

/** Uses `AIVOY_MASTER_KEY` as the KEK. Previous keys stay readable during rotation. */
export class LocalKeyProvider implements KeyProvider {
  readonly name = 'local';
  private readonly current: { id: string; key: Buffer };
  private readonly keys: Map<string, Buffer>;

  constructor(opts: LocalKeyProviderOptions) {
    const key = decodeKey(opts.masterKey, 'AIVOY_MASTER_KEY');
    this.current = { id: localKeyId(key), key };
    this.keys = new Map([[this.current.id, key]]);
    for (const [i, prev] of (opts.previousMasterKeys ?? []).entries()) {
      const k = decodeKey(prev, `AIVOY_MASTER_KEYS_PREVIOUS[${i}]`);
      const id = localKeyId(k);
      if (!this.keys.has(id)) this.keys.set(id, k);
    }
  }

  currentKeyId(): string {
    return this.current.id;
  }

  /** Ids of every KEK this provider can unwrap with, current first. */
  knownKeyIds(): string[] {
    return [...this.keys.keys()];
  }

  async wrap(dataKey: Buffer): Promise<{ wrapped: string; keyId: string }> {
    return { wrapped: seal(this.current.key, dataKey, this.current.id).toString('base64'), keyId: this.current.id };
  }

  async unwrap(wrapped: string, keyId: string): Promise<Buffer> {
    const key = this.keys.get(keyId);
    if (!key) {
      throw new SecretsError(
        'unknown_key',
        `Data key is wrapped with master key ${keyId}, which is neither AIVOY_MASTER_KEY nor in AIVOY_MASTER_KEYS_PREVIOUS.`,
      );
    }
    try {
      return open(key, Buffer.from(wrapped, 'base64'), keyId);
    } catch {
      throw new SecretsError('decrypt_failed', `Could not unwrap data key with master key ${keyId}.`);
    }
  }

  openLegacy(sealed: string): Buffer {
    const buf = Buffer.from(sealed, 'base64');
    if (buf.length === 0 || buf[0] !== LEGACY_VERSION) {
      throw new SecretsError('decrypt_failed', 'Unrecognized legacy secret format.');
    }
    for (const key of this.keys.values()) {
      try {
        return open(key, buf.subarray(1));
      } catch {
        // try the next key
      }
    }
    throw new SecretsError('decrypt_failed', 'No configured master key decrypts this legacy secret.');
  }
}
