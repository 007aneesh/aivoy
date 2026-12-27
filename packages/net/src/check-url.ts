import { BlockList, isIP } from 'node:net';
import { PermanentError } from './errors';

/**
 * Addresses that are not the public internet: a crawler inside the network
 * must not read them for a user (SSRF). From the IANA special-purpose
 * registries.
 */
const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(net, prefix, 'ipv4');

/** Within 2000::/3, the ranges that are reserved or that embed an IPv4 address (Teredo, 6to4). */
const blocked6 = new BlockList();
for (const [net, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) blocked6.addSubnet(net, prefix, 'ipv6');
const global6 = new BlockList();
global6.addSubnet('2000::', 3, 'ipv6');

export function isPublicAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '');
  const family = isIP(bare);
  if (family === 4) return !blocked.check(bare, 'ipv4');
  // Everything outside global unicast is refused, including IPv4-mapped (::ffff:127.0.0.1) and NAT64 forms.
  if (family === 6) return global6.check(bare, 'ipv6') && !blocked6.check(bare, 'ipv6');
  return false;
}

export class BlockedAddressError extends PermanentError {
  constructor(host: string) {
    super(`${host} is a private or reserved address, which aivoy does not fetch.`);
  }
}

/** Checks scheme, port and a literal address. Names are checked when they resolve. `anyPort` is for addresses that are called, not crawled. */
export function checkUrl(input: string | URL, allowPrivate = false, anyPort = false): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new PermanentError('This is not a valid address.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new PermanentError('Only http and https addresses can be fetched.');
  if (url.username || url.password) throw new PermanentError('Addresses with a user name or password are not supported.');
  if (allowPrivate) return url;
  // `URL` drops the scheme's default port, so anything left is another port.
  if (!anyPort && url.port && url.port !== '80' && url.port !== '443') throw new PermanentError('Only ports 80 and 443 can be fetched.');
  // `URL` normalises forms like 0x7f.1 and 2130706433 to dotted IPv4 first.
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !isPublicAddress(host)) throw new BlockedAddressError(host);
  return url;
}
