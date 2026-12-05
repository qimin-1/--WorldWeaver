/**
 * The tool gateway's ports, backed by PostgreSQL (WH-SPEC-001 §11.2, §11.3, §10.5, §30.6).
 *
 * `invokeTool` in the capabilities package is the pipeline and knows no database; this adapter
 * is what makes it real. Each port method runs in its own short transaction, and that is the
 * point rather than a detail: the operation row commits before the capability runs, the lease
 * claim commits before anything can race for it, and the settlement commits after. Wrapping the
 * whole call in one transaction would hide the claim from other callers until it was over and
 * would lose the "what was in flight" record that crash recovery depends on.
 *
 * What each check refuses, and why it is here rather than in a prompt:
 *
 *  - `authorizeTaskCapability` — the capability is in the task's allowance and the attempt is
 *    still the task's current one. A superseded attempt loses its authority the moment a newer
 *    one exists (§30.6).
 *  - `checkPresence` — the session is active, unexpired, lists the capability, and belongs to
 *    this very task and agent (§37.4).
 *  - `checkApproval` — `human_required` without a matching approval is `APPROVAL_REQUIRED`;
 *    a policy-gated capability is refused until a policy-decision path exists. It fails closed.
 */

import { createHash } from 'node:crypto';

import { and, eq } from 'drizzle-orm';
import type { Pool } from 'pg';

import {
  advanceOperation,
  beginOperation,
  createLeasePort,
  findOperation,
  recordProviderOperationId as saveProviderOperationId,
  type CallContext,
  type GatewayPorts,
  type OperationStage,
} from '@world-harness/capabilities';
import {
  canonicalJson,
  EventStore,
  tables,
  withTransaction,
  type Db,
  type Tx,
} from '@world-harness/events';
import { newId, ProtocolError, TOOL_EVENTS } from '@world-harness/protocol';
import { assertSessionUsable } from '@world-harness/regions';

export interface ConsumeApprovalInput {
  readonly approvalId: string;
  readonly capability: string;
  readonly parameters: Record<string, unknown>;
  readonly nowMs: number;
}

export interface GatewayPortsOptions {
  readonly db: Db;
  readonly pool: Pool;
  /** Argument validation; see `createArgumentValidator` in the capabilities package. */
  readonly validateArgs: GatewayPorts['validateArgs'];
  /** Consumes a human approval for an exact proposal. Throws when it is missing, stale or changed. */
  readonly consumeApproval?: (tx: Tx, input: ConsumeApprovalInput) => Promise<void>;
  readonly nowMs?: () => number;
}

/** Compact enough to keep in the operation row; larger outputs belong in an artifact. */
const MAX_STORED_OUTPUT_CHARACTERS = 8_000;

const FINISHED_TASK_STATUSES = [
  'succeeded',
  'failed',
  'cancelled',
  'partially_succeeded',
  'cancel_requested',
];

/** Stages a settlement walks through before it can record an outcome. */
const ONWARD: Partial<Record<OperationStage, OperationStage>> = {
  lease_pending: 'leased',
  leased: 'dispatched',
};

function compact(value: unknown): unknown {
  const text = JSON.stringify(value ?? null);
  if (text === undefined || text.length <= MAX_STORED_OUTPUT_CHARACTERS) return value ?? null;
  return {
    truncated: true,
    characters: text.length,
    preview: text.slice(0, MAX_STORED_OUTPUT_CHARACTERS),
  };
}

function stateOf(row: { lastKnownState: unknown }): Record<string, unknown> {
  return row.lastKnownState !== null && typeof row.lastKnownState === 'object'
    ? (row.lastKnownState as Record<string, unknown>)
    : {};
}

function text(state: Record<string, unknown>, key: string): string | undefined {
  return typeof state[key] === 'string' ? (state[key] as string) : undefined;
}

