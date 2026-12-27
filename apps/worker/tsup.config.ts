import { defineConfig } from 'tsup';

// Self-contained files for the Docker image, like the runtime. `parse-thread`
// is separate because it runs in its own thread, without secrets.
export default defineConfig({
  entry: { worker: 'src/main.ts', 'parse-thread': '../../packages/knowledge/src/parse-thread.ts' },
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  outExtension: () => ({ js: '.mjs' }),
  clean: true,
  splitting: false,
  noExternal: [/.*/],
  // Optional native driver that `pg` looks for and does without.
  external: ['pg-native'],
  banner: {
    js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
  },
});
