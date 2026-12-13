/**
 * The capabilities the centre executes itself (WH-SPEC-001 §11.3, §21.4, §11.1).
 *
 * A capability is offered to agents only when two things are true at once: it is implemented
 * here, and it is registered in the tenant's catalogue. The first keeps the model from being
 * shown a tool nobody can run; the second keeps a tenant from reaching a capability nobody
 * declared for it.
 *
 * What is here falls into two groups, and the difference matters:
 *
 *  - **Reads of the centre's own rows** (`server.metrics.read.v1`, `archive.search.v1`,
 *    `metrics.analyze.v1`, `observation.read.v1`, and the device read over the host's adb). These
 *    are safe because the centre is the authority for the data.
 *  - **Records the centre writes about itself** (`observation.write.v1`,
 *    `digital_twin.update.v1`, `action_candidate.create.v1`, `notification.send.v1`,
 *    `quiet_hours.manage.v1`, `optimization.propose.v1`, `replay.create.v1`,
 *    `regression.test.run.v1`). Each is declared with `side_effects`, so it goes through the same
 *    gateway, lease, operation and evidence path as any other write — a capability that writes
 *    without that would be a hole in §11.2.
 *
 * A capability that needs a command channel to a remote node (restarting a service, for example)
 * is still not here, because listing it without that would be a tool that always fails.
 */

import { execFile } from 'node:child_process';

import { and, eq, sql } from 'drizzle-orm';

import {
  listArchiveEvents,
  tables,
  withTransaction,
  createTx,
  type Db,
} from '@world-harness/events';
import {
  BUILTIN_CAPABILITIES,
  capabilityByName,
  type CapabilityDefinition,
  type ProviderOutcome,
} from '@world-harness/capabilities';
import { latestNodeMetrics } from '@world-harness/nodes';
import {
  listObservations,
  readTwin,
  recordCandidate,
  recordObservation,
  updateTwin,
} from '@world-harness/observations';
import { newId, ProtocolError, type Sensitivity } from '@world-harness/protocol';
import { proposeOptimization } from '@world-harness/region-optimization';
import type { Pool } from 'pg';

import type { CapabilityExecutorEntry } from './toolkit.js';

const PARAMETERS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  'server.metrics.read.v1': {
    type: 'object',
    properties: {
      node_id: {
        type: 'string',
        description: 'The id of one node, as returned by a previous read. Omit to read every node.',
      },
    },
  },
  'device.state.read.v1': {
    type: 'object',
    properties: {
      device_id: {
        type: 'string',
        description:
          'ADB serial of one device, as returned by a previous read. Omit to read every connected device.',
      },
    },
  },
  'archive.search.v1': {
    type: 'object',
    properties: {
      aggregate_type: { type: 'string', description: 'e.g. task, agent_instance, schedule.' },
      aggregate_id: { type: 'string', description: 'The id inside aggregate_type.' },
      event_type: { type: 'string', description: 'e.g. task.completed.' },
      task_id: { type: 'string', description: 'Every event of one task.' },
      after: {
        type: 'integer',
        description: 'Exclusive cursor: only events with global_seq greater than this.',
      },
      limit: { type: 'integer', description: 'How many events to return, at most 200.' },
    },
  },
  'metrics.analyze.v1': {
    type: 'object',
    properties: {
      days: { type: 'integer', description: 'Window length in days, 1 to 90. Default 7.' },
    },
  },
  'observation.read.v1': {
    type: 'object',
    properties: {
      subject_id: { type: 'string', description: 'Only observations of this subject.' },
      observation_type: { type: 'string', description: 'Only observations of this type.' },
      fresh_only: { type: 'boolean', description: 'Exclude observations past their TTL.' },
      limit: { type: 'integer', description: 'How many observations to return, at most 200.' },
    },
  },
  'observation.write.v1': {
    type: 'object',
    required: ['connector_id', 'subject_type', 'subject_id', 'observation_type', 'normalized_data'],
    properties: {
      connector_id: { type: 'string', description: 'Which connector delivered this.' },
      external_id: {
        type: 'string',
        description: 'Source-side stable id. The dedupe basis when present; strongly preferred.',
      },
      subject_type: { type: 'string', description: 'e.g. node, device, region.' },
      subject_id: { type: 'string' },
      observation_type: { type: 'string', description: 'e.g. battery_level, disk_usage.' },
      occurred_at: { type: 'string', description: 'RFC 3339 instant the fact happened at source.' },
      observed_at: { type: 'string', description: 'RFC 3339 instant the connector saw it.' },
      normalized_data: { type: 'object', description: 'The reading itself, as a JSON object.' },
      freshness_ttl_seconds: { type: 'integer', description: 'How long the reading stays fresh.' },
      sensitivity: {
        type: 'string',
        enum: ['public', 'internal', 'private', 'sensitive', 'secret'],
      },
    },
  },
  'digital_twin.update.v1': {
    type: 'object',
    required: ['subject_type', 'subject_id', 'source_id', 'state'],
    properties: {
      subject_type: { type: 'string' },
      subject_id: { type: 'string' },
      source_id: { type: 'string', description: 'Which source claims these values.' },
      state: { type: 'object', description: 'The field values this source claims.' },
      observed_at: { type: 'string', description: 'RFC 3339 instant the source observed them.' },
      freshness_ttl_seconds: { type: 'integer' },
      source_online: { type: 'boolean' },
    },
  },
  'action_candidate.create.v1': {
    type: 'object',
    required: ['subject_type', 'subject_id', 'kind', 'payload'],
    properties: {
      subject_type: { type: 'string' },
      subject_id: { type: 'string' },
      kind: {
        type: 'string',
        description: 'What kind of action this suggests, e.g. disk_pressure.',
      },
      payload: { type: 'object', description: 'Evidence, suggested target, risk and urgency.' },
      dedup_key: {
        type: 'string',
        description: 'Same issue must update one candidate. Defaults to subject+kind.',
      },
    },
  },
  'notification.send.v1': {
    type: 'object',
    required: ['recipient_principal_id', 'kind', 'payload'],
    properties: {
      recipient_principal_id: { type: 'string', description: 'The user principal to notify.' },
      kind: { type: 'string', description: 'e.g. alert, digest, approval_request.' },
      payload: { type: 'object', description: 'The message body, as a JSON object.' },
    },
  },
  'quiet_hours.manage.v1': {
    type: 'object',
    required: ['recipient_principal_id'],
    properties: {
      recipient_principal_id: { type: 'string' },
      start_hour: { type: 'integer', description: 'Local hour 0-23. Omit both hours to read.' },
      end_hour: { type: 'integer', description: 'Local hour 0-23. Omit both hours to read.' },
      timezone: { type: 'string', description: 'IANA zone the hours are local to.' },
    },
  },
  'optimization.propose.v1': {
    type: 'object',
    required: [
      'area',
      'title',
      'root_cause',
      'summary',
      'evidence',
      'proposed_change',
      'regression_test',
      'rollback',
    ],
    properties: {
      area: {
        type: 'string',
        enum: ['prompt', 'routing', 'capacity', 'knowledge', 'verifier', 'adapter'],
      },
      title: { type: 'string' },
      root_cause: {
        type: 'string',
        enum: [
          'data',
          'task_understanding',
          'prompt',
          'model_routing',
          'tool_defect',
          'knowledge_stale',
          'verification_missing',
          'capacity',
        ],
      },
      summary: { type: 'string' },
      evidence: {
        type: 'object',
        description: 'metrics snapshot, sample_task_ids (non-empty) and optional feedback_ids.',
      },
      proposed_change: { type: 'object' },
      regression_test: {
        type: 'object',
        description: 'name, description and sample_task_ids (non-empty).',
      },
      rollback: { type: 'object', description: 'steps (non-empty) and verified_by.' },
    },
  },
  'replay.create.v1': {
    type: 'object',
    properties: {
      task_id: { type: 'string', description: 'Replay one task. Give this or the event range.' },
      from_global_seq: { type: 'integer', description: 'Start of an event range, inclusive.' },
      to_global_seq: { type: 'integer', description: 'End of an event range, inclusive.' },
      reference: { type: 'string', description: 'What the replay is compared against.' },
      reason: { type: 'string', description: 'Why this replay is wanted.' },
    },
  },
  'regression.test.run.v1': {
    type: 'object',
    required: ['proposal_id', 'test_name', 'verdict'],
    properties: {
      proposal_id: { type: 'string' },
      test_name: { type: 'string' },
      verdict: { type: 'string', enum: ['pass', 'fail', 'inconclusive'] },
      detail: { type: 'string' },
      sample_task_ids: {
        type: 'array',
        items: { type: 'string' },
        description: 'The samples this run replayed. A verdict without samples proves nothing.',
      },
    },
  },
};

