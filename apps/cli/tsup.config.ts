import { defineConfig } from 'tsup';

// One self-contained file for the Docker image. Workspace packages and their
// dependencies are bundled; the OpenTelemetry SDK stays external because the
// CLI never starts tracing.
export default defineConfig({
  entry: { aivoy: 'src/index.ts' },
  format: ['esm'],
  platform: 'node',
  target: 'node20',
  outExtension: () => ({ js: '.mjs' }),
  clean: true,
  splitting: false,
  noExternal: [/.*/],
  // `pg-native` is an optional driver that `pg` looks for and does without.
  external: ['pg-native', /^@opentelemetry\/(sdk-node|exporter-trace-otlp-http|sdk-trace-base|resources|semantic-conventions)/],
  banner: {
    js: "#!/usr/bin/env node\nimport { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
  },
});
