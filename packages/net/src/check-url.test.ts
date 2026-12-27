import { describe, expect, it } from 'vitest';
import { checkUrl, isPublicAddress } from './check-url';

describe('addresses', () => {
  it.each(['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '64:ff9b::a9fe:a9fe', '2002:7f00:1::', '2001:db8::1', 'ff02::1', 'nonsense'])('refuses %s', (a) => {
    expect(isPublicAddress(a)).toBe(false);
  });
  it.each(['93.184.216.34', '8.8.8.8', '172.32.0.1', '2606:4700:4700::1111'])('allows %s', (a) => {
    expect(isPublicAddress(a)).toBe(true);
  });
  it.each(['http://127.0.0.1/', 'http://2130706433/', 'http://0x7f.1/', 'http://0177.0.0.1/', 'http://[::1]/', 'http://[::ffff:169.254.169.254]/', 'http://example.com:6379/', 'file:///etc/passwd', 'gopher://example.com/', 'http://user:pass@example.com/', 'not a url'])('refuses %s', (u) => {
    expect(() => checkUrl(u)).toThrow();
  });
  it('allows an ordinary site, also on the other well-known port', () => {
    expect(checkUrl('https://example.com/docs').hostname).toBe('example.com');
    expect(checkUrl('http://example.com:443/').port).toBe('443');
  });
  it('allows other ports only where the caller says so, and still no private address', () => {
    expect(() => checkUrl('https://api.example.com:8443/hook')).toThrow('Only ports 80 and 443');
    expect(checkUrl('https://api.example.com:8443/hook', false, true).port).toBe('8443');
    expect(() => checkUrl('http://10.0.0.5:8443/', false, true)).toThrow('private or reserved');
  });
});
