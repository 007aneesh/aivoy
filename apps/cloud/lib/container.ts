import { loadConfig, loadEnvFiles } from '@aivoy/config';
import { createContainer, type Container, type CreateContainerOptions } from '@aivoy/container';

/**
 * The console's one container. Created on first use and kept on `globalThis`
 * so Next.js dev reloads reuse the same pool. `instrumentation.ts` starts it
 * at server boot, which validates config and fails fast.
 */
const holder = globalThis as unknown as { __aivoyContainer?: Container };

export function getContainer(opts: Pick<CreateContainerOptions, 'startTelemetry'> = {}): Container {
  if (!holder.__aivoyContainer) {
    loadEnvFiles();
    holder.__aivoyContainer = createContainer(loadConfig(), { role: 'console', ...opts });
  }
  return holder.__aivoyContainer;
}
