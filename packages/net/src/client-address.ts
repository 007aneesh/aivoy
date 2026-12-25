import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

/**
 * The client address for rate limits. With `trustProxy` 0 it is the socket's
 * peer and `X-Forwarded-For` is ignored, because a client can write that
 * header itself. With N trusted proxies it is the entry the outermost proxy
 * appended: N places from the right.
 */
export function clientIp(forwardedFor: string | null | undefined, socketAddress: string | null | undefined, trustProxy: number): string | null {
  if (trustProxy > 0 && forwardedFor) {
    const hops = forwardedFor.split(',').map((h) => h.trim()).filter(Boolean);
    const ip = hops[hops.length - trustProxy];
    if (ip) return ip;
  }
  return socketAddress ?? null;
}

export const CLIENT_ADDRESS_HEADER = 'x-aivoy-client-address';
/** Room for clocks that differ and for a runtime that is waking up. */
const MAX_AGE_SECONDS = 300;

/**
 * Carries a visitor's address from the console to the runtime. The runtime
 * is public too, so it believes the header only when it is signed: HMAC with
 * a key derived from the master key by HKDF, which both services already have.
 * Format: `<unix seconds>.<hex signature>.<address>`.
 */
export class ClientAddressSigner {
  private readonly keys: Buffer[];

  constructor(
    masterKeyBase64: string,
    previousMasterKeys: readonly string[] = [],
    private readonly now: () => number = Date.now,
  ) {
    this.keys = [masterKeyBase64, ...previousMasterKeys].map((k) => Buffer.from(hkdfSync('sha256', Buffer.from(k, 'base64'), Buffer.from('aivoy'), Buffer.from('aivoy-client-address-v1'), 32)));
  }

  /** Null when `address` is not an IP address. */
  sign(address: string): string | null {
    if (!isIP(address)) return null;
    const time = Math.floor(this.now() / 1000);
    return `${time}.${this.mac(this.keys[0]!, time, address).toString('hex')}.${address}`;
  }

  /** The address, or null when the header is not ours or too old. */
  verify(header: string): string | null {
    const [, time, signature, address] = /^(\d{1,12})\.([0-9a-f]{64})\.(\S+)$/.exec(header) ?? [];
    if (!time || !signature || !address || !isIP(address)) return null;
    if (Math.abs(this.now() / 1000 - Number(time)) > MAX_AGE_SECONDS) return null;
    const given = Buffer.from(signature, 'hex');
    return this.keys.some((key) => timingSafeEqual(this.mac(key, Number(time), address), given)) ? address : null;
  }

  private mac(key: Buffer, time: number, address: string): Buffer {
    return createHmac('sha256', key).update(`${time}.${address}`).digest();
  }
}
