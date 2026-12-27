import { resolve } from 'node:path';
import type { NextConfig } from 'next';
import { findRepoRoot, loadEnvFiles } from '@aivoy/config';

// The repo-root .env is the single source of configuration for every app.
// Next.js has already loaded apps/cloud/.env* (those win, for compatibility).
const repoRoot = findRepoRoot(process.cwd()) ?? resolve(process.cwd(), '../..');
loadEnvFiles(repoRoot);

const nextConfig: NextConfig = {
  // Workspace packages ship TypeScript source.
  transpilePackages: ['@aivoy/auth', '@aivoy/bus', '@aivoy/config', '@aivoy/core', '@aivoy/db', '@aivoy/container', '@aivoy/knowledge', '@aivoy/llm', '@aivoy/net', '@aivoy/observability', '@aivoy/runtime-core', '@aivoy/secrets'],
  // The job queue and sign-in's database clients. Both are dependencies of this app too, because Next.js loads external packages from here.
  serverExternalPackages: ['pg-boss', 'pg'],
  experimental: {
    // Knowledge uploads are up to 20 MB (MAX_BLOB_BYTES), plus the form around them.
    serverActions: { bodySizeLimit: '21mb' },
    middlewareClientMaxBodySize: '21mb',
  },
  // The OpenTelemetry SDK is reached only from instrumentation-node.ts and
  // loaded only when tracing is on. Its optional auto-instrumentation uses
  // dynamic requires that webpack warns about; aivoy does not use them.
  webpack(config) {
    config.ignoreWarnings = [...(config.ignoreWarnings ?? []), { module: /require-in-the-middle|@opentelemetry\/instrumentation/ }];
    return config;
  },
  // A site that shows the console in a hidden frame could make a signed-in
  // member click things there. /embed is the widget, which other sites load.
  headers: async () => [
    { source: '/:path*', headers: [{ key: 'X-Content-Type-Options', value: 'nosniff' }] },
    {
      source: '/((?!embed/).*)',
      headers: [
        { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
        { key: 'X-Frame-Options', value: 'DENY' },
        { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
      ],
    },
  ],
  // Docker builds set NEXT_OUTPUT=standalone. Vercel uses its own output.
  output: process.env.NEXT_OUTPUT === 'standalone' ? 'standalone' : undefined,
  outputFileTracingRoot: repoRoot,
  outputFileTracingIncludes: {
    '/embed/standalone.js': ['../../packages/aivoy/dist/standalone.global.js'],
  },
};

export default nextConfig;