export function createGatewayPorts(options: GatewayPortsOptions): GatewayPorts {
  const { db, pool } = options;
  const nowMs = options.nowMs ?? Date.now;

  const run = <T>(body: (tx: Tx) => Promise<T>): Promise<T> =>
    withTransaction(pool, (tx) => body(tx));

  const capabilityNameOf = async (tx: Tx, ctx: CallContext): Promise<string> => {
    const [row] = await tx
      .select({ name: tables.capabilities.name })
      .from(tables.capabilities)
      .where(
        and(
          eq(tables.capabilities.tenantId, ctx.tenantId),
          eq(tables.capabilities.id, ctx.capabilityId),
        ),
      )
      .limit(1);
    if (row === undefined) {
      throw new ProtocolError('VALIDATION_FAILED', 'the capability is not in the catalogue', {
        details: { capability_id: ctx.capabilityId },
      });
    }
    return row.name;
  };

  /** The pipeline names an operation by id alone; the row carries everything else. */
  const loadOperation = async (tx: Tx, operationId: string) => {
    const [row] = await tx
      .select({
        tenantId: tables.toolOperations.tenantId,
        taskAttemptId: tables.toolOperations.taskAttemptId,
        status: tables.toolOperations.status,
        lastKnownState: tables.toolOperations.lastKnownState,
      })
      .from(tables.toolOperations)
      .where(eq(tables.toolOperations.id, operationId))
      .limit(1);
    if (row === undefined) {
      throw new ProtocolError('VALIDATION_FAILED', 'tool operation does not exist', {
        details: { operation_id: operationId },
      });
    }
    return { ...row, status: row.status as OperationStage, state: stateOf(row) };
  };

  return {
    leases: {
      acquire: (input) => run((tx) => createLeasePort(tx).acquire(input)),
      release: (tenantId, leaseId) => run((tx) => createLeasePort(tx).release(tenantId, leaseId)),
      assertFencing: (tenantId, resourceKey, check, atMs) =>
        run((tx) => createLeasePort(tx).assertFencing(tenantId, resourceKey, check, atMs)),
    },

    validateArgs: options.validateArgs,

    async authorizeTaskCapability(ctx) {
      await run(async (tx) => {
        const capability = await capabilityNameOf(tx, ctx);
        const [task] = await tx
          .select({
            allowed: tables.tasks.allowedCapabilities,
            status: tables.tasks.status,
            currentAttemptId: tables.tasks.currentAttemptId,
          })
          .from(tables.tasks)
          .where(and(eq(tables.tasks.tenantId, ctx.tenantId), eq(tables.tasks.id, ctx.taskId)))
          .limit(1);
        if (task === undefined) {
          throw new ProtocolError('PERMISSION_DENIED', 'the task of this call does not exist', {
            details: { task_id: ctx.taskId },
          });
        }
        if (FINISHED_TASK_STATUSES.includes(task.status)) {
          throw new ProtocolError('PERMISSION_DENIED', `the task is ${task.status}`, {
            details: { task_id: ctx.taskId, status: task.status },
          });
        }
        if (task.currentAttemptId !== ctx.attemptId) {
          throw new ProtocolError(
            'PERMISSION_DENIED',
            'this attempt is no longer the current attempt of the task',
            { details: { task_id: ctx.taskId, attempt_id: ctx.attemptId } },
          );
        }
        const allowed = Array.isArray(task.allowed) ? (task.allowed as string[]) : [];
        if (!allowed.includes(capability)) {
          throw new ProtocolError(
            'PERMISSION_DENIED',
            `capability ${capability} is not in the allowance of the task`,
            { details: { task_id: ctx.taskId, capability, allowed } },
          );
        }
      });
    },

    async checkPresence(ctx) {
      await run(async (tx) => {
        const capability = await capabilityNameOf(tx, ctx);
        // Status, expiry and the session's own capability list (§37.4).
        const session = await assertSessionUsable(
          tx,
          ctx.tenantId,
          ctx.presenceSessionId,
          capability,
          nowMs(),
        );
        if (session.taskId !== ctx.taskId) {
          throw new ProtocolError(
            'PERMISSION_DENIED',
            'the presence session belongs to another task',
            { details: { session_id: ctx.presenceSessionId, session_task_id: session.taskId } },
          );
        }
        const [row] = await tx
          .select({ agentInstanceId: tables.presenceSessions.agentInstanceId })
          .from(tables.presenceSessions)
          .where(eq(tables.presenceSessions.id, ctx.presenceSessionId))
          .limit(1);
        if (row?.agentInstanceId !== ctx.agentInstanceId) {
          throw new ProtocolError(
            'PERMISSION_DENIED',
            'the presence session belongs to another agent',
            {
              details: { session_id: ctx.presenceSessionId },
            },
          );
        }
      });
    },

    async checkApproval(ctx, risk, requirement) {
      if (requirement !== 'human_required') {
        // 'policy': there is no policy-decision path yet, so the gate stays shut. 'forbidden'
        // never reaches here; the pipeline refuses it before asking.
        throw new ProtocolError(
          'APPROVAL_REQUIRED',
          'this capability is policy-gated and no automatic policy decision is configured',
          {
            details: { capability_id: ctx.capabilityId, risk, approval: requirement },
            safeToExpose: true,
          },
        );
      }
      const approvalId = ctx.approvalId;
      const consume = options.consumeApproval;
      if (approvalId === undefined || consume === undefined) {
        throw new ProtocolError(
          'APPROVAL_REQUIRED',
          `actions at risk ${risk} run only after a human approves the exact call`,
          { details: { capability_id: ctx.capabilityId, risk }, safeToExpose: true },
        );
      }
      try {
        await run(async (tx) =>
          consume(tx, {
            approvalId,
            capability: await capabilityNameOf(tx, ctx),
            parameters: ctx.args,
            nowMs: nowMs(),
          }),
        );
      } catch (err) {
        throw new ProtocolError(
          'APPROVAL_STALE',
          `the approval cannot be used for this call: ${err instanceof Error ? err.message : String(err)}`,
          { details: { approval_id: approvalId } },
        );
      }
    },

    findOperation: async (ctx) => {
      const found = await findOperation(db, ctx.tenantId, ctx.capabilityId, ctx.idempotencyKey);
      return found === null
        ? null
        : { id: found.operation_id, inputHash: found.normalized_input_hash, status: found.status };
    },

    async createOperation(ctx, inputHash, risk) {
      return run(async (tx) => {
        const { operation, replayed } = await beginOperation(tx, {
          tenantId: ctx.tenantId,
          taskAttemptId: ctx.attemptId,
          capabilityId: ctx.capabilityId,
          idempotencyKey: ctx.idempotencyKey,
          normalizedInputHash: inputHash,
          nowMs: nowMs(),
        });
        if (replayed) {
          if (operation.normalized_input_hash !== inputHash) {
            throw new ProtocolError(
              'IDEMPOTENCY_CONFLICT',
              'the same idempotency key was used with different arguments',
              { details: { operation_id: operation.operation_id } },
            );
          }
          return operation.operation_id;
        }
        // One stage at a time: the row records how far the call got if the process dies here.
        for (const toStage of ['validated', 'authorized', 'lease_pending'] as const) {
          await advanceOperation(tx, {
            tenantId: ctx.tenantId,
            operationId: operation.operation_id,
            toStage,
            lastKnownState: {
              risk,
              task_id: ctx.taskId,
              principal_id: ctx.principalId,
              agent_instance_id: ctx.agentInstanceId,
              presence_session_id: ctx.presenceSessionId,
              trace_id: ctx.traceId,
            },
            nowMs: nowMs(),
          });
        }
        return operation.operation_id;
      });
    },

    async recordProviderOperationId(operationId, externalOperationId) {
      await run(async (tx) => {
        const row = await loadOperation(tx, operationId);
        await saveProviderOperationId(tx, row.tenantId, operationId, externalOperationId);
      });
    },

    /**
     * Record what the capability returned, and the event that says so.
     *
     * The pipeline's own `appendEvent` hook is left unused on purpose: it is handed an operation
     * id and nothing else, while the event needs the task, the attempt and the agent. Those are
     * on the row (written at creation), so the event is emitted here where they are known.
     */
    async settleOperation(operationId, outcome) {
      await run(async (tx) => {
        let row = await loadOperation(tx, operationId);
        for (let next = ONWARD[row.status]; next !== undefined; next = ONWARD[row.status]) {
          row = {
            ...row,
            status: (
              await advanceOperation(tx, {
                tenantId: row.tenantId,
                operationId,
                toStage: next,
                nowMs: nowMs(),
              })
            ).status,
          };
        }
        // Anything other than `dispatched` was already settled, or never got under way.
        if (row.status !== 'dispatched') return;

        const settled: OperationStage =
          outcome.kind === 'succeeded'
            ? 'succeeded'
            : outcome.kind === 'failed'
              ? 'failed'
              : 'unknown';
        const detail: Record<string, unknown> =
          outcome.kind === 'succeeded'
            ? { output: compact(outcome.output) }
            : outcome.kind === 'failed'
              ? { error_code: outcome.errorCode, message: outcome.message }
              : { reason: outcome.reason };
        await advanceOperation(tx, {
          tenantId: row.tenantId,
          operationId,
          toStage: settled,
          lastKnownState: {
            outcome: outcome.kind,
            settled_at: new Date(nowMs()).toISOString(),
            ...detail,
          },
          nowMs: nowMs(),
        });

        const agentInstanceId = text(row.state, 'agent_instance_id');
        const taskId = text(row.state, 'task_id');
        const traceId = text(row.state, 'trace_id');
        const at = new Date(nowMs()).toISOString();
        const eventId =
          outcome.kind === 'succeeded'
            ? TOOL_EVENTS.finished
            : outcome.kind === 'failed'
              ? TOOL_EVENTS.failed
              : TOOL_EVENTS.resultUnknown;
        await new EventStore(tx).append(
          {
            tenant_id: row.tenantId,
            occurred_at: at,
            received_at: at,
            source: { kind: 'agent', id: agentInstanceId ?? 'tool-gateway' },
            subject: { kind: 'tool_operation', id: operationId },
            sensitivity: 'internal',
            ...(agentInstanceId === undefined ? {} : { agent_instance_id: agentInstanceId }),
            ...(taskId === undefined ? {} : { task_id: taskId }),
            attempt_id: row.taskAttemptId,
            ...(traceId === undefined ? {} : { trace_id: traceId }),
            event_type: eventId,
            data: {
              operation_id: operationId,
              outcome: outcome.kind,
              ...(outcome.kind === 'succeeded'
                ? {}
                : {
                    error_code: outcome.kind === 'unknown' ? 'RESULT_UNKNOWN' : outcome.errorCode,
                  }),
            },
          },
          newId(),
        );
      });
    },

    // Capabilities run by the centre itself have no separate provider to be unhealthy.
    assertProviderHealthy: async () => {},

    hashArgs: (args) => `sha256:${createHash('sha256').update(canonicalJson(args)).digest('hex')}`,
  };
}

