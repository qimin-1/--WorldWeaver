/**
 * Node enrolment, capability declaration and heartbeat handling (WH-SPEC-001 §21).
 *
 * The node is the system's hands on a real machine, so the rules here are deliberately tight:
 *
 *  - **Enrolment is a one-time token (§21.2).** The centre issues a short-lived token; the node
 *    presents it once and receives a long-term credential whose hash is stored. The raw token is
 *    never logged and never reusable.
 *  - **Declared capabilities are not authorisation (§21.3).** "This node can restart services" and
 *    "this agent may restart this service" are separate decisions, and only the second one lets a
 *    call through. This module records the first.
 *  - **Heartbeats carry no sensitive content (§21.4).** Only a resource summary and a buffer
 *    depth. The node's logs stay on the node until a task explicitly reads them.
 *  - **A revoked node is refused immediately (§30.4).** Revocation is a status change checked on
 *    every message, not a flag that takes effect at the next reconnect.
 */

import { createHash } from 'node:crypto';

import { and, eq } from 'drizzle-orm';

import { newId, NODE_EVENTS, ProtocolError, type ClockAssessment } from '@world-harness/protocol';
import { EventStore, type Db, type Tx } from '@world-harness/events';
import { tables } from '@world-harness/events';

export interface EnrolmentToken {
  readonly token: string;
  readonly tenantId: string;
  readonly expiresAt: string;
}

/**
 * In-memory enrolment tokens.
 *
 * A restart invalidating outstanding tokens is acceptable and safer than persisting them: an
 * enrolment token is a one-shot credential, and losing it merely means issuing another.
 */
const enrolments = new Map<string, EnrolmentToken>();

/** Issue a one-time enrolment token (§21.2). */
export function issueEnrolmentToken(
  tenantId: string,
  ttlSeconds = 900,
  nowMs: number = Date.now(),
): EnrolmentToken {
  const token = newId(nowMs).replace(/-/g, '');
  const record: EnrolmentToken = {
    token,
    tenantId,
    expiresAt: new Date(nowMs + ttlSeconds * 1000).toISOString(),
  };
  enrolments.set(token, record);
  return record;
}

export interface NodeIdentity {
  readonly nodeId: string;
  readonly tenantId: string;
  readonly slug: string;
  /** Long-term credential the node presents on every message. Never logged. */
  readonly credential: string;
}

export interface EnrolNodeInput {
  readonly token: string;
  readonly slug: string;
  readonly hostname: string;
  readonly os: string;
  readonly arch: string;
  readonly agentVersion: string;
  readonly capabilities: readonly { readonly name: string; readonly major: number }[];
  readonly constraints?: Record<string, unknown>;
  readonly nowMs?: number;
}

/** Node lifecycle facts (§21, §38.6): identity changes are auditable, heartbeats are not events. */
async function appendNodeEvent(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly eventType: string;
    readonly nodeId: string;
    readonly data: Record<string, unknown>;
    readonly nowMs: number;
  },
): Promise<void> {
  const store = new EventStore(tx);
  await store.append(
    {
      tenant_id: input.tenantId,
      occurred_at: new Date(input.nowMs).toISOString(),
      received_at: new Date(input.nowMs).toISOString(),
      source: { kind: 'system', id: 'node-registry' },
      subject: { kind: 'node', id: input.nodeId },
      sensitivity: 'internal',
      event_type: input.eventType,
      data: input.data,
    },
    newId(),
  );
}

/**
 * Enrol a node with a one-time token.
 *
 * The token is consumed on success. A failed attempt (bad slug, duplicate) does not consume it,
 * so a mis-typed slug does not force the operator to issue a new token.
 */
