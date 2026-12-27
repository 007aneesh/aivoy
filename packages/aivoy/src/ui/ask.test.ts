import { expect, it } from 'vitest';
import { ask } from './ask';

it.each([['Juniper', 'Ask Juniper'], ['Ask Aivoy', 'Ask Aivoy'], ['Askew Books', 'Ask Askew Books']])('names the chat with %s', (name, label) => {
  expect(ask(name)).toBe(label);
});