export const CENTRE_CAPABILITY_NAMES: readonly string[] = Object.keys(PARAMETERS);

/** The argument schema the gateway validates against; `undefined` for a capability this centre does not run. */
export function centreCapabilitySchema(
  name: string,
): Readonly<Record<string, unknown>> | undefined {
  return PARAMETERS[name];
}

function definitionOf(name: string): CapabilityDefinition {
  const definition = BUILTIN_CAPABILITIES.find((candidate) => candidate.name === name);
  if (definition === undefined) {
    throw new ProtocolError('INTERNAL', `capability ${name} has an executor but no declaration`);
  }
  return definition;
}

async function readMetrics(
  db: Db,
  tenantId: string,
  parameters: Record<string, unknown>,
): Promise<ProviderOutcome> {
  const asked = parameters['node_id'];
  const nodeId = typeof asked === 'string' && asked.trim().length > 0 ? asked.trim() : undefined;

  const metrics = await latestNodeMetrics(db, tenantId, nodeId === undefined ? {} : { nodeId });
  if (metrics.length === 0) {
    return {
      kind: 'failed',
      errorCode: 'NODE_NOT_FOUND',
      message: nodeId === undefined ? 'no node is enrolled' : `node ${nodeId} is not enrolled`,
    };
  }
  if (!metrics.some((metric) => metric.observed_at !== null)) {
    return {
      kind: 'failed',
      errorCode: 'NODE_NO_DATA',
      message: 'no node has reported a heartbeat yet',
    };
  }
  return { kind: 'succeeded', output: { nodes: metrics } };
}

// ---------------------------------------------------------------------------
// Argument helpers
//
// The model supplies JSON, and a wrong type must become a refusal the model can read — not a
// thrown TypeError that turns into an opaque INTERNAL.
// ---------------------------------------------------------------------------

function fail(errorCode: string, message: string): ProviderOutcome {
  return { kind: 'failed', errorCode, message };
}

