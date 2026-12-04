/** Data deletion and cross-region reference sharing (WH-SPEC-001 §51.5–51.6). */

import { createHash } from 'node:crypto';
import { and, desc, eq, inArray, isNull, ne, sql, type SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';

import { ProtocolError, newId } from '@world-harness/protocol';
import { EventStore, tables, type Tx } from '@world-harness/events';
import { revokeDownloadGrantsForArtifact, type BlobStore } from '@world-harness/artifacts';

const ACTIVE_TASKS = [
  'dispatching',
  'running',
  'waiting_tool',
  'waiting_input',
  'verifying',
  'retry_wait',
  'cancel_requested',
] as const;

export interface DeletionPreview {
  readonly target_user_id: string;
  readonly active_tasks: number;
  readonly other_active_owners: number;
  readonly memory_count: number;
  readonly knowledge_count: number;
  readonly artifact_count: number;
  readonly confirmation_hash: string;
  readonly expires_at: string;
  readonly retention: {
    readonly events: 'retained';
    readonly retention_days: 30;
    readonly reason: string;
  };
  readonly items: readonly { readonly type: string; readonly status: string }[];
}

export async function requestAccountDeletion(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly targetUserId: string;
    readonly requestedBy: string;
    readonly nowMs?: number;
  },
): Promise<{ readonly request_id: string; readonly preview: DeletionPreview }> {
  const nowMs = input.nowMs ?? Date.now();
  const [target] = await tx
    .select()
    .from(tables.users)
    .where(and(eq(tables.users.tenantId, input.tenantId), eq(tables.users.id, input.targetUserId)))
    .limit(1);
  if (target === undefined || target.status !== 'active') {
    throw new ProtocolError('VALIDATION_FAILED', 'an active account in this tenant is required');
  }
  const [activeTasks, otherOwners, memoryCount, knowledgeCount, artifactCount] = await Promise.all([
    count(
      tx,
      tables.tasks,
      and(
        eq(tables.tasks.tenantId, input.tenantId),
        eq(tables.tasks.createdBy, input.targetUserId),
        inArray(tables.tasks.status, [...ACTIVE_TASKS]),
      ),
    ),
    count(
      tx,
      tables.users,
      and(
        eq(tables.users.tenantId, input.tenantId),
        ne(tables.users.id, input.targetUserId),
        eq(tables.users.role, 'owner'),
        eq(tables.users.status, 'active'),
      ),
    ),
    count(
      tx,
      tables.memories,
      and(
        eq(tables.memories.tenantId, input.tenantId),
        eq(tables.memories.ownerId, input.targetUserId),
        ne(tables.memories.status, 'deleted'),
      ),
    ),
    count(tx, tables.knowledgeItems, eq(tables.knowledgeItems.tenantId, input.tenantId)),
    count(
      tx,
      tables.artifacts,
      and(
        eq(tables.artifacts.tenantId, input.tenantId),
        eq(tables.artifacts.createdBy, input.targetUserId),
        isNull(tables.artifacts.deletedAt),
      ),
    ),
  ]);
  const id = newId(nowMs);
  const expiresAt = new Date(nowMs + 15 * 60_000).toISOString();
  const preview: DeletionPreview = {
    target_user_id: input.targetUserId,
    active_tasks: activeTasks,
    other_active_owners: otherOwners,
    memory_count: memoryCount,
    knowledge_count: knowledgeCount,
    artifact_count: artifactCount,
    confirmation_hash: hash({
      id,
      tenant_id: input.tenantId,
      target_user_id: input.targetUserId,
      expires_at: expiresAt,
    }),
    expires_at: expiresAt,
    retention: {
      events: 'retained',
      retention_days: 30,
      reason: 'security and task audit records remain immutable until the retention deadline',
    },
    items: [
      { type: 'memory', status: memoryCount > 0 ? 'will_soft_delete_and_clear_indexes' : 'none' },
      {
        type: 'knowledge',
        status: knowledgeCount > 0 ? 'will_withdraw_and_keep_provenance' : 'none',
      },
      {
        type: 'artifact',
        status: artifactCount > 0 ? 'will_revoke_grants_and_delete_unshared_bytes' : 'none',
      },
      { type: 'sessions', status: 'will_revoke_immediately' },
      { type: 'account', status: 'will_anonymize_and_disable' },
      { type: 'events', status: 'retained_for_30_days_for_audit' },
    ],
  };
  await tx.insert(tables.dataDeletionRequests).values({
    id,
    tenantId: input.tenantId,
    targetUserId: input.targetUserId,
    requestedBy: input.requestedBy,
    scopeHash: preview.confirmation_hash,
    preview,
    expiresAt: new Date(expiresAt),
  });
  await appendGovernanceEvent(
    tx,
    input.tenantId,
    input.requestedBy,
    'data.deletion_requested',
    id,
    {
      target_user_id: input.targetUserId,
      confirmation_hash: preview.confirmation_hash,
      active_tasks: activeTasks,
      other_active_owners: otherOwners,
    },
    nowMs,
  );
  return { request_id: id, preview };
}

