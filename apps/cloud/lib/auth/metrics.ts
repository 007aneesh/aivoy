import { lazyMeter } from '@aivoy/observability/metrics';

const signIns = lazyMeter('aivoy.console').createCounter('aivoy.auth.requests', { description: 'Sign-in requests by outcome: ok, refused (the visitor), error (us or the provider)' });

export type SignInOutcome = 'ok' | 'refused' | 'error';

export function countSignIn(outcome: SignInOutcome): void {
  signIns.add(1, { outcome });
}

/** Reports a zero per outcome, as `announceInvalidationMetrics` does. Call it once telemetry runs. */
export function announceSignInMetrics(): void {
  for (const outcome of ['ok', 'refused', 'error']) signIns.add(0, { outcome });
}
