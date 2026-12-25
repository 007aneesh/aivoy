/**
 * A failure that trying again will not fix: an unreadable file, a refused
 * address. `message` is shown in the console, so it must be safe and clear.
 */
export class PermanentError extends Error {
  override readonly name = 'PermanentError';
}
