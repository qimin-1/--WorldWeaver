/**
 * Read and governance API groups (WH-SPEC-001 §29.2).
 *
 * `main.ts` owns authentication, the projection and the command routes that existed before this
 * module. This file adds the catalogue/archive/data groups the spec lists but the first pass did
 * not expose: models, capabilities, tools, observations, archive, memories, knowledge, artifacts,
 * verifications, policies, nodes, region migrations and world layout.
 *
 * Every handler follows the same shape as the main API: authenticate, validate, call one domain
 * function, serialise. No business rule is implemented here; the state machines live in their
 * packages and the database constraints remain the real enforcement.
 */

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { and, desc, eq } from 'drizzle-orm';
import type { Pool } from 'pg';

import {
  advanceOperation,
  beginOperation,
  getCapability,
  getOperation,
  listCapabilities,
  listOperations,
  listProviderBindings,
  listProviders,
  reconcileOperation,
  type OperationStage,
} from '@world-harness/capabilities';
import {
  getArtifact,
  issueDownloadGrant,
  listArtifacts,
  redeemDownloadGrant,
  type BlobStore,
} from '@world-harness/artifacts';
import {
  countArchiveEvents,
  createTx,
  EventStore,
  getArchiveEvent,
  listArchiveEvents,
  tables,
  withTransaction,
  type Db,
} from '@world-harness/events';
import {
  draftKnowledge,
  expireKnowledge,
  getKnowledge,
  listKnowledge,
  markNeedsReview,
  publishKnowledge,
  withdrawKnowledge,
  type KnowledgeStatus,
} from '@world-harness/knowledge';
import {
  deleteMemory,
  listMemories,
  proposeMemory,
  supersedeMemory,
  type MemoryKind,
  type MemoryScope,
} from '@world-harness/memories';
import { listModelRequests, summarizeTenantSpend } from '@world-harness/models';
import {
  runDailyCheck,
  runWeeklyCheck,
  collectMetrics,
  listAlerts,
  acknowledgeAlert,
  collectDataInventory,
  exportTenantData,
  dataLineage,
  requestAccountDeletion,
  executeAccountDeletion,
  requestDataTransfer,
  approveDataTransfer,
  completeDataTransfer,
} from '@world-harness/kernel';
import {
  authenticateNode,
  enrolNode,
  getNode,
  issueEnrolmentToken,
  listNodes,
  markStaleNodesOffline,
  recordHeartbeat,
  revokeNode,
} from '@world-harness/nodes';
import { listObservations, listCandidates, readTwin } from '@world-harness/observations';
import { listPolicyDecisions } from '@world-harness/policies';
import {
  admitTask,
  canTransitionTask,
  completeTask,
  createTask,
  recordTaskProgress,
  scheduleRetry,
  startTask,
  type CompletionStatus,
  type TaskBudget,
  type TaskStatus,
} from '@world-harness/tasks';
import {
  advanceMigration,
  findRegionTemplate,
  getMigration,
  CURRENT_REGION_TEMPLATES,
  RETAINED_REGION_TEMPLATES,
  listMigrations,
  REGION_TEMPLATES,
  requestMigration,
  validateRegionTemplates,
  type MigrationPlan,
  type MigrationStage,
} from '@world-harness/regions';
import { assertDocument, schemaFor, schemaNames, type SchemaName } from '@world-harness/schemas';
import { CENTRE_CAPABILITY_NAMES } from './agent-runtime/executors.js';
import {
  listVerifications,
  getVerification,
  recordVerification,
  type Evidence,
  type EvidenceGrade,
  type VerificationCheck,
} from '@world-harness/verification';
import { readLayout, resetLayout, saveLayout } from '@world-harness/ui-projection';
import {
  assessClock,
  ProtocolError,
  SENSITIVITY_RANK,
  newId,
  NODE_EVENTS,
  type Sensitivity,
} from '@world-harness/protocol';
import { replayProjectionAndAssertReadOnly } from '@world-harness/continuity';

import { requireIdentity, requireRole, type SessionIdentity } from './auth.js';

export interface ReplyLike {
  readonly code: (status: number) => { readonly send: (body: unknown) => unknown };
}

export interface ReadApiContext {
  readonly app: FastifyInstance;
  readonly db: Db;
  readonly pool: Pool;
  readonly blobStore: BlobStore;
  readonly identityOf: (request: FastifyRequest) => Promise<SessionIdentity | null>;
  readonly fail: (reply: ReplyLike, err: unknown) => unknown;
}

const UUID = /^[A-Za-z0-9:_-]{6,}$/;

function numberParam(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return parsed;
}

function maxSensitivityFor(identity: SessionIdentity): Sensitivity {
  return identity.role === 'owner' ? 'sensitive' : 'internal';
}

