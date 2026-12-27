/** A failure the server or the network reported, with what the UI needs to show it. */
export class V2Error extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly retryable: boolean,
    /** From `Retry-After` on a 429. */
    readonly retryAfterSec: number | null = null,
  ) {
    super(message);
    this.name = 'V2Error';
  }
}
