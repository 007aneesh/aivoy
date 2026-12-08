import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { alias: { '@': fileURLToPath(new URL('.', import.meta.url)) } },
  test: {
    include: ['**/*.test.ts'],
    exclude: ['node_modules', '.next'],
    // Integration tests create a database and run every migration. Under a
    // parallel `turbo run test` that takes longer than the 5s/10s defaults.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
