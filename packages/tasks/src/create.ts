/**
 * Task creation (WH-SPEC-001 §12.1, §12.5, §18.3, §29.3, §39.3).
 *
 * Creating a task is a write with four checks that must all happen before the row exists:
 *
 *  - the TaskSpec validates (explicit completion criteria, explicit capabilities);
 *  - every allowed region exists in this tenant;
 *  - every capability exists in the catalogue once the catalogue is populated;
 *  - a repeated idempotency key with different input is a conflict, not a second task.
 *
 * The row and its `task.proposed`/`task.queued` events are written in one transaction, so an
 * admitted task cannot be visible without the facts that explain how it got there (§7.3).
 */

import { and, desc, eq } from 'drizzle-orm';

import { newId, ProtocolError, TASK_EVENTS } from '@world-harness/protocol';
import { EventStore, tables, type Tx } from '@world-harness/events';

import {
  assertTaskTransition,
  normalizeInputHash,
  validateTaskSpec,
  type TaskBudget,
  type TaskSpec,
  type TaskStatus,
} from './task.js';

export interface CreateTaskInput {
  readonly tenantId: string;
  readonly title: string;
  readonly goal: string;
  readonly createdBy: string;
  readonly allowedRegions?: readonly string[];
  readonly allowedCapabilities?: readonly string[];
  readonly completionCriteria?: readonly string[];
  readonly budget?: TaskBudget;
  readonly priority?: number;
  readonly parentTaskId?: string;
  readonly dataScope?: Record<string, unknown>;
  readonly idempotency?: { readonly key: string; readonly windowSeconds: number };
  /** Defaults to true: a task that passes validation is ready for admission. */
  readonly queue?: boolean;
  readonly nowMs?: number;
}

export interface CreateTaskResult {
  readonly taskId: string;
  readonly status: TaskStatus;
  readonly deduplicated: boolean;
  /** Non-fatal observations, e.g. "the capability catalogue is empty". */
  readonly warnings: readonly string[];
}

function normaliseList(values: readonly string[] | undefined): string[] {
  return (values ?? []).map((value) => value.trim()).filter((value) => value.length > 0);
}

function assertUnique(values: readonly string[], field: string): void {
  if (new Set(values).size !== values.length) {
    throw new ProtocolError('VALIDATION_FAILED', `${field} contains duplicates`);
  }
}

function idempotencyFingerprint(input: {
  readonly title: string;
  readonly goal: string;
  readonly allowedRegions: readonly string[];
  readonly allowedCapabilities: readonly string[];
  readonly completionCriteria: readonly string[];
  readonly budget: TaskBudget | undefined;
}): string {
  return normalizeInputHash({
    title: input.title,
    goal: input.goal,
    allowed_regions: [...input.allowedRegions].sort(),
    allowed_capabilities: [...input.allowedCapabilities].sort(),
    completion_criteria: [...input.completionCriteria].sort(),
    budget: input.budget ?? null,
  });
}

/**
 * Create a task and queue it unless the caller explicitly wants to keep it in `proposed`.
 *
 * The capability check is deliberately conditional on the catalogue being populated. A fresh
 * deployment whose catalogue has not been registered yet must still be able to create a task;
 * the response carries a warning so the gap is visible instead of being mistaken for a pass.
 */
