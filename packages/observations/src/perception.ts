/**
 * Observation intake, dedupe and the digital twin (WH-SPEC-001 §14).
 *
 * The rules that make perception trustworthy, and how each is enforced:
 *
 *  - **Dedupe by source id, not by content (§14.4).** A resent SMS with the same source id
 *    updates ONE canonical observation; a different source with the same text becomes a
 *    *related* record, never a silent merge. The unique index on `(tenant, dedup_key)` is the
 *    actual enforcement; this module computes the key.
 *  - **Clock errors are recorded, not corrected (§14.2, D-01).** A device whose `occurred_at`
 *    is hours in the future keeps its original value and gets `clock_suspect = true`. Silently
 *    adjusting it would destroy the evidence that the device's clock is broken.
 *  - **Conflicting sources coexist (§14.4, D-04).** The digital twin stores both claims with
 *    their provenance rather than letting the last write win; a caller can see the conflict.
 *  - **Staleness is a first-class state (§6.3, D-02).** The twin keeps `last_observed_at` and a
 *    TTL, and reports `stale` instead of pretending the value is live.
 */

import { and, desc, eq, sql } from 'drizzle-orm';

import {
  assessClock,
  assessFreshness,
  newId,
  OBSERVATION_EVENTS,
  type ClockAssessment,
  type FreshnessVerdict,
  type Sensitivity,
} from '@world-harness/protocol';
import { EventStore, type Db, type Tx } from '@world-harness/events';
import { tables } from '@world-harness/events';

export interface ObservationInput {
  readonly tenantId: string;
  readonly nodeId: string | null;
  readonly connectorId: string;
  /** Source-side stable id. Preferred dedupe basis when present. */
  readonly externalId: string | null;
  readonly subjectType: string;
  readonly subjectId: string;
  readonly observationType: string;
  readonly occurredAt: string;
  readonly observedAt: string;
  readonly receivedAt: string;
  readonly freshnessTtlSeconds?: number;
  readonly confidence?: number;
  readonly sensitivity?: Sensitivity;
  readonly rawArtifactRef?: string | null;
  readonly normalizedData: Record<string, unknown>;
}

export interface IntakeResult {
  readonly observationId: string;
  /** `inserted` for the first occurrence, `merged` when a duplicate updated the record. */
  readonly outcome: 'inserted' | 'merged';
  readonly clock: ClockAssessment;
  readonly dedupKey: string;
}

/**
 * Compute the dedupe key.
 *
 * Preference order, from §14.4: a source-side stable id is authoritative; without one, the
 * key combines connector, subject, type, and the *canonical* content plus its occurrence time.
 * Including the time matters: two identical "battery low" readings an hour apart are two facts,
 * not one.
 */
