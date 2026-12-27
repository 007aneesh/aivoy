import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

/** React empties a form after its `action` ran, also when the server refused it. `keepInput` does not. */
it('no form uses an inline action, which loses what people typed when saving fails', () => {
  const app = join(__dirname, '../app');
  const files = readdirSync(app, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.tsx'));
  expect(files.length).toBeGreaterThan(20);
  expect(files.filter((f) => /<form\b[^>]*?\saction=\{/s.test(readFileSync(join(app, f), 'utf8')))).toEqual([]);
});