export async function enrolNode(tx: Tx, input: EnrolNodeInput): Promise<NodeIdentity> {
  const token = enrolments.get(input.token);
  if (token === undefined) {
    throw new ProtocolError('AUTHENTICATION_FAILED', 'enrolment token is not valid');
  }
  const nowMs = input.nowMs ?? Date.now();
  if (new Date(token.expiresAt).getTime() <= nowMs) {
    enrolments.delete(input.token);
    throw new ProtocolError('AUTHENTICATION_FAILED', 'enrolment token has expired');
  }
  if (!/^[a-z0-9][a-z0-9.-]*$/.test(input.slug)) {
    throw new ProtocolError('VALIDATION_FAILED', 'node slug must be lower-case dotted');
  }
  if (input.capabilities.length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'a node must declare at least one capability');
  }

  const existing = await tx
    .select({ id: tables.nodes.id })
    .from(tables.nodes)
    .where(and(eq(tables.nodes.tenantId, token.tenantId), eq(tables.nodes.slug, input.slug)))
    .limit(1);
  if (existing[0] !== undefined) {
    throw new ProtocolError('VALIDATION_FAILED', 'a node with this slug already exists');
  }

  const nodeId = newId(nowMs);
  // The credential is random; only its hash is stored, mirroring password handling (§23.2).
  const credential = newId(nowMs) + newId(nowMs);
  const credentialHash = hashCredential(credential);

  await tx.insert(tables.nodes).values({
    id: nodeId,
    tenantId: token.tenantId,
    slug: input.slug,
    hostname: input.hostname,
    os: input.os,
    arch: input.arch,
    agentVersion: input.agentVersion,
    status: 'active',
    credentialHash,
    online: true,
    lastHeartbeatAt: new Date(nowMs),
    clockOffsetMs: null,
    createdAt: new Date(nowMs),
    updatedAt: new Date(nowMs),
  });

  for (const capability of input.capabilities) {
    await tx.insert(tables.nodeCapabilities).values({
      nodeId,
      capabilityName: capability.name,
      capabilityMajor: capability.major,
      tenantId: token.tenantId,
      constraints: input.constraints ?? {},
      reportedAt: new Date(nowMs),
      createdAt: new Date(nowMs),
    });
  }

  await appendNodeEvent(tx, {
    tenantId: token.tenantId,
    eventType: NODE_EVENTS.enrolled,
    nodeId,
    nowMs,
    data: {
      node_id: nodeId,
      slug: input.slug,
      hostname: input.hostname,
      os: input.os,
      arch: input.arch,
      agent_version: input.agentVersion,
      capabilities: input.capabilities.map((capability) => capability.name),
    },
  });

  enrolments.delete(input.token);

  return { nodeId, tenantId: token.tenantId, slug: input.slug, credential };
}

/**
 * Credential hashing for node identity.
 *
 * Nodes present a high-entropy random credential, so a fast hash is appropriate here — unlike a
 * password, there is no dictionary to attack. The point is to avoid storing the bearer token.
 */
export function hashCredential(credential: string): string {
  return `sha256:${createHash('sha256').update(credential).digest('hex')}`;
}

export interface HeartbeatInput {
  readonly nodeId: string;
  readonly credential: string;
  readonly occurredAt: string;
  readonly receivedAt: string;
  /** Resource summary only — never log content (§21.4). */
  readonly summary: {
    readonly cpuPercent?: number;
    readonly memoryUsedBytes?: number;
    readonly memoryTotalBytes?: number;
    readonly diskUsedPercent?: number;
    readonly diskTotalBytes?: number;
    readonly diskAvailableBytes?: number;
    readonly loadAvg?: readonly number[];
    readonly runningTasks?: number;
  };
  readonly bufferedEvents?: number;
  readonly clockOffsetMs?: number;
}

export interface HeartbeatResult {
  readonly accepted: true;
  readonly clockSuspect: boolean;
  /** Capabilities the centre currently authorises this node to expose. */
  readonly authorisedCapabilities: readonly string[];
  /** Commands the node may still expect; anything older is refused locally (§21.4). */
  readonly commandHorizonMs: number;
}

/**
 * Record a heartbeat and return what the node is allowed to do next.
 *
 * The credential is verified against the stored hash, and the node's status is checked FIRST: a
 * revoked node must be refused even with a valid credential (§30.4).
 */
