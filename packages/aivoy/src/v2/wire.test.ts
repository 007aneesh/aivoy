/**
 * Keeps wire.ts in step with @aivoy/protocol. These are compile-time checks:
 * `pnpm typecheck` fails when the server's types and the widget's copies
 * drift apart (for example a new run event the widget does not know).
 */
import type * as P from '@aivoy/protocol';
import { describe, expectTypeOf, it } from 'vitest';
import type * as W from './wire';

describe('wire types match @aivoy/protocol', () => {
  it('reads every response and event the server sends', () => {
    expectTypeOf<P.SessionResponse>().toMatchTypeOf<W.SessionResponse>();
    expectTypeOf<P.ConversationResponse>().toMatchTypeOf<W.ConversationResponse>();
    expectTypeOf<P.ConversationListResponse>().toMatchTypeOf<W.ConversationListResponse>();
    expectTypeOf<P.ErrorBody>().toMatchTypeOf<W.ErrorBody>();
    expectTypeOf<P.RunEvent>().toMatchTypeOf<W.RunEvent>();
  });

  it("knows exactly the server's event types and stop reasons", () => {
    expectTypeOf<W.RunEvent['type']>().toEqualTypeOf<P.RunEvent['type']>();
    expectTypeOf<W.RunStopReason>().toEqualTypeOf<P.RunStopReason>();
  });

  it('sends requests the server accepts', () => {
    expectTypeOf<W.ClientToolDef>().toMatchTypeOf<P.ClientToolDef>();
  });
});
