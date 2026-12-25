import { describe, expect, it } from 'vitest';
import { clientIp } from './http';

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