export async function recordHeartbeat(
  tx: Tx,
  input: HeartbeatInput,
  clock: ClockAssessment,
): Promise<HeartbeatResult> {
  const rows = await tx
    .select({
      tenantId: tables.nodes.tenantId,
      status: tables.nodes.status,
      credentialHash: tables.nodes.credentialHash,
    })
    .from(tables.nodes)
    .where(eq(tables.nodes.id, input.nodeId))
    .for('update');

  const node = rows[0];
  if (node === undefined) {
    throw new ProtocolError('AUTHENTICATION_FAILED', 'node is not enrolled');
  }
  if (node.status === 'revoked' || node.status === 'quarantined') {
    // Refuse before checking the credential: the answer must not depend on it.
    throw new ProtocolError('NODE_REVOKED', `node is ${node.status}`, {
      details: { status: node.status },
    });
  }
  if (node.credentialHash === null || node.credentialHash !== hashCredential(input.credential)) {
    throw new ProtocolError('AUTHENTICATION_FAILED', 'node credential is not valid');
  }

  await tx.insert(tables.nodeHeartbeats).values({
    id: newId(),
    tenantId: node.tenantId,
    nodeId: input.nodeId,
    occurredAt: new Date(input.occurredAt),
    receivedAt: new Date(input.receivedAt),
    summary: input.summary,
    bufferedEvents: input.bufferedEvents ?? 0,
  });

  await tx
    .update(tables.nodes)
    .set({
      online: true,
      status: 'active',
      lastHeartbeatAt: new Date(input.receivedAt),
      clockOffsetMs: input.clockOffsetMs ?? null,
      updatedAt: new Date(input.receivedAt),
    })
    .where(eq(tables.nodes.id, input.nodeId));

  const capabilities = await tx
    .select({ name: tables.nodeCapabilities.capabilityName })
    .from(tables.nodeCapabilities)
    .where(eq(tables.nodeCapabilities.nodeId, input.nodeId));

  return {
    accepted: true,
    clockSuspect: clock.suspect,
    authorisedCapabilities: capabilities.map((capability) => capability.name),
    // A command older than this must not be executed (§21.4: 过期命令不得补执行).
    commandHorizonMs: 120_000,
  };
}

/**
 * Mark nodes offline.
 *
 * Called by a sweeper, not by a single missed heartbeat: one lost packet is not an outage
 * (§21.4 "避免单次网络抖动造成误报").
 */
export async function markStaleNodesOffline(
  tx: Tx,
  tenantId: string,
  staleAfterMs: number,
  nowMs: number = Date.now(),
): Promise<readonly string[]> {
  const cutoff = new Date(nowMs - staleAfterMs);

  const rows = await tx
    .select({
      id: tables.nodes.id,
      lastHeartbeatAt: tables.nodes.lastHeartbeatAt,
      online: tables.nodes.online,
    })
    .from(tables.nodes)
    .where(eq(tables.nodes.tenantId, tenantId));

  const stale = rows.filter(
    (row) => row.online && (row.lastHeartbeatAt === null || row.lastHeartbeatAt < cutoff),
  );

  for (const row of stale) {
    await tx
      .update(tables.nodes)
      .set({ online: false, status: 'offline', updatedAt: new Date(nowMs) })
      .where(eq(tables.nodes.id, row.id));

    await appendNodeEvent(tx, {
      tenantId,
      eventType: NODE_EVENTS.offline,
      nodeId: row.id,
      nowMs,
      data: {
        node_id: row.id,
        last_heartbeat_at: row.lastHeartbeatAt?.toISOString() ?? null,
        stale_after_ms: staleAfterMs,
      },
    });
  }

  return stale.map((row) => row.id);
}

/**
 * Revoke a node (§21.2, §30.4).
 *
 * The row is kept (history must remain queryable) but the status becomes `revoked`, which every
 * message path checks. The credential hash is cleared so even a leaked credential cannot be used.
 */
export async function revokeNode(
  tx: Tx,
  tenantId: string,
  nodeId: string,
  reason: string,
): Promise<boolean> {
  const rows = await tx
    .update(tables.nodes)
    .set({
      status: 'revoked',
      online: false,
      credentialHash: null,
      updatedAt: new Date(),
    })
    .where(and(eq(tables.nodes.tenantId, tenantId), eq(tables.nodes.id, nodeId)))
    .returning({ id: tables.nodes.id });

  if (rows.length === 0) return false;

  await tx.insert(tables.userInterventions).values({
    id: newId(),
    tenantId,
    principalId: 'system',
    kind: 'node_revoke',
    targetType: 'node',
    targetId: nodeId,
    reason,
    payload: {},
    occurredAt: new Date(),
  });

  return true;
}

