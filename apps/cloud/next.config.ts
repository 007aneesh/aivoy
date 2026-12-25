import { resolve } from 'node:path';
import type { NextConfig } from 'next';
import { findRepoRoot, loadEnvFiles } from '@aivoy/config';

// The repo-root .env is the single source of configuration for every app.
// Next.js has already loaded apps/cloud/.env* (those win, for compatibility).
const repoRoot = findRepoRoot(process.cwd()) ?? resolve(process.cwd(), '../..');
loadEnvFiles(repoRoot);

const nextConfig: NextConfig = {
  // Workspace packages ship TypeScript source.
  transpilePackages: ['@aivoy/bus', '@aivoy/config', '@aivoy/core', '@aivoy/db', '@aivoy/container', '@aivoy/knowledge', '@aivoy/llm', '@aivoy/net', '@aivoy/observability', '@aivoy/runtime-core', '@aivoy/secrets'],
  // The job queue client. Both are dependencies of this app too, because Next.js loads external packages from here.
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
  // Docker builds set NEXT_OUTPUT=standalone. Vercel uses its own output.
  output: process.env.NEXT_OUTPUT === 'standalone' ? 'standalone' : undefined,
  outputFileTracingRoot: repoRoot,
  outputFileTracingIncludes: {
    '/embed/standalone.js': ['../../packages/aivoy/dist/standalone.global.js'],
  },
};

export default nextConfig;
