/**
 * Runs once when the Next.js server boots. Starting the container here
 * validates configuration before the first request and starts tracing.
 * Invalid config stops the server with every problem listed.
 *
 * The Node-only setup lives in instrumentation-node.ts so the edge bundle
 * (middleware) never includes the database driver or the OpenTelemetry SDK.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    await import('./instrumentation-node');
  }
}
