import { spawn, spawnSync } from 'node:child_process';

/** Runs a command to completion and returns its exit code (127 when not found). */
export function run(cmd: string, args: string[], opts: { cwd: string; quiet?: boolean }): number {
  const res = spawnSync(cmd, args, { cwd: opts.cwd, stdio: opts.quiet ? 'ignore' : 'inherit' });
  if (res.error) return 127;
  return res.status ?? 1;
}

export function dockerRunning(cwd: string): boolean {
  return run('docker', ['info'], { cwd, quiet: true }) === 0;
}

/** Spawns a long-running child, forwards SIGINT/SIGTERM, resolves with its exit code. */
export function runForeground(cmd: string, args: string[], cwd: string): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, stdio: 'inherit' });
    const forward = (signal: NodeJS.Signals) => child.kill(signal);
    process.on('SIGINT', forward);
    process.on('SIGTERM', forward);
    child.on('error', () => resolve(127));
    child.on('exit', (code, signal) => {
      process.off('SIGINT', forward);
      process.off('SIGTERM', forward);
      resolve(code ?? (signal ? 0 : 1));
    });
  });
}