// ---------------------------------------------------------------------------
// Reading and concluding operations
// ---------------------------------------------------------------------------

/** What a verifier needs to see about one operation, read from the row rather than from the model. */
export interface OperationEvidenceRow {
  readonly operation_id: string;
  readonly capability: string;
  readonly risk: string;
  readonly status: OperationStage;
  /** The output the capability returned, as stored at settlement. */
  readonly output: unknown;
  readonly error_code: string | null;
}

export async function operationsForAttempt(
  db: Db,
  tenantId: string,
  attemptId: string,
): Promise<readonly OperationEvidenceRow[]> {
  const rows = await db
    .select({
      id: tables.toolOperations.id,
      status: tables.toolOperations.status,
      lastKnownState: tables.toolOperations.lastKnownState,
      name: tables.capabilities.name,
      risk: tables.capabilities.riskLevel,
    })
    .from(tables.toolOperations)
    .innerJoin(tables.capabilities, eq(tables.capabilities.id, tables.toolOperations.capabilityId))
    .where(
      and(
        eq(tables.toolOperations.tenantId, tenantId),
        eq(tables.toolOperations.taskAttemptId, attemptId),
      ),
    )
    .orderBy(tables.toolOperations.createdAt);
  return rows.map((row) => {
    const state = stateOf(row);
    return {
      operation_id: row.id,
      capability: row.name,
      risk: row.risk,
      status: row.status as OperationStage,
      output: state['output'] ?? null,
      error_code: text(state, 'error_code') ?? null,
    };
  });
}