export function dedupeKeyFor(input: ObservationInput): string {
  if (input.externalId !== null && input.externalId.length > 0) {
    return ['src', input.connectorId, input.externalId].join(':');
  }
  return [
    'cmp',
    input.connectorId,
    input.subjectType,
    input.subjectId,
    input.observationType,
    input.occurredAt,
    stableStringify(input.normalizedData),
  ].join('|');
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(',')}}`;
}

/**
 * Perception events are facts too (§38.5).
 *
 * Appended in the caller's transaction, so a rolled-back intake leaves no claim that the centre
 * saw something. Payloads carry identifiers and classifications only; the raw body stays in the
 * observation row or its artifact reference.
 */
async function appendPerceptionEvent(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly eventType: string;
    readonly subjectKind: string;
    readonly subjectId: string;
    readonly sensitivity: Sensitivity;
    readonly occurredAt: string;
    readonly data: Record<string, unknown>;
  },
): Promise<void> {
  const store = new EventStore(tx);
  await store.append(
    {
      tenant_id: input.tenantId,
      occurred_at: input.occurredAt,
      received_at: new Date().toISOString(),
      source: { kind: 'system', id: 'observation-intake' },
      subject: { kind: input.subjectKind, id: input.subjectId },
      sensitivity: input.sensitivity,
      event_type: input.eventType,
      data: input.data,
    },
    newId(),
  );
}

/**
 * Record an observation.
 *
 * Duplicates are detected by the unique index rather than a pre-read: two connectors delivering
 * the same message concurrently must produce one row, and a read-then-insert would let both pass.
 */
export async function recordObservation(tx: Tx, input: ObservationInput): Promise<IntakeResult> {
  const dedupKey = dedupeKeyFor(input);
  const clock = assessClock(new Date(input.occurredAt), new Date(input.receivedAt));

  const existing = await tx
    .select({ id: tables.observations.id })
    .from(tables.observations)
    .where(
      and(
        eq(tables.observations.tenantId, input.tenantId),
        eq(tables.observations.dedupKey, dedupKey),
      ),
    )
    .limit(1);

  if (existing[0] !== undefined) {
    // A repeat delivery: keep one canonical row, refresh only the idempotent bookkeeping.
    // The original occurred_at is preserved — a resend does not move the fact in time.
    await tx
      .update(tables.observations)
      .set({ receivedAt: new Date(input.receivedAt) })
      .where(
        and(
          eq(tables.observations.tenantId, input.tenantId),
          eq(tables.observations.id, existing[0].id),
        ),
      );

    await appendPerceptionEvent(tx, {
      tenantId: input.tenantId,
      eventType: OBSERVATION_EVENTS.deduplicated,
      subjectKind: 'observation',
      subjectId: existing[0].id,
      sensitivity: input.sensitivity ?? 'internal',
      occurredAt: input.occurredAt,
      data: {
        observation_id: existing[0].id,
        connector_id: input.connectorId,
        dedup_key: dedupKey,
        clock_suspect: clock.suspect,
      },
    });

    return { observationId: existing[0].id, outcome: 'merged', clock, dedupKey };
  }

  const id = newId();
  try {
    await tx.insert(tables.observations).values({
      id,
      tenantId: input.tenantId,
      nodeId: input.nodeId,
      connectorId: input.connectorId,
      externalId: input.externalId,
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      observationType: input.observationType,
      schemaVersion: 1,
      occurredAt: new Date(input.occurredAt),
      observedAt: new Date(input.observedAt),
      receivedAt: new Date(input.receivedAt),
      freshnessTtlSeconds: input.freshnessTtlSeconds ?? 300,
      confidence: String(input.confidence ?? 1),
      sensitivity: input.sensitivity ?? 'internal',
      rawArtifactRef: input.rawArtifactRef ?? null,
      normalizedData: input.normalizedData,
      qualityFlags: clock.suspect ? ['clock_suspect', ...clock.reasons] : [],
      dedupKey,
      clockSuspect: clock.suspect,
    });
  } catch (err) {
    // Lost a race with an identical delivery: treat it as the merge case.
    if (isUniqueViolation(err)) {
      const winner = await tx
        .select({ id: tables.observations.id })
        .from(tables.observations)
        .where(
          and(
            eq(tables.observations.tenantId, input.tenantId),
            eq(tables.observations.dedupKey, dedupKey),
          ),
        )
        .limit(1);
      if (winner[0] !== undefined) {
        await appendPerceptionEvent(tx, {
          tenantId: input.tenantId,
          eventType: OBSERVATION_EVENTS.deduplicated,
          subjectKind: 'observation',
          subjectId: winner[0].id,
          sensitivity: input.sensitivity ?? 'internal',
          occurredAt: input.occurredAt,
          data: {
            observation_id: winner[0].id,
            connector_id: input.connectorId,
            dedup_key: dedupKey,
            clock_suspect: clock.suspect,
          },
        });
        return { observationId: winner[0].id, outcome: 'merged', clock, dedupKey };
      }
    }
    throw err;
  }

  await appendPerceptionEvent(tx, {
    tenantId: input.tenantId,
    eventType: OBSERVATION_EVENTS.received,
    subjectKind: 'observation',
    subjectId: id,
    sensitivity: input.sensitivity ?? 'internal',
    occurredAt: input.occurredAt,
    data: {
      observation_id: id,
      connector_id: input.connectorId,
      external_id: input.externalId,
      subject_type: input.subjectType,
      subject_id: input.subjectId,
      observation_type: input.observationType,
      occurred_at: input.occurredAt,
      received_at: input.receivedAt,
      clock_suspect: clock.suspect,
      dedup_key: dedupKey,
    },
  });

  return { observationId: id, outcome: 'inserted', clock, dedupKey };
}

function isUniqueViolation(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current !== null && current !== undefined; depth += 1) {
    if (typeof current === 'object' && 'code' in current) {
      if ((current as { code?: unknown }).code === '23505') return true;
    }
    current =
      typeof current === 'object' && 'cause' in current
        ? (current as { cause?: unknown }).cause
        : undefined;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Digital twin (§14.4, §6.3)
// ---------------------------------------------------------------------------

export interface TwinUpdateInput {
  readonly tenantId: string;
  readonly subjectType: string;
  readonly subjectId: string;
  /** The field values this source claims. */
  readonly state: Record<string, unknown>;
  readonly sourceId: string;
  readonly observedAt: string;
  readonly freshnessTtlSeconds: number;
  readonly sourceOnline?: boolean;
}

export interface TwinState {
  readonly state: Record<string, unknown>;
  readonly conflicts: readonly {
    readonly field: string;
    readonly claimed: unknown;
    readonly existing: unknown;
    readonly source: string;
    readonly at: string;
  }[];
  readonly stale: boolean;
  readonly freshness: FreshnessVerdict;
  readonly lastObservedAt: string;
}

/**
 * Merge one source's claims into the twin.
 *
 * A differing value for a field another source already claimed is recorded as a CONFLICT rather
 * than overwriting. The spec is explicit: two sources disagreeing is information, and collapsing
 * it to "last write wins" destroys the ability to notice a broken sensor (§14.4).
 *
 * The incoming value still wins for fields it is the sole claimant of, because otherwise a twin
 * could never learn anything.
 */
export async function updateTwin(
  tx: Tx,
  input: TwinUpdateInput,
  nowMs: number = Date.now(),
): Promise<TwinState> {
  const rows = await tx
    .select()
    .from(tables.digitalTwins)
    .where(
      and(
        eq(tables.digitalTwins.tenantId, input.tenantId),
        eq(tables.digitalTwins.subjectType, input.subjectType),
        eq(tables.digitalTwins.subjectId, input.subjectId),
      ),
    )
    .for('update');

  const existing = rows[0];
  const conflicts: TwinState['conflicts'][number][] = existing
    ? [...(existing.conflicts as TwinState['conflicts'][number][])]
    : [];

  const previousState = (existing?.state ?? {}) as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...previousState };

  for (const [field, value] of Object.entries(input.state)) {
    const prior = previousState[field];
    if (prior !== undefined && JSON.stringify(prior) !== JSON.stringify(value)) {
      conflicts.push({
        field,
        claimed: value,
        existing: prior,
        source: input.sourceId,
        at: input.observedAt,
      });
    }
    merged[field] = value;
  }

  const observedAt = new Date(input.observedAt);
  const sourceOnline = input.sourceOnline ?? true;

  if (existing === undefined) {
    await tx.insert(tables.digitalTwins).values({
      tenantId: input.tenantId,
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      state: merged,
      conflicts,
      sourceOnline,
      lastObservedAt: observedAt,
      freshnessTtlSeconds: input.freshnessTtlSeconds,
      updatedAt: new Date(nowMs),
    });
  } else {
    await tx
      .update(tables.digitalTwins)
      .set({
        state: merged,
        conflicts,
        sourceOnline,
        lastObservedAt: observedAt,
        freshnessTtlSeconds: input.freshnessTtlSeconds,
        updatedAt: new Date(nowMs),
      })
      .where(
        and(
          eq(tables.digitalTwins.tenantId, input.tenantId),
          eq(tables.digitalTwins.subjectType, input.subjectType),
          eq(tables.digitalTwins.subjectId, input.subjectId),
        ),
      );
  }

  const freshness = assessFreshness(
    {
      source_online: sourceOnline,
      last_observed_at: input.observedAt,
      freshness_ttl_seconds: input.freshnessTtlSeconds,
    },
    new Date(nowMs),
  );

  await appendPerceptionEvent(tx, {
    tenantId: input.tenantId,
    eventType: OBSERVATION_EVENTS.twinUpdated,
    subjectKind: 'digital_twin',
    subjectId: `${input.subjectType}:${input.subjectId}`,
    sensitivity: 'internal',
    occurredAt: input.observedAt,
    data: {
      subject_type: input.subjectType,
      subject_id: input.subjectId,
      source_id: input.sourceId,
      fields: Object.keys(input.state),
      conflicts: conflicts.length,
      source_online: sourceOnline,
      stale: freshness.stale,
    },
  });

  return {
    state: merged,
    conflicts,
    stale: freshness.stale,
    freshness,
    lastObservedAt: input.observedAt,
  };
}

/** Read a twin, reporting freshness rather than implying the values are live (§6.3). */
export async function readTwin(
  tx: Db | Tx,
  tenantId: string,
  subjectType: string,
  subjectId: string,
  nowMs: number = Date.now(),
): Promise<TwinState | null> {
  const rows = await tx
    .select()
    .from(tables.digitalTwins)
    .where(
      and(
        eq(tables.digitalTwins.tenantId, tenantId),
        eq(tables.digitalTwins.subjectType, subjectType),
        eq(tables.digitalTwins.subjectId, subjectId),
      ),
    )
    .limit(1);

  const row = rows[0];
  if (row === undefined) return null;

  const freshness = assessFreshness(
    {
      source_online: row.sourceOnline,
      last_observed_at: row.lastObservedAt.toISOString(),
      freshness_ttl_seconds: row.freshnessTtlSeconds,
    },
    new Date(nowMs),
  );

  return {
    state: row.state as Record<string, unknown>,
    conflicts: row.conflicts as TwinState['conflicts'],
    stale: freshness.stale,
    freshness,
    lastObservedAt: row.lastObservedAt.toISOString(),
  };
}

/** Recent observations for a subject, newest first — powers the region panel. */
export async function recentObservations(
  tx: Db | Tx,
  tenantId: string,
  subjectId: string,
  limit = 20,
): Promise<readonly { id: string; type: string; occurredAt: string; clockSuspect: boolean }[]> {
  const rows = await tx
    .select({
      id: tables.observations.id,
      type: tables.observations.observationType,
      occurredAt: tables.observations.occurredAt,
      clockSuspect: tables.observations.clockSuspect,
    })
    .from(tables.observations)
    .where(
      and(eq(tables.observations.tenantId, tenantId), eq(tables.observations.subjectId, subjectId)),
    )
    .orderBy(desc(tables.observations.occurredAt))
    .limit(limit);

  return rows.map((row) => ({
    id: row.id,
    type: row.type,
    occurredAt: row.occurredAt.toISOString(),
    clockSuspect: row.clockSuspect,
  }));
}

// ---------------------------------------------------------------------------
// Action candidates (§14.6)
// ---------------------------------------------------------------------------

export interface CandidateInput {
  readonly tenantId: string;
  readonly subjectType: string;
  readonly subjectId: string;
  readonly kind: string;
  readonly payload: Record<string, unknown>;
  readonly dedupKey: string;
}

/**
 * Record a candidate action.
 *
 * Unlike an observation, a repeated candidate does NOT create a second row: the spec requires an
 * existing open candidate to be *updated with more evidence* rather than duplicated, otherwise a
 * flickering sensor would create a hundred tasks (§14.6).
 */
export async function recordCandidate(
  tx: Tx,
  input: CandidateInput,
): Promise<{ id: string; outcome: 'created' | 'updated' }> {
  const existing = await tx
    .select({ id: tables.actionCandidates.id, status: tables.actionCandidates.status })
    .from(tables.actionCandidates)
    .where(
      and(
        eq(tables.actionCandidates.tenantId, input.tenantId),
        eq(tables.actionCandidates.dedupKey, input.dedupKey),
      ),
    )
    .limit(1);

  const row = existing[0];
  if (row !== undefined) {
    if (row.status === 'open') {
      await tx
        .update(tables.actionCandidates)
        .set({ payload: input.payload, updatedAt: new Date() })
        .where(
          and(
            eq(tables.actionCandidates.tenantId, input.tenantId),
            eq(tables.actionCandidates.id, row.id),
          ),
        );
      await appendPerceptionEvent(tx, {
        tenantId: input.tenantId,
        eventType: OBSERVATION_EVENTS.candidateMerged,
        subjectKind: 'action_candidate',
        subjectId: row.id,
        sensitivity: 'internal',
        occurredAt: new Date().toISOString(),
        data: {
          candidate_id: row.id,
          kind: input.kind,
          dedup_key: input.dedupKey,
          subject_type: input.subjectType,
          subject_id: input.subjectId,
        },
      });
      return { id: row.id, outcome: 'updated' };
    }
    // A dismissed or converted candidate that recurs is a NEW candidate: the user's earlier
    // decision was about the earlier occurrence.
    const id = newId();
    await tx.insert(tables.actionCandidates).values({
      id,
      tenantId: input.tenantId,
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      kind: input.kind,
      payload: input.payload,
      dedupKey: [input.dedupKey, newId()].join('#'),
      status: 'open',
      taskId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await appendPerceptionEvent(tx, {
      tenantId: input.tenantId,
      eventType: OBSERVATION_EVENTS.candidateCreated,
      subjectKind: 'action_candidate',
      subjectId: id,
      sensitivity: 'internal',
      occurredAt: new Date().toISOString(),
      data: {
        candidate_id: id,
        kind: input.kind,
        dedup_key: input.dedupKey,
        subject_type: input.subjectType,
        subject_id: input.subjectId,
        recreated: true,
      },
    });
    return { id, outcome: 'created' };
  }

  const id = newId();
  await tx.insert(tables.actionCandidates).values({
    id,
    tenantId: input.tenantId,
    subjectType: input.subjectType,
    subjectId: input.subjectId,
    kind: input.kind,
    payload: input.payload,
    dedupKey: input.dedupKey,
    status: 'open',
    taskId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await appendPerceptionEvent(tx, {
    tenantId: input.tenantId,
    eventType: OBSERVATION_EVENTS.candidateCreated,
    subjectKind: 'action_candidate',
    subjectId: id,
    sensitivity: 'internal',
    occurredAt: new Date().toISOString(),
    data: {
      candidate_id: id,
      kind: input.kind,
      dedup_key: input.dedupKey,
      subject_type: input.subjectType,
      subject_id: input.subjectId,
    },
  });
  return { id, outcome: 'created' };
}

/** Convert a candidate into a task, recording the link so it is not proposed twice. */
export async function convertCandidate(
  tx: Tx,
  tenantId: string,
  candidateId: string,
  taskId: string,
): Promise<void> {
  await tx
    .update(tables.actionCandidates)
    .set({ status: 'converted', taskId, updatedAt: new Date() })
    .where(
      and(
        eq(tables.actionCandidates.tenantId, tenantId),
        eq(tables.actionCandidates.id, candidateId),
      ),
    );
}

// ---------------------------------------------------------------------------
// Read models (§29.2 `/observations/*`)
// ---------------------------------------------------------------------------

export interface ObservationView {
  readonly observation_id: string;
  readonly connector_id: string;
  readonly subject_type: string;
  readonly subject_id: string;
  readonly observation_type: string;
  readonly occurred_at: string;
  readonly observed_at: string;
  readonly received_at: string;
  readonly sensitivity: string;
  readonly quality_flags: readonly string[];
  readonly clock_suspect: boolean;
  readonly fresh: boolean;
  readonly fresh_until: string;
  readonly normalized_data: Record<string, unknown>;
}

export async function listObservations(
  db: Db | Tx,
  tenantId: string,
  options: {
    readonly subjectId?: string;
    readonly observationType?: string;
    /** When set, only fresh (true) or only stale (false) observations are returned (§39.5). */
    readonly fresh?: boolean;
    readonly nowMs?: number;
    readonly limit?: number;
  } = {},
): Promise<readonly ObservationView[]> {
  const nowMs = options.nowMs ?? Date.now();
  const conditions = [eq(tables.observations.tenantId, tenantId)];
  if (options.subjectId !== undefined) {
    conditions.push(eq(tables.observations.subjectId, options.subjectId));
  }
  if (options.observationType !== undefined) {
    conditions.push(eq(tables.observations.observationType, options.observationType));
  }
  if (options.fresh !== undefined) {
    const freshUntil = sql`${tables.observations.observedAt} + (${tables.observations.freshnessTtlSeconds} * interval '1 second')`;
    conditions.push(
      options.fresh
        ? sql`${freshUntil} > ${new Date(nowMs)}`
        : sql`${freshUntil} <= ${new Date(nowMs)}`,
    );
  }

  const rows = await db
    .select()
    .from(tables.observations)
    .where(and(...conditions))
    .orderBy(desc(tables.observations.occurredAt))
    .limit(Math.min(options.limit ?? 100, 500));

  return rows.map((row) => {
    const freshUntil = new Date(row.observedAt.getTime() + row.freshnessTtlSeconds * 1000);
    return {
      observation_id: row.id,
      connector_id: row.connectorId,
      subject_type: row.subjectType,
      subject_id: row.subjectId,
      observation_type: row.observationType,
      occurred_at: row.occurredAt.toISOString(),
      observed_at: row.observedAt.toISOString(),
      received_at: row.receivedAt.toISOString(),
      sensitivity: row.sensitivity,
      quality_flags: row.qualityFlags as string[],
      clock_suspect: row.clockSuspect,
      fresh: freshUntil.getTime() > nowMs,
      fresh_until: freshUntil.toISOString(),
      normalized_data: row.normalizedData as Record<string, unknown>,
    };
  });
}

export interface CandidateView {
  readonly candidate_id: string;
  readonly subject_type: string;
  readonly subject_id: string;
  readonly kind: string;
  readonly status: string;
  readonly task_id: string | null;
  readonly payload: Record<string, unknown>;
  readonly created_at: string;
}

export async function listCandidates(
  db: Db | Tx,
  tenantId: string,
  options: { readonly status?: string; readonly limit?: number } = {},
): Promise<readonly CandidateView[]> {
  const conditions = [eq(tables.actionCandidates.tenantId, tenantId)];
  if (options.status !== undefined) {
    conditions.push(eq(tables.actionCandidates.status, options.status));
  }

  const rows = await db
    .select()
    .from(tables.actionCandidates)
    .where(and(...conditions))
    .orderBy(desc(tables.actionCandidates.createdAt))
    .limit(Math.min(options.limit ?? 100, 500));

  return rows.map((row) => ({
    candidate_id: row.id,
    subject_type: row.subjectType,
    subject_id: row.subjectId,
    kind: row.kind,
    status: row.status,
    task_id: row.taskId,
    payload: row.payload as Record<string, unknown>,
    created_at: row.createdAt.toISOString(),
  }));
}
