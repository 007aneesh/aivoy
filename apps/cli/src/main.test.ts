import { describe, expect, it, vi } from 'vitest';
import { main } from './index';

describe('main', () => {
  it('prints help and exits 0 with --help, 64 with no command', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    expect(await main(['--help'])).toBe(0);
    expect(await main([])).toBe(64);
    expect(String(write.mock.calls[0]![0])).toContain('Usage: aivoy <command>');
    write.mockRestore();
  });

  it('exits 64 on an unknown command', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    expect(await main(['nope'])).toBe(64);
    write.mockRestore();
  });

  it('exits 2 and lists issues when config is invalid', async () => {
    const saved = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'mysql://nope';
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      expect(await main(['migrate'])).toBe(2);
      expect(write.mock.calls.map((c) => String(c[0])).join('')).toContain('postgres://');
    } finally {
      write.mockRestore();
      if (saved === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = saved;
    }
  });
});