export type OperationVerdict = 'verified' | 'failed_verification' | 'abandoned';

/**
 * Take an operation off its unfinished path and release it.
 *
 * A succeeded operation first receives the verifier's verdict, `verified` or
 * `failed_verification`. One that had not succeeded — it failed, was never established, or was
 * still under way when the attempt ended — is recorded as `failed`: for a read-only capability
 * that is the whole truth, and for a write it leaves the row saying the result was never
 * established. An operation already released is left alone.
 */
export async function concludeOperation(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly operationId: string;
    readonly verdict: OperationVerdict;
    readonly nowMs?: number;
  },
): Promise<OperationStage | null> {
  const atMs = input.nowMs ?? Date.now();
  const step = async (
    toStage: OperationStage,
    extra: Record<string, unknown> = {},
  ): Promise<OperationStage> =>
    (
      await advanceOperation(tx, {
        tenantId: input.tenantId,
        operationId: input.operationId,
        toStage,
        lastKnownState: { conclusion: input.verdict, ...extra },
        nowMs: atMs,
      })
    ).status;

  const rows = await tx
    .select({ status: tables.toolOperations.status })
    .from(tables.toolOperations)
    .where(
      and(
        eq(tables.toolOperations.tenantId, input.tenantId),
        eq(tables.toolOperations.id, input.operationId),
      ),
    )
    .limit(1);
  const current: OperationStage | null =
    rows[0] === undefined ? null : (rows[0].status as OperationStage);
  if (current === null || current === 'released' || current === 'cancelled') return current;

  if (current === 'succeeded') {
    await step(input.verdict === 'verified' ? 'verified' : 'failed_verification');
  } else if (current === 'unknown') {
    // `unknown` releases directly; it cannot be declared failed without a reconciliation.
    return step('released', { reason: 'released at the end of the attempt' });
  } else if (current !== 'failed' && current !== 'verified' && current !== 'failed_verification') {
    await step('failed', { reason: 'the attempt ended before a result' });
  }
  return step('released');
}
