import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dockerRunning } from '../exec';
import type { Output } from '../ui';

export interface InitOptions {
  root: string;
  force?: boolean;
  out: Output;
  /** Overridable for tests. */
  checkDocker?: (cwd: string) => boolean;
}

export function generateMasterKey(): string {
  return randomBytes(32).toString('base64');
}

/** Writes `.env` from `.env.example` with a fresh AIVOY_MASTER_KEY. Never overwrites without `force`. */
export function init({ root, force = false, out, checkDocker = dockerRunning }: InitOptions): number {
  const example = join(root, '.env.example');
  const target = join(root, '.env');

  if (!existsSync(example)) {
    out.status('fail', '.env.example not found', root);
    return 1;
  }
  if (existsSync(target) && !force) {
    out.status('info', '.env already exists, left unchanged', 'pass --force to regenerate it (creates a new master key)');
  } else {
    const content = readFileSync(example, 'utf8').replace(/^AIVOY_MASTER_KEY=.*$/m, `AIVOY_MASTER_KEY=${generateMasterKey()}`);
    writeFileSync(target, content, { mode: 0o600 });
    out.status('ok', `wrote ${target}`, 'with a new AIVOY_MASTER_KEY');
  }

  if (checkDocker(root)) out.status('ok', 'Docker is running');
  else out.status('warn', 'Docker is not running', 'start it, or point DATABASE_URL at your own Postgres 16 with pgvector');

  out.line();
  out.line('Next:');
  out.line('  1. Add your Clerk keys to .env (NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY, CLERK_SECRET_KEY)');
  out.line('  2. pnpm aivoy dev');
  return 0;
}
