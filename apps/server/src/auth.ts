/**
 * Session authentication (WH-SPEC-001 §23.3).
 *
 * Cookie sessions, server-side, revocable. The properties that matter:
 *
 *  - the cookie carries a random token; the server stores only its hash, so a database read does
 *    not yield a working session (§23.3);
 *  - the cookie is HttpOnly + SameSite=Lax + Secure in production, which the config loader already
 *    enforces for the base URL;
 *  - logout and permission changes take effect immediately because every request re-reads the
 *    session row rather than trusting a JWT (§30.6 "撤销即时性").
 *
 * No JWT: a token that cannot be withdrawn without waiting for expiry is the wrong tool for a
 * system whose whole premise is "the user can stop things".
 */

import { createHash, randomBytes } from 'node:crypto';

import { and, eq, gt } from 'drizzle-orm';

import { newId, ProtocolError } from '@world-harness/protocol';
import type { Db } from '@world-harness/events';
import { tables } from '@world-harness/events';

export const SESSION_COOKIE = 'wh_session';

export interface SessionIdentity {
  readonly sessionId: string;
  readonly userId: string;
  readonly tenantId: string;
  readonly username: string;
  readonly role: string;
}

function hashToken(token: string): string {
  return `sha256:${createHash('sha256').update(token).digest('hex')}`;
}

/**
 * Create a session and return the raw token for the cookie.
 *
 * The raw token is returned exactly once; nothing stores it.
 */
export async function createSession(
  db: Db,
  input: { readonly tenantId: string; readonly userId: string; readonly ttlSeconds: number },
  nowMs: number = Date.now(),
): Promise<{ readonly token: string; readonly expiresAt: Date }> {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(nowMs + input.ttlSeconds * 1000);

  await db.insert(tables.authSessions).values({
    id: newId(nowMs),
    tenantId: input.tenantId,
    userId: input.userId,
    tokenHash: hashToken(token),
    issuedAt: new Date(nowMs),
    expiresAt,
    revokedAt: null,
    revocationReason: null,
  });

  return { token, expiresAt };
}

/**
 * Resolve a cookie token to an identity.
 *
 * Returns null for a missing, unknown, revoked or expired session — the caller turns that into 401.
 * The distinction between those cases is deliberately NOT exposed: a client does not need to know
 * whether its token was never valid or was revoked.
 */
export async function resolveSession(
  db: Db,
  token: string | undefined,
  nowMs: number = Date.now(),
): Promise<SessionIdentity | null> {
  if (token === undefined || token.length === 0) return null;

  const rows = await db
    .select({
      sessionId: tables.authSessions.id,
      userId: tables.authSessions.userId,
      tenantId: tables.authSessions.tenantId,
      username: tables.users.username,
      role: tables.users.role,
      revokedAt: tables.authSessions.revokedAt,
      expiresAt: tables.authSessions.expiresAt,
      userStatus: tables.users.status,
    })
    .from(tables.authSessions)
    .innerJoin(tables.users, eq(tables.authSessions.userId, tables.users.id))
    .where(
      and(
        eq(tables.authSessions.tokenHash, hashToken(token)),
        gt(tables.authSessions.expiresAt, new Date(nowMs)),
      ),
    )
    .limit(1);

  const row = rows[0];
  if (row === undefined) return null;
  if (row.revokedAt !== null) return null;
  if (row.userStatus !== 'active') return null;

  return {
    sessionId: row.sessionId,
    userId: row.userId,
    tenantId: row.tenantId,
    username: row.username,
    role: row.role,
  };
}

/** Revoke one session. Idempotent. */
export async function revokeSession(
  db: Db,
  tenantId: string,
  sessionId: string,
  reason: string,
): Promise<void> {
  await db
    .update(tables.authSessions)
    .set({ revokedAt: new Date(), revocationReason: reason })
    .where(and(eq(tables.authSessions.tenantId, tenantId), eq(tables.authSessions.id, sessionId)));
}

/**
 * Require an authenticated identity in a route handler.
 *
 * Every route that touches data calls this; there is no "public but trusted" shortcut.
 */
export function requireIdentity(identity: SessionIdentity | null): SessionIdentity {
  if (identity === null) {
    throw new ProtocolError('AUTHENTICATION_FAILED', 'sign in required');
  }
  return identity;
}

/**
 * Require a role at or above `minimum`.
 *
 * Roles are ordered owner > operator > observer; an observer may look, never act (§23.4).
 */
export function requireRole(
  identity: SessionIdentity,
  minimum: 'owner' | 'operator' | 'observer',
): void {
  const rank: Readonly<Record<string, number>> = { owner: 3, operator: 2, observer: 1 };
  const current = rank[identity.role] ?? 0;
  if (current < (rank[minimum] ?? 99)) {
    throw new ProtocolError('PERMISSION_DENIED', `this action requires the ${minimum} role`, {
      details: { required: minimum, actual: identity.role },
    });
  }
}
