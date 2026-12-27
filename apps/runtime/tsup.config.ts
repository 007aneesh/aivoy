import { defineConfig } from 'tsup';

// One self-contained file for the Docker image, like the CLI. Unlike the CLI,
// the runtime traces, so the OpenTelemetry SDK is bundled too.
export default defineConfig({
  entry: { runtime: 'src/main.ts' },
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  outExtension: () => ({ js: '.mjs' }),
  clean: true,
  splitting: false,
  noExternal: [/.*/],
  banner: {
    js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
  },
});