export async function executeAccountDeletion(
  tx: Tx,
  store: BlobStore,
  input: {
    readonly tenantId: string;
    readonly requestId: string;
    readonly actorId: string;
    readonly confirmationHash: string;
    readonly nowMs?: number;
  },
): Promise<Record<string, unknown>> {
  const nowMs = input.nowMs ?? Date.now();
  const [request] = await tx
    .select()
    .from(tables.dataDeletionRequests)
    .where(
      and(
        eq(tables.dataDeletionRequests.tenantId, input.tenantId),
        eq(tables.dataDeletionRequests.id, input.requestId),
      ),
    )
    .for('update');
  if (request === undefined)
    throw new ProtocolError('VALIDATION_FAILED', 'deletion request does not exist');
  if (request.status !== 'awaiting_confirmation')
    throw new ProtocolError('VALIDATION_FAILED', `deletion request is ${request.status}`);
  if (request.expiresAt.getTime() <= nowMs) {
    await tx
      .update(tables.dataDeletionRequests)
      .set({ status: 'expired', updatedAt: new Date(nowMs) })
      .where(eq(tables.dataDeletionRequests.id, request.id));
    throw new ProtocolError('PERMISSION_DENIED', 'deletion confirmation expired');
  }
  if (request.scopeHash !== input.confirmationHash)
    throw new ProtocolError('VALIDATION_FAILED', 'deletion scope changed; request a new preview');
  const preview = request.preview as DeletionPreview;
  if (preview.active_tasks > 0 || preview.other_active_owners === 0) {
    throw new ProtocolError(
      'PERMISSION_DENIED',
      'active tasks or the last-owner rule blocks account deletion',
    );
  }
  const now = new Date(nowMs);
  const memories = await tx
    .select()
    .from(tables.memories)
    .where(
      and(
        eq(tables.memories.tenantId, input.tenantId),
        eq(tables.memories.ownerId, request.targetUserId),
        ne(tables.memories.status, 'deleted'),
      ),
    )
    .for('update');
  for (const memory of memories) {
    await tx
      .update(tables.memories)
      .set({ status: 'deleted', embeddingRef: null, updatedAt: now })
      .where(eq(tables.memories.id, memory.id));
    await tx
      .update(tables.memoryVersions)
      .set({ status: 'deleted' })
      .where(eq(tables.memoryVersions.memoryId, memory.id));
  }
  const knowledge = await tx
    .update(tables.knowledgeItems)
    .set({ status: 'withdrawn', updatedAt: now })
    .where(eq(tables.knowledgeItems.tenantId, input.tenantId))
    .returning({ id: tables.knowledgeItems.id });
  const artifacts = await tx
    .select()
    .from(tables.artifacts)
    .where(
      and(
        eq(tables.artifacts.tenantId, input.tenantId),
        eq(tables.artifacts.createdBy, request.targetUserId),
        isNull(tables.artifacts.deletedAt),
      ),
    )
    .for('update');
  let bytesDeleted = 0;
  let retainedLegalHolds = 0;
  for (const artifact of artifacts) {
    if (artifact.legalHold) {
      retainedLegalHolds += 1;
      continue;
    }
    const references = await tx
      .select({ id: tables.artifacts.id })
      .from(tables.artifacts)
      .where(
        and(
          eq(tables.artifacts.storageKey, artifact.storageKey),
          isNull(tables.artifacts.deletedAt),
        ),
      );
    if (references.every((reference) => reference.id === artifact.id)) {
      await store.delete(artifact.storageKey);
      bytesDeleted += 1;
    }
    revokeDownloadGrantsForArtifact(input.tenantId, artifact.id);
    await tx
      .update(tables.artifacts)
      .set({ deletedAt: now })
      .where(eq(tables.artifacts.id, artifact.id));
  }
  const sessions = await tx
    .update(tables.authSessions)
    .set({ revokedAt: now, revocationReason: 'account data deletion confirmed' })
    .where(
      and(
        eq(tables.authSessions.tenantId, input.tenantId),
        eq(tables.authSessions.userId, request.targetUserId),
        isNull(tables.authSessions.revokedAt),
      ),
    )
    .returning({ id: tables.authSessions.id });
  await tx
    .update(tables.principals)
    .set({ status: 'revoked', updatedAt: now })
    .where(
      and(
        eq(tables.principals.tenantId, input.tenantId),
        eq(tables.principals.kind, 'user'),
        eq(tables.principals.refId, request.targetUserId),
      ),
    );
  await tx
    .update(tables.users)
    .set({
      username: `deleted-${request.targetUserId}`,
      displayName: 'Deleted account',
      status: 'deleted',
      updatedAt: now,
    })
    .where(eq(tables.users.id, request.targetUserId));
  const result = {
    target_user_id: request.targetUserId,
    items: [
      { type: 'memory', status: 'deleted', count: memories.length },
      { type: 'knowledge', status: 'withdrawn_provenance_retained', count: knowledge.length },
      {
        type: 'artifact',
        status: 'deleted_or_revoked',
        count: artifacts.length - retainedLegalHolds,
        legal_holds_retained: retainedLegalHolds,
        bytes_deleted: bytesDeleted,
      },
      { type: 'sessions', status: 'revoked', count: sessions.length },
      { type: 'account', status: 'anonymized_and_disabled', count: 1 },
      { type: 'events', status: 'retained', retention_days: 30 },
    ],
  };
  await tx
    .update(tables.dataDeletionRequests)
    .set({ status: 'completed', decidedBy: input.actorId, result, updatedAt: now })
    .where(eq(tables.dataDeletionRequests.id, request.id));
  await appendGovernanceEvent(
    tx,
    input.tenantId,
    input.actorId,
    'data.deletion_completed',
    request.id,
    { scope_hash: request.scopeHash, result },
    nowMs,
  );
  return result;
}