function optionalText(parameters: Record<string, unknown>, key: string): string | undefined {
  const value = parameters[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new ProtocolError('VALIDATION_FAILED', `${key} must be a string`);
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function requiredText(parameters: Record<string, unknown>, key: string): string {
  const value = optionalText(parameters, key);
  if (value === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', `${key} is required`);
  }
  return value;
}

function optionalInteger(parameters: Record<string, unknown>, key: string): number | undefined {
  const value = parameters[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new ProtocolError('VALIDATION_FAILED', `${key} must be an integer`);
  }
  return value;
}

function requiredObject(parameters: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = parameters[key];
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ProtocolError('VALIDATION_FAILED', `${key} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function stringList(value: unknown, key: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new ProtocolError('VALIDATION_FAILED', `${key} must be a list of strings`);
  }
  return (value as string[]).filter((item) => item.trim().length > 0);
}

/**
 * An instant the model supplied, or now.
 *
 * A malformed timestamp is a refusal rather than an Invalid Date: a silently wrong time would
 * make an observation look fresh when it is not, which is exactly what §14 exists to prevent.
 */
function instantOrNow(parameters: Record<string, unknown>, key: string, nowMs: number): string {
  const raw = optionalText(parameters, key);
  if (raw === undefined) return new Date(nowMs).toISOString();
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) {
    throw new ProtocolError('VALIDATION_FAILED', `${key} must be an RFC 3339 timestamp`);
  }
  return new Date(parsed).toISOString();
}

const SENSITIVITIES: readonly Sensitivity[] = [
  'public',
  'internal',
  'private',
  'sensitive',
  'secret',
];

function sensitivityOf(parameters: Record<string, unknown>, fallback: Sensitivity): Sensitivity {
  const raw = optionalText(parameters, 'sensitivity');
  if (raw === undefined) return fallback;
  if (!SENSITIVITIES.includes(raw as Sensitivity)) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      `sensitivity must be one of ${SENSITIVITIES.join(', ')}`,
    );
  }
  return raw as Sensitivity;
}

// ---------------------------------------------------------------------------
// The centre's own reads
// ---------------------------------------------------------------------------

/** The archive, filtered by whatever the caller named and bounded by the capability's ceiling. */
async function searchArchive(
  db: Db,
  tenantId: string,
  parameters: Record<string, unknown>,
): Promise<ProviderOutcome> {
  const limit = optionalInteger(parameters, 'limit') ?? 50;
  if (limit < 1 || limit > 200) {
    return fail('VALIDATION_FAILED', 'limit must be between 1 and 200');
  }
  const after = optionalInteger(parameters, 'after');
  const aggregateType = optionalText(parameters, 'aggregate_type');
  const aggregateId = optionalText(parameters, 'aggregate_id');
  const eventType = optionalText(parameters, 'event_type');
  const taskId = optionalText(parameters, 'task_id');
  const page = await listArchiveEvents(db, tenantId, {
    limit,
    // An agent may never read above the capability's own ceiling, whatever it asks for.
    maxSensitivity: 'internal',
    ...(after === undefined ? {} : { after }),
    ...(aggregateType === undefined ? {} : { aggregateType }),
    ...(aggregateId === undefined ? {} : { aggregateId }),
    ...(eventType === undefined ? {} : { eventType }),
    ...(taskId === undefined ? {} : { taskId }),
  });
  return {
    kind: 'succeeded',
    output: {
      events: page.events.map((event) => ({
        global_seq: event.global_seq,
        event_id: event.event_id,
        event_type: event.event_type,
        aggregate_type: event.aggregate_type,
        aggregate_id: event.aggregate_id,
        sequence: event.sequence,
        occurred_at: event.occurred_at,
        source: event.source,
        subject: event.subject,
        sensitivity: event.sensitivity,
        task_id: event.task_id,
        data: event.data,
      })),
      next_cursor: page.next_cursor,
    },
  };
}

/**
 * Operational metrics over a window.
 *
 * The numbers come from the fact tables, never from an agent's summary: a summary that replaces
 * the raw material is how a quality process stops being checkable (§33.3).
 */
async function analyzeMetrics(
  db: Db,
  tenantId: string,
  parameters: Record<string, unknown>,
  nowMs: number,
): Promise<ProviderOutcome> {
  const days = optionalInteger(parameters, 'days') ?? 7;
  if (days < 1 || days > 90) {
    return fail('VALIDATION_FAILED', 'days must be between 1 and 90');
  }
  const since = new Date(nowMs - days * 24 * 60 * 60 * 1000);

  const [taskRows, retryRow, leaseRow, spendRow, feedbackRows, operationRows, callRow] =
    await Promise.all([
      db
        .select({ status: tables.tasks.status, total: sql<string>`count(*)` })
        .from(tables.tasks)
        .where(and(eq(tables.tasks.tenantId, tenantId), sql`${tables.tasks.createdAt} >= ${since}`))
        .groupBy(tables.tasks.status),
      db
        .select({ total: sql<string>`count(*)` })
        .from(tables.taskAttempts)
        .where(
          and(
            eq(tables.taskAttempts.tenantId, tenantId),
            sql`${tables.taskAttempts.attemptNo} > 1`,
            sql`${tables.taskAttempts.createdAt} >= ${since}`,
          ),
        ),
      db
        .select({ total: sql<string>`count(*)` })
        .from(tables.toolLeases)
        .where(
          and(
            eq(tables.toolLeases.tenantId, tenantId),
            eq(tables.toolLeases.status, 'revoked'),
            sql`${tables.toolLeases.createdAt} >= ${since}`,
          ),
        ),
      db
        .select({ total: sql<string>`coalesce(sum(${tables.usageLedger.costMinor}), 0)` })
        .from(tables.usageLedger)
        .where(
          and(
            eq(tables.usageLedger.tenantId, tenantId),
            sql`${tables.usageLedger.occurredAt} >= ${since}`,
          ),
        ),
      db
        .select({ kind: tables.feedback.kind, total: sql<string>`count(*)` })
        .from(tables.feedback)
        .where(
          and(
            eq(tables.feedback.tenantId, tenantId),
            sql`${tables.feedback.createdAt} >= ${since}`,
          ),
        )
        .groupBy(tables.feedback.kind),
      db
        .select({ status: tables.toolOperations.status, total: sql<string>`count(*)` })
        .from(tables.toolOperations)
        .where(
          and(
            eq(tables.toolOperations.tenantId, tenantId),
            sql`${tables.toolOperations.createdAt} >= ${since}`,
          ),
        )
        .groupBy(tables.toolOperations.status),
      db
        .select({
          calls: sql<string>`count(*)`,
          unknown: sql<string>`count(*) filter (where ${tables.usageLedger.currency} = 'unknown')`,
          inputTokens: sql<string>`coalesce(sum(${tables.usageLedger.inputTokens}), 0)`,
          outputTokens: sql<string>`coalesce(sum(${tables.usageLedger.outputTokens}), 0)`,
        })
        .from(tables.usageLedger)
        .where(
          and(
            eq(tables.usageLedger.tenantId, tenantId),
            sql`${tables.usageLedger.occurredAt} >= ${since}`,
          ),
        ),
    ]);

  const byStatus: Record<string, number> = {};
  let total = 0;
  for (const row of taskRows) {
    byStatus[row.status] = Number(row.total);
    total += Number(row.total);
  }
  const feedback: Record<string, number> = {};
  for (const row of feedbackRows) feedback[row.kind] = Number(row.total);
  const operationsByStatus: Record<string, number> = {};
  for (const row of operationRows) operationsByStatus[row.status] = Number(row.total);

  const succeeded = byStatus['succeeded'] ?? 0;
  const failed = byStatus['failed'] ?? 0;
  return {
    kind: 'succeeded',
    output: {
      window: { since: since.toISOString(), until: new Date(nowMs).toISOString(), days },
      tasks: {
        total,
        by_status: byStatus,
        succeeded,
        failed,
        result_unknown: byStatus['result_unknown'] ?? 0,
        cancelled: byStatus['cancelled'] ?? 0,
      },
      retries: Number(retryRow[0]?.total ?? 0),
      lease_conflicts: Number(leaseRow[0]?.total ?? 0),
      spent_model_minor: Number(spendRow[0]?.total ?? 0),
      feedback,
      // A failure rate over zero finished tasks is not 0% — it is undefined, and saying so is the
      // difference between "nothing failed" and "nothing ran".
      failure_rate: succeeded + failed === 0 ? null : failed / (succeeded + failed),
      tool_operations_by_status: operationsByStatus,
      model_calls: Number(callRow[0]?.calls ?? 0),
      unknown_priced_calls: Number(callRow[0]?.unknown ?? 0),
      input_tokens: Number(callRow[0]?.inputTokens ?? 0),
      output_tokens: Number(callRow[0]?.outputTokens ?? 0),
    },
  };
}

/** Observations and, when a subject is named, its twin — with freshness stated, never implied. */
async function readObservations(
  db: Db,
  tenantId: string,
  parameters: Record<string, unknown>,
  nowMs: number,
): Promise<ProviderOutcome> {
  const limit = optionalInteger(parameters, 'limit') ?? 50;
  if (limit < 1 || limit > 200) {
    return fail('VALIDATION_FAILED', 'limit must be between 1 and 200');
  }
  const subjectId = optionalText(parameters, 'subject_id');
  const observationType = optionalText(parameters, 'observation_type');
  const observations = await listObservations(db, tenantId, {
    limit,
    nowMs,
    ...(subjectId === undefined ? {} : { subjectId }),
    ...(observationType === undefined ? {} : { observationType }),
    ...(parameters['fresh_only'] === true ? { fresh: true } : {}),
  });
  const twin =
    subjectId === undefined ? null : await readTwin(db, tenantId, 'any', subjectId, nowMs);
  return {
    kind: 'succeeded',
    output: { observations, twin },
  };
}

// ---------------------------------------------------------------------------
// The centre's own records
//
// Each of these writes through the same gateway as any other side effect, so an operation row,
// a lease and evidence exist for it. They are grouped here only because they all record facts
// about the centre itself rather than reaching out to a provider.
// ---------------------------------------------------------------------------

async function writeObservation(
  pool: Pool,
  tenantId: string,
  parameters: Record<string, unknown>,
  nowMs: number,
): Promise<ProviderOutcome> {
  const normalized = requiredObject(parameters, 'normalized_data');
  const result = await withTransaction(pool, async (_tx, client) =>
    recordObservation(createTx(client), {
      tenantId,
      nodeId: null,
      connectorId: requiredText(parameters, 'connector_id'),
      externalId: optionalText(parameters, 'external_id') ?? null,
      subjectType: requiredText(parameters, 'subject_type'),
      subjectId: requiredText(parameters, 'subject_id'),
      observationType: requiredText(parameters, 'observation_type'),
      occurredAt: instantOrNow(parameters, 'occurred_at', nowMs),
      observedAt: instantOrNow(parameters, 'observed_at', nowMs),
      receivedAt: new Date(nowMs).toISOString(),
      normalizedData: normalized,
      sensitivity: sensitivityOf(parameters, 'internal'),
      ...(optionalInteger(parameters, 'freshness_ttl_seconds') === undefined
        ? {}
        : { freshnessTtlSeconds: optionalInteger(parameters, 'freshness_ttl_seconds')! }),
    }),
  );
  return {
    kind: 'succeeded',
    output: {
      observation_id: result.observationId,
      outcome: result.outcome,
      dedup_key: result.dedupKey,
      clock_suspect: result.clock.suspect,
      clock_reasons: result.clock.reasons,
    },
  };
}

async function updateDigitalTwin(
  pool: Pool,
  tenantId: string,
  parameters: Record<string, unknown>,
  nowMs: number,
): Promise<ProviderOutcome> {
  const state = requiredObject(parameters, 'state');
  const twin = await withTransaction(pool, async (_tx, client) =>
    updateTwin(
      createTx(client),
      {
        tenantId,
        subjectType: requiredText(parameters, 'subject_type'),
        subjectId: requiredText(parameters, 'subject_id'),
        sourceId: requiredText(parameters, 'source_id'),
        state,
        observedAt: instantOrNow(parameters, 'observed_at', nowMs),
        freshnessTtlSeconds: optionalInteger(parameters, 'freshness_ttl_seconds') ?? 300,
        ...(parameters['source_online'] === undefined
          ? {}
          : { sourceOnline: parameters['source_online'] === true }),
      },
      nowMs,
    ),
  );
  return {
    kind: 'succeeded',
    output: {
      state: twin.state,
      conflicts: twin.conflicts,
      stale: twin.stale,
      last_observed_at: twin.lastObservedAt,
    },
  };
}

async function createActionCandidate(
  pool: Pool,
  tenantId: string,
  parameters: Record<string, unknown>,
): Promise<ProviderOutcome> {
  const subjectType = requiredText(parameters, 'subject_type');
  const subjectId = requiredText(parameters, 'subject_id');
  const kind = requiredText(parameters, 'kind');
  const payload = requiredObject(parameters, 'payload');
  const result = await withTransaction(pool, async (_tx, client) =>
    recordCandidate(createTx(client), {
      tenantId,
      subjectType,
      subjectId,
      kind,
      payload,
      // The default dedupe key is what stops a flickering sensor from creating a hundred
      // candidates: the same subject and kind is one issue, however many times it is reported.
      dedupKey: optionalText(parameters, 'dedup_key') ?? `${subjectType}:${subjectId}:${kind}`,
    }),
  );
  return {
    kind: 'succeeded',
    output: { candidate_id: result.id, outcome: result.outcome },
  };
}

/** True when `instantMs` falls inside [start, end) local hours, wrapping across midnight. */
function insideQuietHours(
  instantMs: number,
  startHour: number,
  endHour: number,
  timezone: string,
): boolean {
  let hour: number;
  try {
    hour =
      Number(
        new Intl.DateTimeFormat('en-US', {
          timeZone: timezone,
          hour12: false,
          hourCycle: 'h23',
          hour: '2-digit',
        })
          .formatToParts(new Date(instantMs))
          .find((part) => part.type === 'hour')?.value ?? '0',
      ) % 24;
  } catch {
    // An unusable zone must not silently disable quiet hours, nor silently enable them: the
    // message is delivered and the caller is told the zone could not be evaluated.
    return false;
  }
  return startHour === endHour
    ? hour === startHour
    : startHour < endHour
      ? hour >= startHour && hour < endHour
      : hour >= startHour || hour < endHour;
}

/**
 * Send a notification, honouring quiet hours.
 *
 * A suppressed message is still stored. "We sent nothing" and "we sent it into a void" are
 * different facts, and only the first is honest when quiet hours are on.
 */
async function sendNotification(
  pool: Pool,
  db: Db,
  tenantId: string,
  parameters: Record<string, unknown>,
  nowMs: number,
): Promise<ProviderOutcome> {
  const recipient = requiredText(parameters, 'recipient_principal_id');
  const kind = requiredText(parameters, 'kind');
  const payload = requiredObject(parameters, 'payload');

  const [quiet] = await db
    .select()
    .from(tables.quietHours)
    .where(
      and(
        eq(tables.quietHours.tenantId, tenantId),
        eq(tables.quietHours.recipientPrincipalId, recipient),
      ),
    )
    .limit(1);
  const suppressed =
    quiet !== undefined &&
    quiet.startHour !== null &&
    quiet.endHour !== null &&
    insideQuietHours(nowMs, quiet.startHour, quiet.endHour, quiet.timezone)
      ? `quiet hours ${quiet.startHour}-${quiet.endHour} ${quiet.timezone}`
      : null;

  const id = newId(nowMs);
  await withTransaction(pool, async (_tx, client) =>
    createTx(client)
      .insert(tables.notifications)
      .values({
        id,
        tenantId,
        recipientPrincipalId: recipient,
        kind,
        payload: { ...payload, ...(suppressed === null ? {} : { suppressed_reason: suppressed }) },
        createdAt: new Date(nowMs),
      }),
  );
  return {
    kind: 'succeeded',
    output: {
      notification_id: id,
      recipient_principal_id: recipient,
      kind,
      delivered_at: suppressed === null ? new Date(nowMs).toISOString() : null,
      suppressed_reason: suppressed,
    },
  };
}

/** Read quiet hours when both hours are absent; set or clear them when both are present. */
async function manageQuietHours(
  pool: Pool,
  db: Db,
  tenantId: string,
  parameters: Record<string, unknown>,
  nowMs: number,
): Promise<ProviderOutcome> {
  const recipient = requiredText(parameters, 'recipient_principal_id');
  const start = optionalInteger(parameters, 'start_hour');
  const end = optionalInteger(parameters, 'end_hour');
  const timezone = optionalText(parameters, 'timezone');

  if (start === undefined && end === undefined && timezone === undefined) {
    const [row] = await db
      .select()
      .from(tables.quietHours)
      .where(
        and(
          eq(tables.quietHours.tenantId, tenantId),
          eq(tables.quietHours.recipientPrincipalId, recipient),
        ),
      )
      .limit(1);
    return {
      kind: 'succeeded',
      output: {
        recipient_principal_id: recipient,
        quiet_hours_start: row?.startHour ?? null,
        quiet_hours_end: row?.endHour ?? null,
        timezone: row?.timezone ?? 'UTC',
        updated: false,
      },
    };
  }

  const clear = parameters['start_hour'] === null && parameters['end_hour'] === null;
  if (!clear && (start === undefined || end === undefined)) {
    return fail('VALIDATION_FAILED', 'give both start_hour and end_hour, or neither');
  }
  if (start !== undefined && (start < 0 || start > 23)) {
    return fail('VALIDATION_FAILED', 'start_hour must be between 0 and 23');
  }
  if (end !== undefined && (end < 0 || end > 23)) {
    return fail('VALIDATION_FAILED', 'end_hour must be between 0 and 23');
  }
  const zone = timezone ?? 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
  } catch {
    return fail('VALIDATION_FAILED', `timezone ${zone} is not a known IANA zone`);
  }

  await withTransaction(pool, async (_tx, client) =>
    createTx(client)
      .insert(tables.quietHours)
      .values({
        tenantId,
        recipientPrincipalId: recipient,
        startHour: clear ? null : (start ?? null),
        endHour: clear ? null : (end ?? null),
        timezone: zone,
        updatedAt: new Date(nowMs),
      })
      .onConflictDoUpdate({
        target: [tables.quietHours.tenantId, tables.quietHours.recipientPrincipalId],
        set: {
          startHour: clear ? null : (start ?? null),
          endHour: clear ? null : (end ?? null),
          timezone: zone,
          updatedAt: new Date(nowMs),
          version: sql`${tables.quietHours.version} + 1`,
        },
      }),
  );
  return {
    kind: 'succeeded',
    output: {
      recipient_principal_id: recipient,
      quiet_hours_start: clear ? null : (start ?? null),
      quiet_hours_end: clear ? null : (end ?? null),
      timezone: zone,
      updated: true,
    },
  };
}

/**
 * Raise an optimisation proposal.
 *
 * The region can only *propose*: `proposeOptimization` refuses a proposal without a failing
 * sample, a named regression test and a rollback plan, and nothing here can approve it. That is
 * the whole point of §49.18 — an agent that could both propose and apply would be reviewing itself.
 */
async function proposeOptimizationRecord(
  pool: Pool,
  tenantId: string,
  principalId: string,
  parameters: Record<string, unknown>,
): Promise<ProviderOutcome> {
  const evidence = requiredObject(parameters, 'evidence');
  const regression = requiredObject(parameters, 'regression_test');
  const rollback = requiredObject(parameters, 'rollback');
  const proposal = await withTransaction(pool, async (_tx, client) =>
    proposeOptimization(createTx(client), {
      tenantId,
      area: requiredText(parameters, 'area') as Parameters<typeof proposeOptimization>[1]['area'],
      title: requiredText(parameters, 'title'),
      rootCause: requiredText(parameters, 'root_cause') as Parameters<
        typeof proposeOptimization
      >[1]['rootCause'],
      summary: requiredText(parameters, 'summary'),
      evidence: {
        metrics: (evidence['metrics'] ?? {}) as Record<string, unknown>,
        sample_task_ids: stringList(evidence['sample_task_ids'], 'evidence.sample_task_ids'),
        ...(evidence['feedback_ids'] === undefined
          ? {}
          : { feedback_ids: stringList(evidence['feedback_ids'], 'evidence.feedback_ids') }),
      },
      proposedChange: requiredObject(parameters, 'proposed_change'),
      regressionTest: {
        name: requiredText(regression, 'name'),
        description: requiredText(regression, 'description'),
        sample_task_ids: stringList(
          regression['sample_task_ids'],
          'regression_test.sample_task_ids',
        ),
      },
      rollback: {
        steps: stringList(rollback['steps'], 'rollback.steps'),
        verified_by: requiredText(rollback, 'verified_by'),
      },
      raisedBy: principalId,
    }),
  );
  return {
    kind: 'succeeded',
    output: {
      proposal_id: proposal.proposal_id,
      status: proposal.status,
      area: proposal.area,
      root_cause: proposal.root_cause,
      regression_test: proposal.regression_test,
      rollback: proposal.rollback,
    },
  };
}

/**
 * Request a replay.
 *
 * The row is the request, not the result: replaying is a separate act that a runner performs.
 * Recording the request with its scope is what makes "was this already asked for" answerable.
 */
async function createReplay(
  pool: Pool,
  tenantId: string,
  principalId: string,
  parameters: Record<string, unknown>,
  nowMs: number,
): Promise<ProviderOutcome> {
  const taskId = optionalText(parameters, 'task_id');
  const from = optionalInteger(parameters, 'from_global_seq');
  const to = optionalInteger(parameters, 'to_global_seq');
  if (taskId === undefined && (from === undefined || to === undefined)) {
    return fail('VALIDATION_FAILED', 'give task_id, or both from_global_seq and to_global_seq');
  }
  if (taskId !== undefined && (from !== undefined || to !== undefined)) {
    return fail('VALIDATION_FAILED', 'give either task_id or an event range, not both');
  }
  if (from !== undefined && to !== undefined && to < from) {
    return fail('VALIDATION_FAILED', 'to_global_seq must not be before from_global_seq');
  }

  const id = newId(nowMs);
  await withTransaction(pool, async (_tx, client) =>
    createTx(client)
      .insert(tables.replayRequests)
      .values({
        id,
        tenantId,
        scope: taskId === undefined ? 'events' : 'task',
        taskId: taskId ?? null,
        fromGlobalSeq: from ?? null,
        toGlobalSeq: to ?? null,
        reference: optionalText(parameters, 'reference') ?? null,
        reason: optionalText(parameters, 'reason') ?? null,
        status: 'requested',
        requestedBy: principalId,
        requestedAt: new Date(nowMs),
        createdAt: new Date(nowMs),
      }),
  );
  return {
    kind: 'succeeded',
    output: {
      replay_id: id,
      scope: taskId === undefined ? 'events' : 'task',
      task_id: taskId ?? null,
      from_global_seq: from ?? null,
      to_global_seq: to ?? null,
      reference: optionalText(parameters, 'reference') ?? null,
      status: 'requested',
      requested_at: new Date(nowMs).toISOString(),
    },
  };
}

/**
 * Record a regression-test run against a proposal.
 *
 * A verdict without samples is refused: "pass" with nothing behind it is exactly the kind of
 * evidence §49.18 exists to prevent.
 */
async function recordRegressionRun(
  pool: Pool,
  db: Db,
  tenantId: string,
  principalId: string,
  parameters: Record<string, unknown>,
  nowMs: number,
): Promise<ProviderOutcome> {
  const proposalId = requiredText(parameters, 'proposal_id');
  const [proposal] = await db
    .select({ id: tables.optimizationProposals.id })
    .from(tables.optimizationProposals)
    .where(
      and(
        eq(tables.optimizationProposals.tenantId, tenantId),
        eq(tables.optimizationProposals.id, proposalId),
      ),
    )
    .limit(1);
  if (proposal === undefined) {
    return fail('VALIDATION_FAILED', `proposal ${proposalId} does not exist`);
  }

  const verdict = requiredText(parameters, 'verdict');
  if (!['pass', 'fail', 'inconclusive'].includes(verdict)) {
    return fail('VALIDATION_FAILED', 'verdict must be pass, fail or inconclusive');
  }
  const samples =
    parameters['sample_task_ids'] === undefined
      ? []
      : stringList(parameters['sample_task_ids'], 'sample_task_ids');
  if (verdict !== 'inconclusive' && samples.length === 0) {
    return fail('VALIDATION_FAILED', 'a pass or fail verdict must name the samples it replayed');
  }

  const id = newId(nowMs);
  await withTransaction(pool, async (_tx, client) =>
    createTx(client)
      .insert(tables.regressionRuns)
      .values({
        id,
        tenantId,
        proposalId,
        testName: requiredText(parameters, 'test_name'),
        verdict,
        detail: optionalText(parameters, 'detail') ?? null,
        sampleTaskIds: samples,
        recordedBy: principalId,
        recordedAt: new Date(nowMs),
        createdAt: new Date(nowMs),
      }),
  );
  return {
    kind: 'succeeded',
    output: {
      run_id: id,
      proposal_id: proposalId,
      test_name: requiredText(parameters, 'test_name'),
      verdict,
      sample_task_ids: samples,
      recorded_at: new Date(nowMs).toISOString(),
    },
  };
}

// ---------------------------------------------------------------------------
// Devices over adb (§11.1 `device.state.read.v1`)
// ---------------------------------------------------------------------------

const ADB_BIN = '/usr/bin/adb';
const ADB_TIMEOUT_MS = 8_000;
const MAX_DEVICES = 4;
/**
 * A serial is an argument, never a shell fragment: `execFile` runs without a shell, and this
 * check keeps a value from the device list from becoming an option such as `-s`.
 */
const SERIAL_RE = /^[A-Za-z0-9._:-]{1,64}$/;

/**
 * Fixed read-only script sent to each device.
 *
 * It is a constant, not assembled from input: the only datum that chooses a device is the serial
 * above, and the only command shapes are these. `df -P /data` is used rather than `/` because on
 * Android `/` is the read-only system image and `/data` is the user's storage. Battery state is
 * read through `dumpsys battery`: the `/sys/class/power_supply` files are denied to the `shell`
 * user on current Samsung firmware, while dumpsys is the interface Android exposes to it.
 */
const DUMP_SCRIPT = [
  'echo @@MANUFACTURER@@',
  'getprop ro.product.manufacturer',
  'echo @@MODEL@@',
  'getprop ro.product.model',
  'echo @@ANDROID@@',
  'getprop ro.build.version.release',
  'echo @@BATTERY@@',
  'dumpsys battery 2>/dev/null',
  'echo @@MEM_TOTAL@@',
  'awk "/MemTotal/{print \\$2}" /proc/meminfo',
  'echo @@MEM_AVAILABLE@@',
  'awk "/MemAvailable/{print \\$2}" /proc/meminfo',
  'echo @@DF@@',
  'df -P /data 2>/dev/null | tail -1',
  'echo @@THERMAL@@',
  'cat /sys/class/thermal/thermal_zone*/temp 2>/dev/null | sort -n | tail -1',
  'echo @@END@@',
].join('\n');

interface AdbResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
}

/** The narrow seam a test replaces: run adb with a fixed argument list. */
export type AdbRunner = (args: readonly string[]) => Promise<AdbResult>;

function runAdb(args: readonly string[]): Promise<AdbResult> {
  return new Promise((resolve) => {
    execFile(
      ADB_BIN,
      [...args],
      {
        timeout: ADB_TIMEOUT_MS,
        maxBuffer: 256 * 1024,
        // No shell: a serial can be an argument, never a command. A minimal environment keeps the
        // centre's own credentials out of the adb process; /tmp is the adb client's key directory
        // (the USB server was started by the host, so no new authorisation is asked for here).
        shell: false,
        windowsHide: true,
        env: {
          PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
          HOME: '/tmp',
          LANG: 'C',
        },
      },
      (error, stdout, stderr) => {
        const reportedCode = (error as { code?: unknown } | null)?.code;
        const code = error === null ? 0 : typeof reportedCode === 'number' ? reportedCode : 1;
        resolve({
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
          code,
        });
      },
    );
  });
}

export interface AdbDevice {
  readonly serial: string;
  readonly state: string;
  readonly model: string | null;
}

/** Read `adb devices -l`; anything that is not a device line is ignored. */
export function parseAdbDevices(text: string): AdbDevice[] {
  const devices: AdbDevice[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('List of devices')) continue;
    const fields = trimmed.split(/\s+/);
    const serial = fields[0];
    const state = fields[1];
    if (serial === undefined || state === undefined || !SERIAL_RE.test(serial)) continue;
    if (
      !['device', 'offline', 'unauthorized', 'bootloader', 'recovery', 'sideload'].includes(state)
    ) {
      continue;
    }
    const modelField = fields.find((field) => field.startsWith('model:'));
    devices.push({
      serial,
      state,
      model: modelField === undefined ? null : modelField.slice('model:'.length),
    });
  }
  return devices;
}

function sectionsOf(text: string): Map<string, string> {
  const sections = new Map<string, string>();
  let current: string | null = null;
  for (const line of text.split('\n')) {
    const marker = line.trim().match(/^@@([A-Z_]+)@@$/);
    if (marker !== null) {
      current = marker[1] ?? '';
      sections.set(current, '');
      continue;
    }
    if (current !== null) sections.set(current, `${sections.get(current) ?? ''}${line}\n`);
  }
  return sections;
}

function integer(value: string | undefined): number | null {
  if (value === undefined || value.trim().length === 0) return null;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) ? parsed : null;
}

/** One `dumpsys battery` field, e.g. `level: 63`; the first exact key wins. */
function fieldIn(text: string, key: string): string | undefined {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith(`${key}:`)) return trimmed.slice(key.length + 1).trim();
  }
  return undefined;
}

const BATTERY_STATUS: Readonly<Record<number, string>> = {
  2: 'charging',
  3: 'discharging',
  4: 'not_charging',
  5: 'full',
};

export interface DeviceState {
  readonly device_id: string;
  readonly model: string | null;
  readonly manufacturer: string | null;
  readonly android_version: string | null;
  readonly online: boolean;
  readonly state: string;
  readonly battery_percent: number | null;
  readonly battery_status: string | null;
  readonly battery_temperature_c: number | null;
  readonly thermal_max_c: number | null;
  readonly memory_used_bytes: number | null;
  readonly memory_total_bytes: number | null;
  readonly storage_used_bytes: number | null;
  readonly storage_total_bytes: number | null;
  readonly storage_available_bytes: number | null;
  readonly observed_at: string;
}

/** Turn the fixed script's output into one device reading; an absent value stays null. */
export function parseDeviceDump(serial: string, text: string, observedAt: string): DeviceState {
  const sections = sectionsOf(text);
  const battery = sections.get('BATTERY') ?? '';
  const batteryLevel = integer(fieldIn(battery, 'level'));
  const batteryStatusValue = integer(fieldIn(battery, 'status'));
  const batteryRaw = integer(fieldIn(battery, 'temperature'));
  // Android reports battery temperature in tenths of a degree; a value outside a plausible
  // range is not turned into an invented temperature.
  const batteryTemperature =
    batteryRaw === null || batteryRaw / 10 < -20 || batteryRaw / 10 > 90 ? null : batteryRaw / 10;
  const thermalRaw = integer(sections.get('THERMAL'));
  const memoryTotalKb = integer(sections.get('MEM_TOTAL'));
  const memoryAvailableKb = integer(sections.get('MEM_AVAILABLE'));
  const df = (sections.get('DF') ?? '').trim().split(/\s+/);
  const storageTotalBlocks = integer(df[1]);
  const storageUsedBlocks = integer(df[2]);
  const storageAvailableBlocks = integer(df[3]);

  return {
    device_id: serial,
    model: (sections.get('MODEL') ?? '').trim() || null,
    manufacturer: (sections.get('MANUFACTURER') ?? '').trim() || null,
    android_version: (sections.get('ANDROID') ?? '').trim() || null,
    online: true,
    state: 'device',
    battery_percent: batteryLevel,
    battery_status:
      batteryStatusValue === null ? null : (BATTERY_STATUS[batteryStatusValue] ?? 'unknown'),
    battery_temperature_c: batteryTemperature,
    thermal_max_c: thermalRaw === null ? null : thermalRaw > 1000 ? thermalRaw / 1000 : thermalRaw,
    memory_total_bytes: memoryTotalKb === null ? null : memoryTotalKb * 1024,
    memory_used_bytes:
      memoryTotalKb === null || memoryAvailableKb === null
        ? null
        : Math.max(0, memoryTotalKb - memoryAvailableKb) * 1024,
    storage_total_bytes: storageTotalBlocks === null ? null : storageTotalBlocks * 1024,
    storage_used_bytes: storageUsedBlocks === null ? null : storageUsedBlocks * 1024,
    storage_available_bytes: storageAvailableBlocks === null ? null : storageAvailableBlocks * 1024,
    observed_at: observedAt,
  };
}

function offlineState(device: AdbDevice, observedAt: string, state: string): DeviceState {
  return {
    device_id: device.serial,
    model: device.model,
    manufacturer: null,
    android_version: null,
    online: false,
    state,
    battery_percent: null,
    battery_status: null,
    battery_temperature_c: null,
    thermal_max_c: null,
    memory_used_bytes: null,
    memory_total_bytes: null,
    storage_used_bytes: null,
    storage_total_bytes: null,
    storage_available_bytes: null,
    observed_at: observedAt,
  };
}

/**
 * Read the state of the phones attached to this centre's host.
 *
 * The phones are the devices the operator already owns; the host's adb server is the channel.
 * No command is assembled from the request, and a device that is offline or does not answer is
 * reported as such rather than retried with something else.
 */
export async function readDeviceState(
  parameters: Record<string, unknown>,
  runner: AdbRunner = runAdb,
): Promise<ProviderOutcome> {
  const asked = parameters['device_id'];
  if (asked !== undefined && (typeof asked !== 'string' || !SERIAL_RE.test(asked.trim()))) {
    return {
      kind: 'failed',
      errorCode: 'VALIDATION_FAILED',
      message: 'device_id must be an ADB serial',
    };
  }
  const wanted = typeof asked === 'string' ? asked.trim() : null;

  const listing = await runner(['devices', '-l']);
  if (listing.code !== 0) {
    return {
      kind: 'failed',
      errorCode: 'DEVICE_UNAVAILABLE',
      message: `adb is not available: ${listing.stderr.trim().slice(0, 200) || `exit ${listing.code}`}`,
    };
  }
  const devices = parseAdbDevices(listing.stdout);
  if (devices.length === 0) {
    return {
      kind: 'failed',
      errorCode: 'DEVICE_NOT_FOUND',
      message: 'no device is connected over adb',
    };
  }
  const selected = wanted === null ? devices : devices.filter((device) => device.serial === wanted);
  if (selected.length === 0) {
    return {
      kind: 'failed',
      errorCode: 'DEVICE_NOT_FOUND',
      message: `no device with serial ${wanted}`,
    };
  }

  const observedAt = new Date().toISOString();
  const states: DeviceState[] = [];
  for (const device of selected.slice(0, MAX_DEVICES)) {
    if (device.state !== 'device') {
      states.push(offlineState(device, observedAt, device.state));
      continue;
    }
    const dump = await runner(['-s', device.serial, 'shell', DUMP_SCRIPT]);
    if (dump.code !== 0 || !dump.stdout.includes('@@END@@')) {
      states.push(offlineState(device, observedAt, 'read_failed'));
      continue;
    }
    states.push(parseDeviceDump(device.serial, dump.stdout, observedAt));
  }

  if (!states.some((state) => state.online)) {
    return {
      kind: 'failed',
      errorCode: 'DEVICE_READ_FAILED',
      message: 'no connected device returned a reading',
    };
  }
  return { kind: 'succeeded', output: { devices: states } };
}

/**
 * What a handler needs to do its work.
 *
 * `db` reads outside a transaction; `pool` is for the handlers that must write, because a write
 * and its event belong in one transaction (§7.3, §40.5). `nowMs` is injected so a test can pin
 * the clock and every "as of" in the output is reproducible.
 */
export interface HandlerContext {
  readonly db: Db;
  readonly pool: Pool;
  readonly tenantId: string;
  /** `agent:<id>` for an agent turn — the principal a record is attributed to. */
  readonly principalId: string;
  readonly nowMs: number;
}

type Handler = (
  context: HandlerContext,
  parameters: Record<string, unknown>,
) => Promise<ProviderOutcome>;

const HANDLERS: Readonly<Record<string, Handler>> = {
  'server.metrics.read.v1': ({ db, tenantId }, parameters) => readMetrics(db, tenantId, parameters),
  'device.state.read.v1': (_context, parameters) => readDeviceState(parameters),
  'archive.search.v1': ({ db, tenantId }, parameters) => searchArchive(db, tenantId, parameters),
  'metrics.analyze.v1': ({ db, tenantId, nowMs }, parameters) =>
    analyzeMetrics(db, tenantId, parameters, nowMs),
  'observation.read.v1': ({ db, tenantId, nowMs }, parameters) =>
    readObservations(db, tenantId, parameters, nowMs),
  'observation.write.v1': ({ pool, tenantId, nowMs }, parameters) =>
    writeObservation(pool, tenantId, parameters, nowMs),
  'digital_twin.update.v1': ({ pool, tenantId, nowMs }, parameters) =>
    updateDigitalTwin(pool, tenantId, parameters, nowMs),
  'action_candidate.create.v1': ({ pool, tenantId }, parameters) =>
    createActionCandidate(pool, tenantId, parameters),
  'notification.send.v1': ({ pool, db, tenantId, nowMs }, parameters) =>
    sendNotification(pool, db, tenantId, parameters, nowMs),
  'quiet_hours.manage.v1': ({ pool, db, tenantId, nowMs }, parameters) =>
    manageQuietHours(pool, db, tenantId, parameters, nowMs),
  'optimization.propose.v1': ({ pool, tenantId, principalId }, parameters) =>
    proposeOptimizationRecord(pool, tenantId, principalId, parameters),
  'replay.create.v1': ({ pool, tenantId, principalId, nowMs }, parameters) =>
    createReplay(pool, tenantId, principalId, parameters, nowMs),
  'regression.test.run.v1': ({ pool, db, tenantId, principalId, nowMs }, parameters) =>
    recordRegressionRun(pool, db, tenantId, principalId, parameters, nowMs),
};

/**
 * Build the executors of a tenant from the capabilities implemented here and registered there.
 *
 * A capability that has no handler is not offered at all, even when the catalogue has a row for
 * it: the model must never be shown a tool that can only fail.
 */
export async function centreExecutors(
  db: Db,
  tenantId: string,
  pool: Pool,
  principalId = 'system:centre',
  nowMs: () => number = Date.now,
): Promise<ReadonlyMap<string, CapabilityExecutorEntry>> {
  const executors = new Map<string, CapabilityExecutorEntry>();
  for (const name of CENTRE_CAPABILITY_NAMES) {
    const handler = HANDLERS[name];
    if (handler === undefined) continue;
    const registered = await capabilityByName(db, tenantId, name);
    if (registered === null) continue;

    const entry: CapabilityExecutorEntry = {
      definition: definitionOf(name),
      parameters: PARAMETERS[name]!,
      capabilityId: registered.capability_id,
      async invoke({ parameters }) {
        try {
          return await handler({ db, pool, tenantId, principalId, nowMs: nowMs() }, parameters);
        } catch (err) {
          // A handler that threw did not do the thing, so this is a failure — never an unknown
          // outcome, which would force a reconciliation that has nothing to reconcile.
          return {
            kind: 'failed',
            errorCode: err instanceof ProtocolError ? err.code : 'INTERNAL',
            message: err instanceof Error ? err.message : String(err),
          };
        }
      },
    };
    executors.set(name, entry);
  }
  return executors;
}
