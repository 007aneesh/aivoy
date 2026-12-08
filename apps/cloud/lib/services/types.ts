import { authorize, ForbiddenError, type Action, type Role } from '@aivoy/core';
import type { Db } from '@aivoy/db';

export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
/** A database handle or an open transaction. */
export type DbOrTx = Db | Tx;

/** Who is acting, in which organization, and from where. Built by `requireSession`. */
export interface ServiceActor {
  userId: string;
  organizationId: string;
  role: Role;
  /** Shown in the audit log: the user's email, or `system`. */
  label: string;
  ip?: string | null;
  userAgent?: string | null;
}

/** An expected failure with a message safe to show in the console. */
export class ServiceError extends Error {
  readonly status: 400 | 404 | 409 | 410;
  constructor(message: string, status: ServiceError['status'] = 400) {
    super(message);
    this.name = 'ServiceError';
    this.status = status;
  }
}

/** Throws {@link ForbiddenError} unless the actor's role allows `action`. */
export function can(actor: ServiceActor, action: Action): void {
  if (!authorize(actor.role, action)) throw new ForbiddenError(action);
}
