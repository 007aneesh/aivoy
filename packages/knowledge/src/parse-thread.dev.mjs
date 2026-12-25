// Development and tests only: runs the TypeScript entry. tsx's own `--import` hook skips threads.
import { register } from 'tsx/esm/api';

register();
await import('./parse-thread.ts');