export async function requestDataTransfer(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly artifactId: string;
    readonly fromRegionId: string;
    readonly toRegionId: string;
    readonly purpose: string;
    readonly requestedBy: string;
    readonly nowMs?: number;
  },
): Promise<typeof tables.dataTransfers.$inferSelect> {
  if (input.purpose.trim().length < 3 || input.fromRegionId === input.toRegionId) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'transfer needs a purpose and two different regions',
    );
  }
  const [artifact] = await tx
    .select()
    .from(tables.artifacts)
    .where(
      and(
        eq(tables.artifacts.tenantId, input.tenantId),
        eq(tables.artifacts.id, input.artifactId),
        isNull(tables.artifacts.deletedAt),
      ),
    )
    .limit(1);
  const regions = await tx
    .select({ id: tables.regions.id })
    .from(tables.regions)
    .where(
      and(
        eq(tables.regions.tenantId, input.tenantId),
        inArray(tables.regions.id, [input.fromRegionId, input.toRegionId]),
      ),
    );
  if (artifact === undefined || regions.length !== 2)
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'artifact or region does not exist in this tenant',
    );
  const [sourceVersion] = await tx
    .select({ bundle: tables.regionVersions.bundle })
    .from(tables.regionVersions)
    .where(
      and(
        eq(tables.regionVersions.tenantId, input.tenantId),
        eq(tables.regionVersions.regionId, input.fromRegionId),
      ),
    )
    .orderBy(desc(tables.regionVersions.versionNo))
    .limit(1);
  const bundle = sourceVersion?.bundle as
    { memory_policy?: { cross_region_sharing?: boolean } } | undefined;
  const needsApproval =
    artifact.sensitivity === 'sensitive' ||
    artifact.sensitivity === 'private' ||
    artifact.sensitivity === 'secret' ||
    bundle?.memory_policy?.cross_region_sharing !== true;
  const nowMs = input.nowMs ?? Date.now();
  const [row] = await tx
    .insert(tables.dataTransfers)
    .values({
      id: newId(nowMs),
      tenantId: input.tenantId,
      artifactId: input.artifactId,
      fromRegionId: input.fromRegionId,
      toRegionId: input.toRegionId,
      purpose: input.purpose.trim(),
      sensitivity: artifact.sensitivity,
      dataHash: artifact.contentHash,
      retention: artifact.retentionPolicy,
      status: needsApproval ? 'awaiting_user' : 'approved',
      requestedBy: input.requestedBy,
      ...(needsApproval ? {} : { approvedBy: 'policy:source-region-sharing' }),
    })
    .returning();
  if (row === undefined) throw new Error('data transfer insert returned no row');
  await appendGovernanceEvent(
    tx,
    input.tenantId,
    input.requestedBy,
    'data.transfer_requested',
    row.id,
    {
      artifact_id: row.artifactId,
      from_region_id: row.fromRegionId,
      to_region_id: row.toRegionId,
      purpose: row.purpose,
      data_hash: row.dataHash,
      retention: row.retention,
      approval_required: needsApproval,
    },
    nowMs,
  );
  return row;
}

