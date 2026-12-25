import { schema, type Db } from '@aivoy/db';
import { and, desc, eq, isNull, or, sql } from 'drizzle-orm';
import type { IdentityClaims } from './identity';

/** Who may see a conversation: the session that made it, or its identified end user from any session. */
export interface ConversationAccess {
  sessionId: string;
  endUserId: string | null;
}

export type CountResult = 'ok' | 'session_cap' | 'ended';

/** Session ids on the wire and in `conversations.session_id` are `ses_<sessions.id>`. */
export const publicSessionId = (rowId: string) => `ses_${rowId}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The `sessions` row id, or null for ids that never had a row (M3a tokens). */
export function sessionRowId(publicId: string): string | null {
  const id = publicId.startsWith('ses_') ? publicId.slice(4) : '';
  return UUID.test(id) ? id : null;
}

/** Sessions and end users (M3b). Conversations are in `RunStore`. */
export class SessionStore {
  constructor(private readonly db: Db) {}

  async create(input: { organizationId: string; environmentId: string; keyId: string; origin: string | null; endUserId: string | null; maxHours: number }) {
    const [row] = await this.db
      .insert(schema.sessions)
      .values({
        organizationId: input.organizationId,
        environmentId: input.environmentId,
        keyId: input.keyId,
        origin: input.origin,
        endUserId: input.endUserId,
        expiresAt: sql`now() + make_interval(hours => ${input.maxHours})`,
      })
      .returning();
    return row!;
  }

  async get(id: string) {
    const [row] = await this.db.select().from(schema.sessions).where(eq(schema.sessions.id, id)).limit(1);
    return row ?? null;
  }

  /** Creates or refreshes the end user for `claims` in an environment. */
  async upsertEndUser(input: { organizationId: string; environmentId: string }, claims: IdentityClaims) {
    const [row] = await this.db
      .insert(schema.endUsers)
      .values({ ...input, externalId: claims.externalId, email: claims.email, name: claims.name, attributes: claims.attributes })
      .onConflictDoUpdate({
        target: [schema.endUsers.environmentId, schema.endUsers.externalId],
        set: { email: claims.email, name: claims.name, attributes: claims.attributes, lastSeenAt: sql`now()` },
      })
      .returning();
    return row!;
  }

  async getEndUser(id: string) {
    const [row] = await this.db.select().from(schema.endUsers).where(eq(schema.endUsers.id, id)).limit(1);
    return row ?? null;
  }

  /**
   * Binds an anonymous session, and the conversations it already has, to an
   * end user (the visitor signed in mid-chat). False when the session already
   * belongs to someone else.
   */
  async attachEndUser(sessionId: string, endUserId: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .update(schema.sessions)
        .set({ endUserId })
        .where(and(eq(schema.sessions.id, sessionId), or(isNull(schema.sessions.endUserId), eq(schema.sessions.endUserId, endUserId))))
        .returning({ id: schema.sessions.id });
      if (!rows.length) return false;
      await tx
        .update(schema.conversations)
        .set({ endUserId })
        .where(and(eq(schema.conversations.sessionId, publicSessionId(sessionId)), isNull(schema.conversations.endUserId)));
      return true;
    });
  }

  /**
   * Counts one message against the session in a single statement: fails when
   * the session ended (revoked or past its absolute expiry) or reached `cap`.
   */
  async countMessage(sessionId: string, cap: number): Promise<CountResult> {
    const rows = await this.db
      .update(schema.sessions)
      .set({ messageCount: sql`${schema.sessions.messageCount} + 1`, lastSeenAt: sql`now()` })
      .where(
        and(
          eq(schema.sessions.id, sessionId),
          isNull(schema.sessions.revokedAt),
          sql`${schema.sessions.expiresAt} > now()`,
          sql`${schema.sessions.messageCount} < ${cap}`,
        ),
      )
      .returning({ id: schema.sessions.id });
    if (rows.length) return 'ok';
    const s = await this.get(sessionId);
    return !s || s.revokedAt || s.expiresAt.getTime() <= Date.now() ? 'ended' : 'session_cap';
  }

  /** The newest conversations the caller can see. `access.sessionId` is the public id. */
  async listConversations(access: ConversationAccess, limit = 20) {
    return this.db
      .select({ id: schema.conversations.id, createdAt: schema.conversations.createdAt, lastMessageAt: schema.conversations.lastMessageAt })
      .from(schema.conversations)
      .where(access.endUserId ? eq(schema.conversations.endUserId, access.endUserId) : eq(schema.conversations.sessionId, access.sessionId))
      .orderBy(desc(schema.conversations.lastMessageAt))
      .limit(limit);
  }
}