export function registerReadApi(ctx: ReadApiContext): void {
  const { app, db, pool, blobStore, identityOf, fail } = ctx;

  const user = async (request: FastifyRequest): Promise<SessionIdentity> =>
    requireIdentity(await identityOf(request));

  // -------------------------------------------------------------------------
  // Schemas
  // -------------------------------------------------------------------------
  app.get('/api/v1/schemas', async (request, reply) => {
    try {
      await user(request);
      return { schemas: schemaNames() };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get<{ Params: { name: string } }>('/api/v1/schemas/:name', async (request, reply) => {
    try {
      await user(request);
      const name = request.params.name as SchemaName;
      if (!schemaNames().includes(name)) {
        throw new ProtocolError('VALIDATION_FAILED', `no schema named ${name}`);
      }
      return { name, schema: schemaFor(name) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // -------------------------------------------------------------------------
  // Models (§29.2 `/models/*`)
  // -------------------------------------------------------------------------
  app.get('/api/v1/models/providers', async (request, reply) => {
    try {
      const identity = await user(request);
      const rows = await db
        .select({
          id: tables.modelProviders.id,
          slug: tables.modelProviders.slug,
          kind: tables.modelProviders.kind,
          displayName: tables.modelProviders.displayName,
          baseUrl: tables.modelProviders.baseUrl,
          capabilities: tables.modelProviders.capabilities,
          health: tables.modelProviders.health,
          enabled: tables.modelProviders.enabled,
        })
        .from(tables.modelProviders)
        .where(eq(tables.modelProviders.tenantId, identity.tenantId));
      return {
        providers: rows.map((row) => {
          const capabilities = (row.capabilities ?? {}) as { models?: unknown };
          return {
            id: row.id,
            slug: row.slug,
            kind: row.kind,
            display_name: row.displayName,
            base_url: row.baseUrl,
            models: Array.isArray(capabilities.models)
              ? capabilities.models.filter(
                  (item): item is string => typeof item === 'string' && item.length > 0,
                )
              : [],
            health: row.health,
            enabled: row.enabled,
          };
        }),
      };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get('/api/v1/models/profiles', async (request, reply) => {
    try {
      const identity = await user(request);
      const rows = await db
        .select({
          id: tables.modelProfiles.id,
          slug: tables.modelProfiles.slug,
          displayName: tables.modelProfiles.displayName,
          config: tables.modelProfiles.config,
          maxSensitivity: tables.modelProfiles.maxSensitivity,
        })
        .from(tables.modelProfiles)
        .where(eq(tables.modelProfiles.tenantId, identity.tenantId));
      return {
        profiles: rows.map((row) => ({
          id: row.id,
          slug: row.slug,
          display_name: row.displayName,
          config: row.config,
          max_sensitivity: row.maxSensitivity,
        })),
      };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get('/api/v1/models/usage', async (request, reply) => {
    try {
      const identity = await user(request);
      return { usage: await summarizeTenantSpend(db, identity.tenantId) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get<{ Querystring: { limit?: string } }>(
    '/api/v1/models/requests',
    async (request, reply) => {
      try {
        const identity = await user(request);
        const limit = numberParam(request.query.limit, 50);
        return { requests: await listModelRequests(db, identity.tenantId, limit) };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  // -------------------------------------------------------------------------
  // Capabilities (§29.2 `/capabilities/*`)
  // -------------------------------------------------------------------------
  app.get('/api/v1/capabilities', async (request, reply) => {
    try {
      const identity = await user(request);
      return { capabilities: await listCapabilities(db, identity.tenantId) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get('/api/v1/capabilities/providers', async (request, reply) => {
    try {
      const identity = await user(request);
      return { providers: await listProviders(db, identity.tenantId) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>(
    '/api/v1/capabilities/providers/:id/bindings',
    async (request, reply) => {
      try {
        const identity = await user(request);
        return {
          bindings: await listProviderBindings(db, identity.tenantId, request.params.id),
        };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.get<{ Params: { id: string } }>('/api/v1/capabilities/:id', async (request, reply) => {
    try {
      const identity = await user(request);
      const capability = await getCapability(db, identity.tenantId, request.params.id);
      if (capability === null) {
        throw new ProtocolError('VALIDATION_FAILED', 'capability does not exist');
      }
      return { capability };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // -------------------------------------------------------------------------
  // Tools: operations and leases (§29.2 `/tools/*`, §11.5, §30.2)
  // -------------------------------------------------------------------------
  app.get<{ Querystring: { attempt_id?: string; limit?: string } }>(
    '/api/v1/tools/operations',
    async (request, reply) => {
      try {
        const identity = await user(request);
        const attemptId = request.query.attempt_id;
        return {
          operations: await listOperations(db, identity.tenantId, {
            ...(attemptId === undefined ? {} : { taskAttemptId: attemptId }),
            limit: numberParam(request.query.limit, 100),
          }),
        };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.get<{ Params: { id: string } }>('/api/v1/tools/operations/:id', async (request, reply) => {
    try {
      const identity = await user(request);
      const operation = await getOperation(db, identity.tenantId, request.params.id);
      if (operation === null) {
        throw new ProtocolError('VALIDATION_FAILED', 'tool operation does not exist');
      }
      return { operation };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{
    Body: {
      attempt_id?: string;
      capability_id?: string;
      idempotency_key?: string;
      input_hash?: string;
    };
  }>('/api/v1/tools/operations', async (request, reply) => {
    try {
      const identity = await user(request);
      requireRole(identity, 'operator');
      const body = request.body ?? {};
      if (
        body.attempt_id === undefined ||
        body.capability_id === undefined ||
        body.idempotency_key === undefined ||
        body.input_hash === undefined
      ) {
        throw new ProtocolError(
          'VALIDATION_FAILED',
          'attempt_id, capability_id, idempotency_key and input_hash are required',
        );
      }
      const result = await withTransaction(pool, async (_tx, client) =>
        beginOperation(createTx(client), {
          tenantId: identity.tenantId,
          taskAttemptId: body.attempt_id!,
          capabilityId: body.capability_id!,
          idempotencyKey: body.idempotency_key!,
          normalizedInputHash: body.input_hash!,
        }),
      );
      return reply.code(result.replayed ? 200 : 201).send(result);
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Params: { id: string }; Body: { to_stage?: string } }>(
    '/api/v1/tools/operations/:id/advance',
    async (request, reply) => {
      try {
        const identity = await user(request);
        requireRole(identity, 'operator');
        const toStage = request.body?.to_stage;
        if (toStage === undefined) {
          throw new ProtocolError('VALIDATION_FAILED', 'to_stage is required');
        }
        const operation = await withTransaction(pool, async (_tx, client) =>
          advanceOperation(createTx(client), {
            tenantId: identity.tenantId,
            operationId: request.params.id,
            toStage: toStage as OperationStage,
          }),
        );
        return { operation };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{
    Params: { id: string };
    Body: {
      outcome?: 'succeeded' | 'failed' | 'still_unknown';
      provider_operation_id?: string;
      evidence?: Record<string, unknown>;
    };
  }>('/api/v1/tools/operations/:id/reconcile', async (request, reply) => {
    try {
      const identity = await user(request);
      requireRole(identity, 'operator');
      const body = request.body ?? {};
      if (body.outcome === undefined) {
        throw new ProtocolError('VALIDATION_FAILED', 'outcome is required');
      }
      const operation = await withTransaction(pool, async (_tx, client) =>
        reconcileOperation(createTx(client), {
          tenantId: identity.tenantId,
          operationId: request.params.id,
          outcome: body.outcome!,
          ...(body.provider_operation_id === undefined
            ? {}
            : { providerOperationId: body.provider_operation_id }),
          ...(body.evidence === undefined ? {} : { evidence: body.evidence }),
        }),
      );
      return { operation };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get<{ Querystring: { limit?: string } }>('/api/v1/tools/leases', async (request, reply) => {
    try {
      const identity = await user(request);
      const rows = await db
        .select()
        .from(tables.toolLeases)
        .where(eq(tables.toolLeases.tenantId, identity.tenantId))
        .orderBy(desc(tables.toolLeases.acquiredAt))
        .limit(Math.min(numberParam(request.query.limit, 100), 500));
      return { leases: rows };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // -------------------------------------------------------------------------
  // Task execution (§12.3, §12.6, §29.3): admission, start, progress, completion
  // -------------------------------------------------------------------------
  app.post<{ Params: { id: string } }>('/api/v1/tasks/:id/admit', async (request, reply) => {
    try {
      const identity = await user(request);
      requireRole(identity, 'operator');
      const decision = await withTransaction(pool, async (_tx, client) =>
        admitTask(createTx(client), {
          tenantId: identity.tenantId,
          taskId: request.params.id,
        }),
      );
      return { decision };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>('/api/v1/tasks/:id/start', async (request, reply) => {
    try {
      const identity = await user(request);
      requireRole(identity, 'operator');
      await withTransaction(pool, async (_tx, client) =>
        startTask(createTx(client), {
          tenantId: identity.tenantId,
          taskId: request.params.id,
        }),
      );
      return { started: true };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{
    Params: { id: string };
    Body: { step?: string; summary?: string };
  }>('/api/v1/tasks/:id/progress', async (request, reply) => {
    try {
      const identity = await user(request);
      requireRole(identity, 'operator');
      const body = request.body ?? {};
      if (body.step === undefined) {
        throw new ProtocolError('VALIDATION_FAILED', 'step is required');
      }
      await withTransaction(pool, async (_tx, client) =>
        recordTaskProgress(createTx(client), {
          tenantId: identity.tenantId,
          taskId: request.params.id,
          step: body.step!,
          summary: body.summary ?? '',
        }),
      );
      return { recorded: true };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{
    Params: { id: string };
    Body: { status?: CompletionStatus; result?: Record<string, unknown> };
  }>('/api/v1/tasks/:id/complete', async (request, reply) => {
    try {
      const identity = await user(request);
      requireRole(identity, 'operator');
      const status = request.body?.status;
      const allowed: readonly CompletionStatus[] = [
        'succeeded',
        'failed',
        'partially_succeeded',
        'result_unknown',
      ];
      if (status === undefined || !allowed.includes(status)) {
        throw new ProtocolError(
          'VALIDATION_FAILED',
          'status must be succeeded, failed, partially_succeeded or result_unknown',
        );
      }
      await withTransaction(pool, async (_tx, client) =>
        completeTask(createTx(client), {
          tenantId: identity.tenantId,
          taskId: request.params.id,
          status,
          result: request.body?.result ?? {},
        }),
      );
      return { completed: true, status };
    } catch (err) {
      return fail(reply, err);
    }
  });

  /**
   * Put a task back in the queue.
   *
   * Two different things used to be one button, and only one of them worked. `scheduleRetry` moves
   * the *same* row to `retry_wait`, which the state machine allows from `running` and
   * `waiting_tool` only — an in-flight attempt that hit a transient failure. A `blocked`, `failed`
   * or `cancelled` task is terminal as far as that row is concerned, so the request was refused
   * with "illegal task transition" and the console button could never succeed.
   *
   * A rerun is the honest operation for those: a new task built from the original spec, carrying
   * the original goal, region grant, capability grant, criteria and budget, queued immediately. The
   * old row is left exactly as it is — its evidence and its failure stay on record, and nothing
   * about the past is rewritten.
   *
   * `result_unknown` is refused in both paths: an external side effect may already have happened,
   * and reconciliation is the only legal next step (§6.5).
   */
  app.post<{
    Params: { id: string };
    Body: { reason?: string; retry_after_ms?: number; mode?: 'retry' | 'rerun' };
  }>('/api/v1/tasks/:id/retry', async (request, reply) => {
    try {
      const identity = await user(request);
      requireRole(identity, 'operator');
      if (request.body?.reason === undefined) {
        throw new ProtocolError('VALIDATION_FAILED', 'reason is required');
      }
      const reason = request.body.reason;

      const outcome = await withTransaction(pool, async (_tx, client) => {
        const tx = createTx(client);
        const rows = await tx
          .select()
          .from(tables.tasks)
          .where(
            and(
              eq(tables.tasks.tenantId, identity.tenantId),
              eq(tables.tasks.id, request.params.id),
            ),
          );
        const task = rows[0];
        if (task === undefined) {
          throw new ProtocolError('VALIDATION_FAILED', 'task does not exist');
        }
        const status = task.status as TaskStatus;
        if (status === 'result_unknown') {
          throw new ProtocolError(
            'VALIDATION_FAILED',
            'result_unknown cannot be retried: reconcile the operation first',
          );
        }

        // An in-flight attempt that failed transiently: move this row, keep its attempt history.
        if (canTransitionTask(status, 'retry_wait')) {
          await scheduleRetry(tx, {
            tenantId: identity.tenantId,
            taskId: request.params.id,
            reason,
            ...(request.body?.retry_after_ms === undefined
              ? {}
              : { retryAfterMs: request.body.retry_after_ms }),
          });
          return { retry_scheduled: true as const, rerun_task_id: null };
        }

        // Terminal or blocked: a fresh task from the same row.
        //
        // The columns are the source of truth, not the stored spec. The spec is a snapshot of what
        // was submitted, and on older rows it is not even populated — the blocked task this was
        // first tried on has `spec = {}`, so reading `goal` from it produced "goal must not be
        // empty". Priority and budget have the same problem: they can be changed after submission.
        //
        // Only `completion_criteria` and `data_scope` have no column of their own. A criterion is
        // mandatory (§4.4), so a row that never recorded one cannot be rerun — inventing a
        // criterion would be fabricating a requirement the operator never set. Say so plainly
        // instead of letting `createTask` answer with a generic validation error.
        const spec = task.spec as {
          completion_criteria?: string[];
          data_scope?: Record<string, unknown>;
        };
        if (!Array.isArray(spec.completion_criteria) || spec.completion_criteria.length === 0) {
          throw new ProtocolError(
            'VALIDATION_FAILED',
            'this task recorded no completion criterion, so it cannot be rerun: create a new task',
          );
        }
        const rerun = await createTask(tx, {
          tenantId: identity.tenantId,
          title: task.title,
          goal: task.goal,
          createdBy: identity.userId,
          allowedRegions: (task.allowedRegions as string[] | null) ?? [],
          allowedCapabilities: (task.allowedCapabilities as string[] | null) ?? [],
          completionCriteria: spec.completion_criteria ?? [],
          budget: (task.budget as TaskBudget | null) ?? { max_model_cost: 100 },
          priority: task.priority,
          ...(spec.data_scope === undefined ? {} : { dataScope: spec.data_scope }),
          queue: true,
          nowMs: Date.now(),
        });
        return { retry_scheduled: false as const, rerun_task_id: rerun.taskId };
      });

      return outcome;
    } catch (err) {
      return fail(reply, err);
    }
  });

  // -------------------------------------------------------------------------
  // Observations (§29.2 `/observations/*`, §14)
  // -------------------------------------------------------------------------
  app.get<{
    Querystring: { subject_id?: string; type?: string; fresh?: string; limit?: string };
  }>('/api/v1/observations', async (request, reply) => {
    try {
      const identity = await user(request);
      const fresh =
        request.query.fresh === undefined
          ? undefined
          : request.query.fresh === 'true'
            ? true
            : request.query.fresh === 'false'
              ? false
              : undefined;
      if (request.query.fresh !== undefined && fresh === undefined) {
        throw new ProtocolError('VALIDATION_FAILED', 'fresh must be true or false');
      }
      return {
        observations: await listObservations(db, identity.tenantId, {
          ...(request.query.subject_id === undefined
            ? {}
            : { subjectId: request.query.subject_id }),
          ...(request.query.type === undefined ? {} : { observationType: request.query.type }),
          ...(fresh === undefined ? {} : { fresh }),
          limit: numberParam(request.query.limit, 100),
        }),
      };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get<{ Querystring: { status?: string; limit?: string } }>(
    '/api/v1/observations/candidates',
    async (request, reply) => {
      try {
        const identity = await user(request);
        return {
          candidates: await listCandidates(db, identity.tenantId, {
            ...(request.query.status === undefined ? {} : { status: request.query.status }),
            limit: numberParam(request.query.limit, 100),
          }),
        };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.get<{ Params: { subjectType: string; subjectId: string } }>(
    '/api/v1/observations/twins/:subjectType/:subjectId',
    async (request, reply) => {
      try {
        const identity = await user(request);
        const twin = await readTwin(
          db,
          identity.tenantId,
          request.params.subjectType,
          request.params.subjectId,
        );
        if (twin === null) {
          throw new ProtocolError('VALIDATION_FAILED', 'digital twin does not exist');
        }
        return { twin };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  // -------------------------------------------------------------------------
  // Archive (§29.2 `/archive/*`, §15)
  // -------------------------------------------------------------------------
  app.get<{
    Querystring: {
      after?: string;
      limit?: string;
      aggregate_type?: string;
      aggregate_id?: string;
      event_type?: string;
      task_id?: string;
    };
  }>('/api/v1/archive/events', async (request, reply) => {
    try {
      const identity = await user(request);
      const q = request.query;
      return await listArchiveEvents(db, identity.tenantId, {
        ...(q.after === undefined ? {} : { after: numberParam(q.after, 0) }),
        limit: numberParam(q.limit, 100),
        ...(q.aggregate_type === undefined ? {} : { aggregateType: q.aggregate_type }),
        ...(q.aggregate_id === undefined ? {} : { aggregateId: q.aggregate_id }),
        ...(q.event_type === undefined ? {} : { eventType: q.event_type }),
        ...(q.task_id === undefined ? {} : { taskId: q.task_id }),
        maxSensitivity: maxSensitivityFor(identity),
      });
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get('/api/v1/archive/counts', async (request, reply) => {
    try {
      const identity = await user(request);
      return { counts: await countArchiveEvents(db, identity.tenantId) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>('/api/v1/archive/events/:id', async (request, reply) => {
    try {
      const identity = await user(request);
      const event = await getArchiveEvent(db, identity.tenantId, request.params.id);
      if (event === null) {
        throw new ProtocolError('VALIDATION_FAILED', 'event does not exist');
      }
      return { event };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post('/api/v1/archive/replay', async (request, reply) => {
    try {
      const identity = await user(request);
      requireRole(identity, 'owner');
      return {
        replay: await replayProjectionAndAssertReadOnly(db, {
          tenantId: identity.tenantId,
          viewerPrincipalId: identity.userId,
        }),
      };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // -------------------------------------------------------------------------
  // Memories (§29.2 `/memories/*`, §16)
  // -------------------------------------------------------------------------
  app.get<{
    Querystring: { status?: string; scope?: string; owner_id?: string; limit?: string };
  }>('/api/v1/memories', async (request, reply) => {
    try {
      const identity = await user(request);
      const rows = await listMemories(db, identity.tenantId, {
        ...(request.query.status === undefined ? {} : { status: request.query.status }),
        ...(request.query.scope === undefined ? {} : { scope: request.query.scope as MemoryScope }),
        ...(request.query.owner_id === undefined ? {} : { ownerId: request.query.owner_id }),
        limit: numberParam(request.query.limit, 100),
      });
      const max = SENSITIVITY_RANK[maxSensitivityFor(identity)];
      return { memories: rows.filter((row) => SENSITIVITY_RANK[row.sensitivity] <= max) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{
    Body: {
      scope?: string;
      owner_id?: string;
      kind?: string;
      content?: string;
      source_refs?: string[];
      sensitivity?: string;
      expires_at?: string | null;
      requires_approval?: boolean;
    };
  }>('/api/v1/memories', async (request, reply) => {
    try {
      const identity = await user(request);
      requireRole(identity, 'operator');
      const body = request.body ?? {};
      if (body.scope === undefined || body.owner_id === undefined || body.content === undefined) {
        throw new ProtocolError('VALIDATION_FAILED', 'scope, owner_id and content are required');
      }
      const writerScope: MemoryScope = identity.role === 'owner' ? 'global' : 'region';
      const memory = await withTransaction(pool, async (_tx, client) =>
        proposeMemory(createTx(client), {
          tenantId: identity.tenantId,
          scope: body.scope as MemoryScope,
          ownerId: body.owner_id!,
          kind: (body.kind ?? 'semantic') as MemoryKind,
          content: body.content!,
          sourceRefs: body.source_refs ?? [],
          createdBy: `user:${identity.userId}`,
          ...(body.sensitivity === undefined
            ? {}
            : { sensitivity: body.sensitivity as Sensitivity }),
          ...(body.expires_at === undefined ? {} : { expiresAt: body.expires_at }),
          ...(body.requires_approval === undefined
            ? {}
            : { requiresApproval: body.requires_approval }),
          writerScope,
        }),
      );
      return reply.code(201).send({ memory });
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{
    Params: { id: string };
    Body: { content?: string; source_refs?: string[] };
  }>('/api/v1/memories/:id/correct', async (request, reply) => {
    try {
      const identity = await user(request);
      requireRole(identity, 'operator');
      const body = request.body ?? {};
      if (body.content === undefined || body.content.trim().length === 0) {
        throw new ProtocolError('VALIDATION_FAILED', 'content is required');
      }
      const memory = await withTransaction(pool, async (_tx, client) =>
        supersedeMemory(createTx(client), {
          tenantId: identity.tenantId,
          memoryId: request.params.id,
          content: body.content!,
          sourceRefs: body.source_refs ?? [],
          createdBy: `user:${identity.userId}`,
        }),
      );
      return { memory };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.delete<{ Params: { id: string } }>('/api/v1/memories/:id', async (request, reply) => {
    try {
      const identity = await user(request);
      requireRole(identity, 'owner');
      const deleted = await withTransaction(pool, async (_tx, client) =>
        deleteMemory(createTx(client), identity.tenantId, request.params.id),
      );
      if (!deleted) throw new ProtocolError('VALIDATION_FAILED', 'memory does not exist');
      return { deleted: true };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // -------------------------------------------------------------------------
  // Knowledge (§29.2 `/knowledge/*`, §17)
  // -------------------------------------------------------------------------
  app.get<{ Querystring: { status?: string; limit?: string } }>(
    '/api/v1/knowledge',
    async (request, reply) => {
      try {
        const identity = await user(request);
        return {
          items: await listKnowledge(db, identity.tenantId, {
            ...(request.query.status === undefined
              ? {}
              : { status: request.query.status as KnowledgeStatus }),
            limit: numberParam(request.query.limit, 100),
          }),
        };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.get<{ Params: { id: string } }>('/api/v1/knowledge/:id', async (request, reply) => {
    try {
      const identity = await user(request);
      const item = await getKnowledge(db, identity.tenantId, request.params.id);
      if (item === null) throw new ProtocolError('VALIDATION_FAILED', 'knowledge item not found');
      return { item };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{
    Body: {
      slug?: string;
      title?: string;
      body?: string;
      source_refs?: string[];
      regions?: string[];
      operational?: { prerequisites: string[]; risk: 'R1' | 'R2' | 'R3'; verification: string };
      review_due_at?: string | null;
    };
  }>('/api/v1/knowledge', async (request, reply) => {
    try {
      const identity = await user(request);
      requireRole(identity, 'operator');
      const body = request.body ?? {};
      if (
        body.slug === undefined ||
        body.title === undefined ||
        body.body === undefined ||
        body.source_refs === undefined
      ) {
        throw new ProtocolError(
          'VALIDATION_FAILED',
          'slug, title, body and source_refs are required',
        );
      }
      const item = await withTransaction(pool, async (_tx, client) =>
        draftKnowledge(createTx(client), {
          tenantId: identity.tenantId,
          slug: body.slug!,
          title: body.title!,
          body: body.body!,
          sourceRefs: body.source_refs!,
          ...(body.regions === undefined ? {} : { regions: body.regions }),
          ...(body.operational === undefined ? {} : { operational: body.operational }),
          ...(body.review_due_at === undefined ? {} : { reviewDueAt: body.review_due_at }),
        }),
      );
      return reply.code(201).send({ item });
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Params: { id: string }; Body: { sources_checked?: boolean } }>(
    '/api/v1/knowledge/:id/publish',
    async (request, reply) => {
      try {
        const identity = await user(request);
        requireRole(identity, 'operator');
        const item = await withTransaction(pool, async (_tx, client) =>
          publishKnowledge(createTx(client), {
            tenantId: identity.tenantId,
            knowledgeId: request.params.id,
            sourcesChecked: request.body?.sources_checked === true,
          }),
        );
        return { item };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { reason?: string } }>(
    '/api/v1/knowledge/:id/withdraw',
    async (request, reply) => {
      try {
        const identity = await user(request);
        requireRole(identity, 'operator');
        const changed = await withTransaction(pool, async (_tx, client) =>
          withdrawKnowledge(
            createTx(client),
            identity.tenantId,
            request.params.id,
            request.body?.reason ?? 'withdrawn by operator',
          ),
        );
        return { changed };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { reason?: string } }>(
    '/api/v1/knowledge/:id/expire',
    async (request, reply) => {
      try {
        const identity = await user(request);
        requireRole(identity, 'operator');
        const changed = await withTransaction(pool, async (_tx, client) =>
          expireKnowledge(
            createTx(client),
            identity.tenantId,
            request.params.id,
            request.body?.reason ?? 'expired by operator',
          ),
        );
        return { changed };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { reason?: string } }>(
    '/api/v1/knowledge/:id/needs-review',
    async (request, reply) => {
      try {
        const identity = await user(request);
        requireRole(identity, 'operator');
        const changed = await withTransaction(pool, async (_tx, client) =>
          markNeedsReview(
            createTx(client),
            identity.tenantId,
            request.params.id,
            request.body?.reason ?? 'provider version changed',
          ),
        );
        return { changed };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  // -------------------------------------------------------------------------
  // Artifacts (§29.2 `/artifacts/*`, §15.3)
  // -------------------------------------------------------------------------
  app.get<{ Querystring: { task_id?: string; limit?: string } }>(
    '/api/v1/artifacts',
    async (request, reply) => {
      try {
        const identity = await user(request);
        const rows = await listArtifacts(db, identity.tenantId, {
          ...(request.query.task_id === undefined ? {} : { taskId: request.query.task_id }),
          limit: numberParam(request.query.limit, 100),
        });
        const max = SENSITIVITY_RANK[maxSensitivityFor(identity)];
        return { artifacts: rows.filter((row) => SENSITIVITY_RANK[row.sensitivity] <= max) };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.get<{ Params: { id: string } }>('/api/v1/artifacts/:id', async (request, reply) => {
    try {
      const identity = await user(request);
      const artifact = await getArtifact(db, identity.tenantId, request.params.id);
      if (artifact === null) {
        throw new ProtocolError('ARTIFACT_MISSING', 'artifact does not exist');
      }
      if (SENSITIVITY_RANK[artifact.sensitivity] > SENSITIVITY_RANK[maxSensitivityFor(identity)]) {
        throw new ProtocolError('PERMISSION_DENIED', 'artifact is above this viewer sensitivity');
      }
      return { artifact, content_included: false, note: 'use a download grant for bytes' };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>(
    '/api/v1/artifacts/:id/download-grant',
    async (request, reply) => {
      try {
        const identity = await user(request);
        const artifact = await getArtifact(db, identity.tenantId, request.params.id);
        if (artifact === null) {
          throw new ProtocolError('ARTIFACT_MISSING', 'artifact does not exist');
        }
        if (
          SENSITIVITY_RANK[artifact.sensitivity] > SENSITIVITY_RANK[maxSensitivityFor(identity)]
        ) {
          throw new ProtocolError('PERMISSION_DENIED', 'artifact is above this viewer sensitivity');
        }
        const grant = issueDownloadGrant(identity.tenantId, artifact.artifact_id, 300);
        return reply.code(201).send({
          token: grant.token,
          expires_at: grant.expiresAt,
          url: `/api/v1/artifacts/downloads/${grant.token}`,
        });
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.get<{ Params: { token: string } }>(
    '/api/v1/artifacts/downloads/:token',
    async (request, reply) => {
      try {
        const result = await withTransaction(pool, async (_tx, client) =>
          redeemDownloadGrant(createTx(client), blobStore, request.params.token),
        );
        return reply
          .header('content-type', result.mediaType)
          .header('content-disposition', 'attachment')
          .header('cache-control', 'no-store')
          .send(Buffer.from(result.bytes));
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  // -------------------------------------------------------------------------
  // Verifications (§29.2 `/verifications/*`, §37.6)
  // -------------------------------------------------------------------------
  app.get<{ Querystring: { task_id?: string; limit?: string } }>(
    '/api/v1/verifications',
    async (request, reply) => {
      try {
        const identity = await user(request);
        return {
          verifications: await listVerifications(db, identity.tenantId, {
            ...(request.query.task_id === undefined ? {} : { taskId: request.query.task_id }),
            limit: numberParam(request.query.limit, 100),
          }),
        };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.get<{ Params: { id: string } }>('/api/v1/verifications/:id', async (request, reply) => {
    try {
      const identity = await user(request);
      const verification = await getVerification(db, identity.tenantId, request.params.id);
      if (verification === null) {
        throw new ProtocolError('VALIDATION_FAILED', 'verification does not exist');
      }
      return { verification };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{
    Body: {
      task_id?: string;
      attempt_id?: string;
      criteria_version?: number;
      required_grade?: string;
      evidence?: Evidence[];
      checks?: VerificationCheck[];
      allow_not_required?: boolean;
      reverify_of?: string | null;
    };
  }>('/api/v1/verifications', async (request, reply) => {
    try {
      const identity = await user(request);
      requireRole(identity, 'operator');
      const body = request.body ?? {};
      if (
        body.task_id === undefined ||
        body.attempt_id === undefined ||
        body.required_grade === undefined
      ) {
        throw new ProtocolError(
          'VALIDATION_FAILED',
          'task_id, attempt_id and required_grade are required',
        );
      }
      const grades = ['E0', 'E1', 'E2', 'E3', 'E4'];
      if (!grades.includes(body.required_grade)) {
        throw new ProtocolError('VALIDATION_FAILED', 'required_grade must be E0..E4');
      }
      // Validate the public shape before writing; §37.6 is a contract, not advice.
      assertDocument('Verification', {
        verification_id: 'preview',
        tenant_id: identity.tenantId,
        task_id: body.task_id,
        attempt_id: body.attempt_id,
        criteria_version: body.criteria_version ?? 1,
        verifier_principal_id: `user:${identity.userId}`,
        evidence: body.evidence ?? [],
        checks: body.checks ?? [],
        conclusion: 'pending',
      });
      const verification = await withTransaction(pool, async (_tx, client) =>
        recordVerification(createTx(client), {
          tenantId: identity.tenantId,
          taskId: body.task_id!,
          attemptId: body.attempt_id!,
          verifierPrincipalId: `user:${identity.userId}`,
          criteriaVersion: body.criteria_version ?? 1,
          requiredGrade: body.required_grade as EvidenceGrade,
          evidence: body.evidence ?? [],
          checks: body.checks ?? [],
          ...(body.allow_not_required === undefined
            ? {}
            : { allowNotRequired: body.allow_not_required }),
          ...(body.reverify_of === undefined ? {} : { reverifyOf: body.reverify_of }),
        }),
      );
      return reply.code(201).send({ verification });
    } catch (err) {
      return fail(reply, err);
    }
  });

  // -------------------------------------------------------------------------
  // Policies and decisions (§29.2, §37.7)
  // -------------------------------------------------------------------------
  app.get('/api/v1/policies', async (request, reply) => {
    try {
      const identity = await user(request);
      const rows = await db
        .select()
        .from(tables.policies)
        .where(eq(tables.policies.tenantId, identity.tenantId));
      return { policies: rows };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get<{
    Querystring: { action?: string; decision?: string; principal_id?: string; limit?: string };
  }>('/api/v1/policies/decisions', async (request, reply) => {
    try {
      const identity = await user(request);
      const q = request.query;
      return {
        decisions: await listPolicyDecisions(db, identity.tenantId, {
          ...(q.action === undefined ? {} : { action: q.action }),
          ...(q.decision === 'allow' || q.decision === 'deny' ? { decision: q.decision } : {}),
          ...(q.principal_id === undefined ? {} : { principalId: q.principal_id }),
          limit: numberParam(q.limit, 100),
        }),
      };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // -------------------------------------------------------------------------
  // Operations (§47.1 daily check)
  // -------------------------------------------------------------------------
  app.get('/api/v1/operations/daily-check', async (request, reply) => {
    try {
      const identity = await user(request);
      return { report: await runDailyCheck(db, identity.tenantId) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get('/api/v1/operations/weekly-check', async (request, reply) => {
    try {
      const identity = await user(request);
      return { report: await runWeeklyCheck(db, identity.tenantId) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get('/api/v1/metrics', async (request, reply) => {
    try {
      const identity = await user(request);
      return { metrics: await collectMetrics(db, identity.tenantId) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get<{ Querystring: { open?: string; limit?: string } }>(
    '/api/v1/alerts',
    async (request, reply) => {
      try {
        const identity = await user(request);
        return {
          alerts: await listAlerts(db, identity.tenantId, {
            openOnly: request.query.open === '1' || request.query.open === 'true',
            limit: numberParam(request.query.limit, 100),
          }),
        };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string } }>('/api/v1/alerts/:id/ack', async (request, reply) => {
    try {
      const identity = await user(request);
      requireRole(identity, 'operator');
      const acknowledged = await withTransaction(pool, async (_tx, client) =>
        acknowledgeAlert(
          createTx(client),
          identity.tenantId,
          request.params.id,
          `user:${identity.userId}`,
        ),
      );
      return { acknowledged };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // -------------------------------------------------------------------------
  // Data governance (§51): inventory, export and lineage
  // -------------------------------------------------------------------------
  app.get('/api/v1/data/inventory', async (request, reply) => {
    try {
      const identity = await user(request);
      requireRole(identity, 'operator');
      return { inventory: await collectDataInventory(db, identity.tenantId) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get<{ Querystring: { confirm?: string } }>('/api/v1/data/export', async (request, reply) => {
    try {
      const identity = await user(request);
      requireRole(identity, 'owner');
      if (request.query.confirm !== 'export-all') {
        throw new ProtocolError('VALIDATION_FAILED', 'data export requires explicit confirmation', {
          details: { required_confirmation: 'export-all' },
        });
      }
      return { export: await exportTenantData(db, identity.tenantId) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get<{ Params: { type: string; id: string } }>(
    '/api/v1/data/lineage/:type/:id',
    async (request, reply) => {
      try {
        const identity = await user(request);
        requireRole(identity, 'operator');
        const lineage = await dataLineage(
          db,
          identity.tenantId,
          request.params.type,
          request.params.id,
        );
        if (lineage === null) {
          throw new ProtocolError('VALIDATION_FAILED', 'no lineage for that object');
        }
        return { lineage };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Body: { target_user_id?: string } }>(
    '/api/v1/data/deletion-requests',
    async (request, reply) => {
      try {
        const identity = await user(request);
        requireRole(identity, 'owner');
        const targetUserId = request.body?.target_user_id ?? identity.userId;
        const result = await withTransaction(pool, async (_tx, client) =>
          requestAccountDeletion(createTx(client), {
            tenantId: identity.tenantId,
            targetUserId,
            requestedBy: identity.userId,
          }),
        );
        return reply.code(201).send(result);
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { confirmation_hash?: string } }>(
    '/api/v1/data/deletion-requests/:id/execute',
    async (request, reply) => {
      try {
        const identity = await user(request);
        requireRole(identity, 'owner');
        if (request.body?.confirmation_hash === undefined)
          throw new ProtocolError('VALIDATION_FAILED', 'confirmation_hash is required');
        const result = await withTransaction(pool, async (_tx, client) =>
          executeAccountDeletion(createTx(client), blobStore, {
            tenantId: identity.tenantId,
            requestId: request.params.id,
            actorId: identity.userId,
            confirmationHash: request.body!.confirmation_hash!,
          }),
        );
        return { result };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{
    Body: {
      artifact_id?: string;
      from_region_id?: string;
      to_region_id?: string;
      purpose?: string;
    };
  }>('/api/v1/data/transfers', async (request, reply) => {
    try {
      const identity = await user(request);
      requireRole(identity, 'operator');
      const body = request.body ?? {};
      if (!body.artifact_id || !body.from_region_id || !body.to_region_id || !body.purpose)
        throw new ProtocolError('VALIDATION_FAILED', 'artifact, regions and purpose are required');
      const transfer = await withTransaction(pool, async (_tx, client) =>
        requestDataTransfer(createTx(client), {
          tenantId: identity.tenantId,
          artifactId: body.artifact_id!,
          fromRegionId: body.from_region_id!,
          toRegionId: body.to_region_id!,
          purpose: body.purpose!,
          requestedBy: identity.userId,
        }),
      );
      return reply.code(201).send({ transfer });
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>(
    '/api/v1/data/transfers/:id/approve',
    async (request, reply) => {
      try {
        const identity = await user(request);
        requireRole(identity, 'owner');
        const transfer = await withTransaction(pool, async (_tx, client) =>
          approveDataTransfer(createTx(client), {
            tenantId: identity.tenantId,
            transferId: request.params.id,
            actorId: identity.userId,
          }),
        );
        return { transfer };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/data/transfers/:id/complete',
    async (request, reply) => {
      try {
        const identity = await user(request);
        requireRole(identity, 'owner');
        const reference = await withTransaction(pool, async (_tx, client) =>
          completeDataTransfer(createTx(client), {
            tenantId: identity.tenantId,
            transferId: request.params.id,
            actorId: identity.userId,
          }),
        );
        return { reference };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  // -------------------------------------------------------------------------
  // Nodes (§29.2 `/nodes/*`, §21, §29.4)
  // -------------------------------------------------------------------------

  /** Node messages authenticate with the node credential, not a user session. */
  app.post<{
    Body: {
      nodeId?: string;
      node_id?: string;
      credential?: string;
      occurredAt?: string;
      occurred_at?: string;
      summary?: Record<string, unknown>;
      bufferedEvents?: number;
      buffered_events?: number;
      clockOffsetMs?: number;
      clock_offset_ms?: number;
    };
  }>('/api/v1/nodes/heartbeat', async (request, reply) => {
    try {
      const body = request.body ?? {};
      const nodeId = body.nodeId ?? body.node_id;
      const occurredAt = body.occurredAt ?? body.occurred_at;
      if (nodeId === undefined || body.credential === undefined || occurredAt === undefined) {
        throw new ProtocolError(
          'VALIDATION_FAILED',
          'nodeId, credential and occurredAt are required',
        );
      }
      const receivedAt = new Date().toISOString();
      const clock = assessClock(new Date(occurredAt), new Date(receivedAt));
      const result = await withTransaction(pool, async (_tx, client) =>
        recordHeartbeat(
          createTx(client),
          {
            nodeId,
            credential: body.credential!,
            occurredAt,
            receivedAt,
            summary: (body.summary ?? {}) as {
              cpuPercent?: number;
              memoryUsedBytes?: number;
              memoryTotalBytes?: number;
              diskUsedPercent?: number;
              diskTotalBytes?: number;
              diskAvailableBytes?: number;
              loadAvg?: readonly number[];
              runningTasks?: number;
            },
            ...(body.bufferedEvents === undefined && body.buffered_events === undefined
              ? {}
              : { bufferedEvents: body.bufferedEvents ?? body.buffered_events }),
            ...(body.clockOffsetMs === undefined && body.clock_offset_ms === undefined
              ? {}
              : { clockOffsetMs: body.clockOffsetMs ?? body.clock_offset_ms }),
          },
          clock,
        ),
      );
      return { ...result, clock };
    } catch (err) {
      return fail(reply, err);
    }
  });

  /**
   * A node reports the outcome of one command (§29.4 `command_result`).
   *
   * The node credential is required here too: an unauthenticated result would let anyone claim a
   * restart succeeded. The payload is not stored — only its presence — because a command output can
   * contain log lines; the node uploads those as an artifact when a task asks for them.
   */
  app.post<{
    Body: {
      nodeId?: string;
      node_id?: string;
      credential?: string;
      commandId?: string;
      command_id?: string;
      status?: string;
      output?: unknown;
      errorCode?: string;
      error_code?: string;
    };
  }>('/api/v1/nodes/command-result', async (request, reply) => {
    try {
      const body = request.body ?? {};
      const nodeId = body.nodeId ?? body.node_id;
      const commandId = body.commandId ?? body.command_id;
      if (
        nodeId === undefined ||
        body.credential === undefined ||
        commandId === undefined ||
        body.status === undefined
      ) {
        throw new ProtocolError(
          'VALIDATION_FAILED',
          'nodeId, credential, commandId and status are required',
        );
      }
      if (!['succeeded', 'failed', 'expired', 'refused'].includes(body.status)) {
        throw new ProtocolError('VALIDATION_FAILED', 'unknown command result status');
      }

      await withTransaction(pool, async (_tx, client) => {
        const tx = createTx(client);
        const node = await authenticateNode(tx, nodeId, body.credential!);
        const store = new EventStore(tx);
        await store.append(
          {
            tenant_id: node.tenantId,
            occurred_at: new Date().toISOString(),
            received_at: new Date().toISOString(),
            source: { kind: 'node', id: node.nodeId },
            subject: { kind: 'node', id: node.nodeId },
            sensitivity: 'internal',
            event_type: NODE_EVENTS.commandResult,
            data: {
              node_id: node.nodeId,
              command_id: commandId,
              status: body.status,
              output_present: body.output !== undefined,
              ...(body.errorCode === undefined && body.error_code === undefined
                ? {}
                : { error_code: body.errorCode ?? body.error_code }),
            },
          },
          newId(),
        );
      });

      return { accepted: true };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{
    Body: {
      token?: string;
      slug?: string;
      hostname?: string;
      os?: string;
      arch?: string;
      agent_version?: string;
      capabilities?: { name: string; major: number }[];
      constraints?: Record<string, unknown>;
    };
  }>('/api/v1/nodes/enrol', async (request, reply) => {
    try {
      const body = request.body ?? {};
      if (
        body.token === undefined ||
        body.slug === undefined ||
        body.hostname === undefined ||
        body.os === undefined ||
        body.arch === undefined ||
        body.agent_version === undefined ||
        body.capabilities === undefined
      ) {
        throw new ProtocolError(
          'VALIDATION_FAILED',
          'token, slug, hostname, os, arch, agent_version and capabilities are required',
        );
      }
      if (!UUID.test(body.slug)) {
        throw new ProtocolError('VALIDATION_FAILED', 'slug is not valid');
      }
      const identity = await withTransaction(pool, async (_tx, client) =>
        enrolNode(createTx(client), {
          token: body.token!,
          slug: body.slug!,
          hostname: body.hostname!,
          os: body.os!,
          arch: body.arch!,
          agentVersion: body.agent_version!,
          capabilities: body.capabilities!,
          ...(body.constraints === undefined ? {} : { constraints: body.constraints }),
        }),
      );
      // The raw credential is returned exactly once; it is never stored in clear.
      return reply.code(201).send(identity);
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Body: { ttl_seconds?: number } }>(
    '/api/v1/nodes/enrolment-tokens',
    async (request, reply) => {
      try {
        const identity = await user(request);
        requireRole(identity, 'owner');
        return reply
          .code(201)
          .send(issueEnrolmentToken(identity.tenantId, request.body?.ttl_seconds ?? 900));
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.get('/api/v1/nodes', async (request, reply) => {
    try {
      const identity = await user(request);
      return { nodes: await listNodes(db, identity.tenantId) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>('/api/v1/nodes/:id', async (request, reply) => {
    try {
      const identity = await user(request);
      const node = await getNode(db, identity.tenantId, request.params.id);
      if (node === null) throw new ProtocolError('VALIDATION_FAILED', 'node does not exist');
      return { node };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Params: { id: string }; Body: { reason?: string } }>(
    '/api/v1/nodes/:id/revoke',
    async (request, reply) => {
      try {
        const identity = await user(request);
        requireRole(identity, 'owner');
        const revoked = await withTransaction(pool, async (_tx, client) =>
          revokeNode(
            createTx(client),
            identity.tenantId,
            request.params.id,
            request.body?.reason ?? 'revoked by owner',
          ),
        );
        return { revoked };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Body: { stale_after_ms?: number } }>('/api/v1/nodes/sweep', async (request, reply) => {
    try {
      const identity = await user(request);
      requireRole(identity, 'operator');
      const offline = await withTransaction(pool, async (_tx, client) =>
        markStaleNodesOffline(
          createTx(client),
          identity.tenantId,
          request.body?.stale_after_ms ?? 45_000,
        ),
      );
      return { offline };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // -------------------------------------------------------------------------
  // Region templates (§49) and migrations (§30.5, §39.2)
  // -------------------------------------------------------------------------
  app.get('/api/v1/regions/templates', async (request, reply) => {
    try {
      const identity = await user(request);
      const retained = new Set(RETAINED_REGION_TEMPLATES.map((template) => template.template_id));
      // Which of a template's capabilities this deployment can actually run. Without this the
      // console shows a region as fully equipped when most of its tools are declared and nobody
      // implements them — the exact gap that made 94 names and 2 executors look like one list.
      const implemented = new Set(CENTRE_CAPABILITY_NAMES);
      const catalogue = await db
        .select({ name: tables.capabilities.name })
        .from(tables.capabilities)
        .where(eq(tables.capabilities.tenantId, identity.tenantId));
      const registered = new Set(catalogue.map((row) => row.name));
      return {
        templates: REGION_TEMPLATES.map((template) => ({
          ...template,
          scope: retained.has(template.template_id) ? 'legacy-retained' : 'current',
          capabilities_detail: template.capabilities.map((name) => ({
            name,
            /** Implemented by this centre and registered for this tenant: an agent can be given it. */
            usable: implemented.has(name) && registered.has(name),
            /** Declared in the catalogue but with no executor here: a tool that would always fail. */
            registered_only: !implemented.has(name) && registered.has(name),
          })),
          usable_capability_count: template.capabilities.filter(
            (name) => implemented.has(name) && registered.has(name),
          ).length,
        })),
        current_template_count: CURRENT_REGION_TEMPLATES.length,
        retained_template_count: RETAINED_REGION_TEMPLATES.length,
        problems: validateRegionTemplates(),
      };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>('/api/v1/regions/templates/:id', async (request, reply) => {
    try {
      await user(request);
      const template = findRegionTemplate(request.params.id);
      if (template === null) {
        throw new ProtocolError('VALIDATION_FAILED', 'region template does not exist');
      }
      return { template };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>('/api/v1/regions/:id/migrations', async (request, reply) => {
    try {
      const identity = await user(request);
      return { migrations: await listMigrations(db, identity.tenantId, request.params.id) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{
    Params: { id: string };
    Body: {
      to_node_id?: string;
      from_node_id?: string;
      plan?: MigrationPlan;
      reason?: string;
    };
  }>('/api/v1/regions/:id/migrations', async (request, reply) => {
    try {
      const identity = await user(request);
      requireRole(identity, 'operator');
      const body = request.body ?? {};
      if (body.to_node_id === undefined || body.plan === undefined || body.reason === undefined) {
        throw new ProtocolError('VALIDATION_FAILED', 'to_node_id, plan and reason are required');
      }
      const migration = await withTransaction(pool, async (_tx, client) =>
        requestMigration(createTx(client), {
          tenantId: identity.tenantId,
          regionId: request.params.id,
          toNodeId: body.to_node_id!,
          ...(body.from_node_id === undefined ? {} : { fromNodeId: body.from_node_id }),
          plan: body.plan!,
          requestedBy: `user:${identity.userId}`,
          reason: body.reason!,
        }),
      );
      return reply.code(201).send({ migration });
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get<{ Params: { migrationId: string } }>(
    '/api/v1/regions/migrations/:migrationId',
    async (request, reply) => {
      try {
        const identity = await user(request);
        const migration = await getMigration(db, identity.tenantId, request.params.migrationId);
        if (migration === null) {
          throw new ProtocolError('VALIDATION_FAILED', 'migration does not exist');
        }
        return { migration };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{
    Params: { migrationId: string };
    Body: { to_stage?: string; failure_reason?: string };
  }>('/api/v1/regions/migrations/:migrationId/advance', async (request, reply) => {
    try {
      const identity = await user(request);
      requireRole(identity, 'operator');
      const toStage = request.body?.to_stage;
      if (toStage === undefined) {
        throw new ProtocolError('VALIDATION_FAILED', 'to_stage is required');
      }
      const migration = await withTransaction(pool, async (_tx, client) =>
        advanceMigration(createTx(client), {
          tenantId: identity.tenantId,
          migrationId: request.params.migrationId,
          toStage: toStage as MigrationStage,
          actor: `user:${identity.userId}`,
          ...(request.body?.failure_reason === undefined
            ? {}
            : { failureReason: request.body.failure_reason }),
        }),
      );
      return { migration };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // -------------------------------------------------------------------------
  // World layout (§25.2, §37.8; separate from the projection)
  // -------------------------------------------------------------------------
  app.get('/api/v1/world/layout', async (request, reply) => {
    try {
      const identity = await user(request);
      const layout = await readLayout(db, identity.tenantId, identity.userId);
      return {
        layout,
        layout_version: layout?.layout_version ?? 0,
        source: layout === null ? 'generated_default' : 'saved',
      };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.put<{
    Body: {
      regions?: { region_id: string; x: number; y: number; width?: number; height?: number }[];
      viewport?: { zoom: number; center_x?: number; center_y?: number };
      expected_version?: number;
    };
  }>('/api/v1/world/layout', async (request, reply) => {
    try {
      const identity = await user(request);
      const body = request.body ?? {};
      if (body.regions === undefined) {
        throw new ProtocolError('VALIDATION_FAILED', 'regions is required');
      }
      const layout = await withTransaction(pool, async (_tx, client) =>
        saveLayout(createTx(client), {
          tenantId: identity.tenantId,
          principalId: identity.userId,
          regions: body.regions!,
          ...(body.viewport === undefined ? {} : { viewport: body.viewport }),
          ...(body.expected_version === undefined
            ? {}
            : { expectedVersion: body.expected_version }),
        }),
      );
      return { layout };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.delete('/api/v1/world/layout', async (request, reply) => {
    try {
      const identity = await user(request);
      const reset = await withTransaction(pool, async (_tx, client) =>
        resetLayout(createTx(client), identity.tenantId, identity.userId),
      );
      return { reset };
    } catch (err) {
      return fail(reply, err);
    }
  });
}
