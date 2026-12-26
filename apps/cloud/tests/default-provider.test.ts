import { expect, it } from 'vitest';
import { providerPlaceholder } from '../lib/default-provider';

const providers = [
  { id: 'a', label: 'old key', provider: 'openai', model: 'gpt-4o-mini' },
  { id: 'b', label: 'beta key', provider: 'gemini', model: 'gemini-3.6-flash' },
];

it('names the key that answers when none was chosen', () => {
  expect(providerPlaceholder(providers, 'b')).toBe('Automatic: beta key (gemini/gemini-3.6-flash)');
});

it('asks for a key when nothing can answer', () => {
  expect(providerPlaceholder([], null)).toBe('No provider yet');
});
