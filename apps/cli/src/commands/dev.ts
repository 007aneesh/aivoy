import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isLocalDatabaseUrl, loadConfig, loadEnvFiles } from '@aivoy/config';
import { dockerRunning, run, runForeground } from '../exec';
import type { Output } from '../ui';
import { init } from './init';
import { migrate } from './migrate';

export interface DevOptions {
  root: string;
  out: Output;
  docker?: boolean;
}

/**
 * One command for local development: makes sure .env exists, validates
 * config, starts Postgres, applies migrations, then runs the widget build
 * in watch mode, the chat runtime, the worker and the console through Turborepo.
 */
export async function dev({ root, out, docker = true }: DevOptions): Promise<number> {
  if (!existsSync(join(root, '.env'))) {
    out.status('info', 'no .env yet, running init');
    init({ root, out });
    loadEnvFiles(root);
  }

  // Throws ConfigError with every problem listed; index.ts prints it.
  const config = loadConfig();

  if (docker && isLocalDatabaseUrl(config.database.url)) {
    if (!dockerRunning(root)) {
      out.status('fail', 'Docker is not running', 'start Docker, or run with --no-docker against your own Postgres');
      return 1;
    }
    out.status('info', 'starting Postgres (docker compose)');
    if (run('docker', ['compose', 'up', '-d', '--wait', 'postgres'], { cwd: root }) !== 0) {
      out.status('fail', 'docker compose failed');
      return 1;
    }
  }

  const migrated = await migrate({ out });
  if (migrated !== 0) return migrated;

  out.status('info', `console on ${config.app.publicUrl}`);
  out.status('info', `chat runtime on ${config.runtime.url} (${config.redis ? 'Redis' : 'Postgres'} event bus)`);
  return runForeground('pnpm', ['exec', 'turbo', 'run', 'dev', '--filter=@aivoy/cloud', '--filter=@aivoy/runtime', '--filter=@aivoy/worker', '--filter=aivoy'], root);
}
