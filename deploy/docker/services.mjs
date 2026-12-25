// The image's `services` role: runtime and worker in one container.
// One without the other is half a deployment that still answers health
// checks, so when either ends, the other is stopped and the container exits
// with an error for the host to restart it. Written in Node because busybox's
// `wait -n` misses a child that was killed.
import { spawn } from 'node:child_process';

const scripts = { runtime: '/app/runtime/runtime.mjs', worker: '/app/worker/worker.mjs' };
let stopping = false;
let failed = false;

const children = Object.entries(scripts).map(([name, script]) => {
  const child = spawn(process.execPath, [script], { stdio: 'inherit' });
  child.on('exit', (code, signal) => {
    if (!stopping) {
      console.error(`aivoy: the ${name} ended (${signal ?? `exit code ${code}`}); stopping the container.`);
      failed = true;
    } else if (code !== 0) failed = true;
    stop();
  });
  return child;
});

/** Each process drains on SIGTERM. This one ends by itself once both have. */
function stop() {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill('SIGTERM');
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
process.on('exit', () => {
  if (failed) process.exitCode = 1;
});
