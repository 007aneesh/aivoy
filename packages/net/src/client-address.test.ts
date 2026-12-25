import { describe, expect, it } from 'vitest';
import { ClientAddressSigner, clientIp } from './client-address';

describe('clientIp', () => {
  it('ignores X-Forwarded-For unless proxies are trusted', () => {
    expect(clientIp('6.6.6.6', '10.0.0.1', 0)).toBe('10.0.0.1');
  });

  it('takes the entry the outermost trusted proxy appended, so a forged prefix does not count', () => {
    expect(clientIp('203.0.113.7', '10.0.0.1', 1)).toBe('203.0.113.7');
    expect(clientIp('6.6.6.6, 203.0.113.7', '10.0.0.1', 1)).toBe('203.0.113.7');
    expect(clientIp('6.6.6.6, 203.0.113.7, 10.0.0.2', '10.0.0.1', 2)).toBe('203.0.113.7');
  });

  it('falls back to the socket when the header has fewer hops than trusted proxies', () => {
    expect(clientIp('203.0.113.7', '10.0.0.1', 2)).toBe('10.0.0.1');
    expect(clientIp(null, null, 1)).toBeNull();
  });
});

describe('ClientAddressSigner', () => {
  const key = (n: number) => Buffer.alloc(32, n).toString('base64');
  const T = 1_800_000_000_000;
  const at = (now: number, n = 1, previous: string[] = []) => new ClientAddressSigner(key(n), previous, () => now);

  it.each(['203.0.113.7', '2001:db8::7'])('carries %s from the console to the runtime', (ip) => {
    expect(at(T + 2_000).verify(at(T).sign(ip)!)).toBe(ip);
  });

  it('signs nothing that is not an address', () => {
    for (const bad of ['unknown', '', '1.2.3.4:80', '1.2.3.4, 5.6.7.8']) expect(at(T).sign(bad)).toBeNull();
  });

  it('refuses a changed address, a changed time, another key and nonsense', () => {
    const good = at(T).sign('203.0.113.7')!;
    expect(at(T).verify(good.replace('203.0.113.7', '203.0.113.8'))).toBeNull();
    expect(at(T).verify(good.replace('1800000000', '1800000001'))).toBeNull();
    expect(at(T, 2).verify(good)).toBeNull();
    for (const bad of ['', '203.0.113.7', good.slice(0, -1), `${good}0`, good.replace(/.$/, 'é')]) expect(at(T).verify(bad)).toBeNull();
  });

  it('stops accepting a header after five minutes, and allows for clocks that differ', () => {
    const good = at(T).sign('203.0.113.7')!;
    expect(at(T + 299_000).verify(good)).toBe('203.0.113.7');
    expect(at(T - 299_000).verify(good)).toBe('203.0.113.7');
    expect(at(T + 301_000).verify(good)).toBeNull();
    expect(at(T - 301_000).verify(good)).toBeNull();
  });

  it('accepts the previous master key while keys are rotated', () => {
    expect(at(T, 2, [key(1)]).verify(at(T, 1).sign('203.0.113.7')!)).toBe('203.0.113.7');
  });
});