export async function createTask(tx: Tx, input: CreateTaskInput): Promise<CreateTaskResult> {
  const nowMs = input.nowMs ?? Date.now();
  const title = input.title.trim();
  const goal = input.goal.trim();
  const warnings: string[] = [];

  const allowedRegions = normaliseList(input.allowedRegions);
  const allowedCapabilities = normaliseList(input.allowedCapabilities);
  const completionCriteria = normaliseList(input.completionCriteria);
  assertUnique(allowedRegions, 'allowed_regions');
  assertUnique(allowedCapabilities, 'allowed_capabilities');

  if (input.idempotency !== undefined) {
    if (input.idempotency.key.trim().length === 0) {
      throw new ProtocolError('VALIDATION_FAILED', 'idempotency key must not be empty');
    }
    if (!Number.isInteger(input.idempotency.windowSeconds) || input.idempotency.windowSeconds < 0) {
      throw new ProtocolError(
        'VALIDATION_FAILED',
        'idempotency window_seconds must be a non-negative integer',
      );
    }
  }

  const priority = input.priority ?? 0;
  if (!Number.isInteger(priority)) {
    throw new ProtocolError('VALIDATION_FAILED', 'priority must be an integer');
  }

  const taskId = newId(nowMs);
  const spec: TaskSpec = {
    task_spec_version: 1,
    task_id: taskId,
    tenant_id: input.tenantId,
    title,
    goal,
    created_by: input.createdBy,
    allowed_regions: allowedRegions,
    allowed_capabilities: allowedCapabilities,
    completion_criteria: completionCriteria,
    ...(input.dataScope === undefined ? {} : { data_scope: input.dataScope }),
    ...(input.budget === undefined ? {} : { budget: input.budget }),
    ...(input.idempotency === undefined
      ? {}
      : {
          idempotency: {
            key: input.idempotency.key,
            window_seconds: input.idempotency.windowSeconds,
          },
        }),
  };
  validateTaskSpec(spec);

  // Regions are real rows, not free-form strings: a typo must fail at submission, not when a
  // worker eventually tries to enter a region that does not exist.
  if (allowedRegions.length > 0) {
    const rows = await tx
      .select({ id: tables.regions.id })
      .from(tables.regions)
      .where(eq(tables.regions.tenantId, input.tenantId));
    const known = new Set(rows.map((row) => row.id));
    const missing = allowedRegions.filter((regionId) => !known.has(regionId));
    if (missing.length > 0) {
      throw new ProtocolError('VALIDATION_FAILED', 'allowed_regions references unknown regions', {
        details: { missing },
      });
    }
  }

  // Capability existence is checked against the catalogue when it has entries. Filtering by the
  // tenant is important: another tenant's capability name is not authority for this one.
  const catalogue = await tx
    .select({ name: tables.capabilities.name })
    .from(tables.capabilities)
    .where(eq(tables.capabilities.tenantId, input.tenantId));
  if (catalogue.length === 0) {
    warnings.push('capability_catalogue_empty');
  } else if (allowedCapabilities.length > 0) {
    const known = new Set(catalogue.map((row) => row.name));
    const missing = allowedCapabilities.filter((name) => !known.has(name));
    if (missing.length > 0) {
      throw new ProtocolError(
        'VALIDATION_FAILED',
        'allowed_capabilities are not in the catalogue',
        {
          details: { missing },
        },
      );
    }
  }

  if (input.idempotency !== undefined) {
    const existing = await tx
      .select()
      .from(tables.tasks)
      .where(
        and(
          eq(tables.tasks.tenantId, input.tenantId),
          eq(tables.tasks.idempotencyKey, input.idempotency.key),
        ),
      )
      .orderBy(desc(tables.tasks.createdAt))
      .limit(1);

    const previous = existing[0];
    if (previous !== undefined) {
      const withinWindow =
        input.idempotency.windowSeconds === 0 ||
        nowMs - previous.createdAt.getTime() <= input.idempotency.windowSeconds * 1000;
      if (withinWindow) {
        const previousSpec = previous.spec as Partial<TaskSpec>;
        const previousFingerprint = idempotencyFingerprint({
          title: typeof previousSpec.title === 'string' ? previousSpec.title : previous.title,
          goal: typeof previousSpec.goal === 'string' ? previousSpec.goal : previous.goal,
          allowedRegions: Array.isArray(previousSpec.allowed_regions)
            ? previousSpec.allowed_regions
            : [],
          allowedCapabilities: Array.isArray(previousSpec.allowed_capabilities)
            ? previousSpec.allowed_capabilities
            : [],
          completionCriteria: Array.isArray(previousSpec.completion_criteria)
            ? previousSpec.completion_criteria
            : [],
          budget: previousSpec.budget,
        });
        if (
          previousFingerprint ===
          idempotencyFingerprint({
            title,
            goal,
            allowedRegions,
            allowedCapabilities,
            completionCriteria,
            budget: input.budget,
          })
        ) {
          return {
            taskId: previous.id,
            status: previous.status as TaskStatus,
            deduplicated: true,
            warnings,
          };
        }
        throw new ProtocolError(
          'IDEMPOTENCY_CONFLICT',
          'the same idempotency key was used with different task input',
          { details: { task_id: previous.id } },
        );
      }
    }
  }

  await tx.insert(tables.tasks).values({
    id: taskId,
    tenantId: input.tenantId,
    title,
    goal,
    createdBy: input.createdBy,
    spec,
    status: 'proposed',
    allowedRegions,
    allowedCapabilities,
    parentTaskId: input.parentTaskId ?? null,
    priority,
    budget: input.budget ?? {},
    idempotencyKey: input.idempotency?.key ?? null,
    idempotencyWindowSeconds: input.idempotency?.windowSeconds ?? null,
    queuedAt: null,
  });

  const store = new EventStore(tx);
  await store.append(
    {
      tenant_id: input.tenantId,
      occurred_at: new Date(nowMs).toISOString(),
      received_at: new Date(nowMs).toISOString(),
      source: { kind: 'user', id: input.createdBy },
      subject: { kind: 'task', id: taskId },
      task_id: taskId,
      principal_id: input.createdBy,
      sensitivity: 'internal',
      event_type: TASK_EVENTS.proposed,
      data: {
        title,
        goal,
        priority,
        allowed_regions: allowedRegions,
        allowed_capabilities: allowedCapabilities,
        completion_criteria: completionCriteria,
      },
    },
    newId(nowMs),
  );

  let status: TaskStatus = 'proposed';
  if (input.queue !== false) {
    assertTaskTransition('proposed', 'queued');
    await tx
      .update(tables.tasks)
      .set({ status: 'queued', queuedAt: new Date(nowMs), updatedAt: new Date(nowMs) })
      .where(and(eq(tables.tasks.tenantId, input.tenantId), eq(tables.tasks.id, taskId)));

    await store.append(
      {
        tenant_id: input.tenantId,
        occurred_at: new Date(nowMs).toISOString(),
        received_at: new Date(nowMs).toISOString(),
        source: { kind: 'user', id: input.createdBy },
        subject: { kind: 'task', id: taskId },
        task_id: taskId,
        principal_id: input.createdBy,
        sensitivity: 'internal',
        event_type: TASK_EVENTS.queued,
        data: { priority, queue_reason: 'created and admitted to the queue' },
      },
      newId(nowMs),
    );
    status = 'queued';
  }

  return { taskId, status, deduplicated: false, warnings };
}