/** The capabilities a node currently declares — used by the region capacity panel. */
export async function declaredCapabilities(
  tx: Db | Tx,
  tenantId: string,
  nodeId: string,
): Promise<readonly string[]> {
  const rows = await tx
    .select({ name: tables.nodeCapabilities.capabilityName })
    .from(tables.nodeCapabilities)
    .where(
      and(
        eq(tables.nodeCapabilities.tenantId, tenantId),
        eq(tables.nodeCapabilities.nodeId, nodeId),
      ),
    );
  return rows.map((row) => row.name);
}

/** Test hook: forget issued tokens. */
export function resetEnrolments(): void {
  enrolments.clear();
}

export interface AuthenticatedNode {
  readonly nodeId: string;
  readonly tenantId: string;
  readonly status: string;
}

/**
 * Authenticate a node message that is not a heartbeat (for example a command result).
 *
 * Same rules as `recordHeartbeat`: status is checked before the credential so a revoked node is
 * refused regardless of what it presents, and the comparison uses the stored hash.
 */
export async function authenticateNode(
  tx: Db | Tx,
  nodeId: string,
  credential: string,
): Promise<AuthenticatedNode> {
  const rows = await tx
    .select({
      tenantId: tables.nodes.tenantId,
      status: tables.nodes.status,
      credentialHash: tables.nodes.credentialHash,
    })
    .from(tables.nodes)
    .where(eq(tables.nodes.id, nodeId))
    .limit(1);

  const node = rows[0];
  if (node === undefined) {
    throw new ProtocolError('AUTHENTICATION_FAILED', 'node is not enrolled');
  }
  if (node.status === 'revoked' || node.status === 'quarantined') {
    throw new ProtocolError('NODE_REVOKED', `node is ${node.status}`, {
      details: { status: node.status },
    });
  }
  if (node.credentialHash === null || node.credentialHash !== hashCredential(credential)) {
    throw new ProtocolError('AUTHENTICATION_FAILED', 'node credential is not valid');
  }
  return { nodeId, tenantId: node.tenantId, status: node.status };
}

export interface NodeView {
  readonly node_id: string;
  readonly slug: string;
  readonly hostname: string;
  readonly os: string;
  readonly arch: string;
  readonly agent_version: string;
  readonly status: string;
  readonly online: boolean;
  readonly last_heartbeat_at: string | null;
  readonly clock_offset_ms: number | null;
  readonly capabilities: readonly string[];
}

async function toView(db: Db | Tx, row: typeof tables.nodes.$inferSelect): Promise<NodeView> {
  const capabilities = await declaredCapabilities(db, row.tenantId, row.id);
  return {
    node_id: row.id,
    slug: row.slug,
    hostname: row.hostname,
    os: row.os,
    arch: row.arch,
    agent_version: row.agentVersion,
    status: row.status,
    online: row.online,
    last_heartbeat_at: row.lastHeartbeatAt?.toISOString() ?? null,
    clock_offset_ms: row.clockOffsetMs,
    capabilities,
  };
}

export async function listNodes(db: Db | Tx, tenantId: string): Promise<readonly NodeView[]> {
  const rows = await db
    .select()
    .from(tables.nodes)
    .where(eq(tables.nodes.tenantId, tenantId))
    .orderBy(tables.nodes.slug);
  return Promise.all(rows.map((row) => toView(db, row)));
}

export async function getNode(
  db: Db | Tx,
  tenantId: string,
  nodeId: string,
): Promise<NodeView | null> {
  const rows = await db
    .select()
    .from(tables.nodes)
    .where(and(eq(tables.nodes.tenantId, tenantId), eq(tables.nodes.id, nodeId)))
    .limit(1);
  return rows[0] === undefined ? null : toView(db, rows[0]);
}