export async function approveDataTransfer(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly transferId: string;
    readonly actorId: string;
    readonly nowMs?: number;
  },
): Promise<typeof tables.dataTransfers.$inferSelect> {
  const [row] = await tx
    .select()
    .from(tables.dataTransfers)
    .where(
      and(
        eq(tables.dataTransfers.tenantId, input.tenantId),
        eq(tables.dataTransfers.id, input.transferId),
      ),
    )
    .for('update');
  if (row === undefined || row.status !== 'awaiting_user')
    throw new ProtocolError('VALIDATION_FAILED', 'transfer is not awaiting approval');
  if (row.requestedBy === input.actorId)
    throw new ProtocolError('PERMISSION_DENIED', 'transfer requester cannot approve itself');
  const [updated] = await tx
    .update(tables.dataTransfers)
    .set({
      status: 'approved',
      approvedBy: input.actorId,
      updatedAt: new Date(input.nowMs ?? Date.now()),
    })
    .where(eq(tables.dataTransfers.id, row.id))
    .returning();
  return updated!;
}

export async function completeDataTransfer(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly transferId: string;
    readonly actorId: string;
    readonly nowMs?: number;
  },
): Promise<Record<string, unknown>> {
  const [row] = await tx
    .select()
    .from(tables.dataTransfers)
    .where(
      and(
        eq(tables.dataTransfers.tenantId, input.tenantId),
        eq(tables.dataTransfers.id, input.transferId),
      ),
    )
    .for('update');
  if (row === undefined || row.status !== 'approved')
    throw new ProtocolError('VALIDATION_FAILED', 'transfer is not approved');
  const nowMs = input.nowMs ?? Date.now();
  await tx
    .update(tables.dataTransfers)
    .set({ status: 'completed', updatedAt: new Date(nowMs) })
    .where(eq(tables.dataTransfers.id, row.id));
  const reference = {
    artifact_ref: row.artifactId,
    from_region_id: row.fromRegionId,
    to_region_id: row.toRegionId,
    purpose: row.purpose,
    data_hash: row.dataHash,
    retention: row.retention,
  };
  await appendGovernanceEvent(
    tx,
    input.tenantId,
    input.actorId,
    'data.transfer_completed',
    row.id,
    reference,
    nowMs,
  );
  return reference;
}

async function count(tx: Tx, table: PgTable, where: SQL<unknown> | undefined): Promise<number> {
  const [row] = await tx
    .select({ count: sql<string>`count(*)` })
    .from(table)
    .where(where);
  return Number(row?.count ?? 0);
}

async function appendGovernanceEvent(
  tx: Tx,
  tenantId: string,
  actorId: string,
  eventType: string,
  id: string,
  data: Record<string, unknown>,
  nowMs: number,
): Promise<void> {
  const occurredAt = new Date(nowMs).toISOString();
  await new EventStore(tx).append(
    {
      tenant_id: tenantId,
      occurred_at: occurredAt,
      received_at: occurredAt,
      source: { kind: 'user', id: actorId },
      subject: { kind: 'data_governance', id },
      sensitivity: 'internal',
      event_type: eventType,
      data,
    },
    newId(nowMs),
  );
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
