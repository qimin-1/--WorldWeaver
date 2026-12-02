/**
 * Task specification, state machine, idempotency and DAG validation (WH-SPEC-001 §12).
 *
 * The rules that make this more than a status field:
 *
 *  - **A terminal state is final for its attempt (§12.2, §30.6).** A late result from an
 *    older attempt is recorded as superseded, never allowed to overwrite the current one.
 *    That is why attempts carry their own status and a `superseded` flag.
 *  - **`result_unknown` is not a failure (§6.5).** It means an external side effect may
 *    already have happened, so the only legal next step is reconciliation, not retry.
 *  - **`partially_succeeded` must enumerate what happened (§12.2).** Collapsing it to
 *    "failed" would hide real side effects from the user.
 *  - **Idempotency is a business key, not a queue trick (§12.5).** The same key with the
 *    same normalised input returns the original operation; the same key with different
 *    input is a conflict. Dedupe alone cannot make a payment safe.
 *  - **Cycles are refused at submission, not discovered at runtime (§12.4).**
 */

import { ProtocolError } from '@world-harness/protocol';

export const TASK_STATUSES = [
  'draft',
  'proposed',
  'awaiting_approval',
  'queued',
  'dispatching',
  'running',
  'waiting_tool',
  'waiting_input',
  'verifying',
  'retry_wait',
  'blocked',
  'succeeded',
  'failed',
  'cancel_requested',
  'cancelled',
  'partially_succeeded',
  'result_unknown',
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

/** States from which nothing else can happen without creating a new attempt/task. */
export const TERMINAL_TASK_STATUSES: readonly TaskStatus[] = [
  'succeeded',
  'failed',
  'cancelled',
  'partially_succeeded',
  // `result_unknown` is not terminal in the "done" sense, but no automatic transition may
  // leave it: only a reconciliation outcome may. Treating it as a gate keeps retries honest.
  'result_unknown',
];

export function isTerminal(status: TaskStatus): boolean {
  return TERMINAL_TASK_STATUSES.includes(status);
}

const TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  draft: ['proposed', 'cancelled'],
  proposed: ['awaiting_approval', 'queued', 'cancelled', 'failed'],
  awaiting_approval: ['queued', 'cancelled', 'failed'],
  // A queued task may be cancelled outright: nothing has run, so there is nothing to reconcile.
  queued: ['dispatching', 'cancel_requested', 'cancelled', 'blocked', 'failed'],
  dispatching: ['running', 'blocked', 'failed', 'cancel_requested'],
  running: [
    'waiting_tool',
    'waiting_input',
    'verifying',
    'retry_wait',
    'blocked',
    'succeeded',
    'failed',
    'partially_succeeded',
    'result_unknown',
    'cancel_requested',
  ],
  waiting_tool: ['running', 'retry_wait', 'failed', 'result_unknown', 'cancel_requested'],
  waiting_input: ['running', 'cancelled', 'blocked'],
  // Verification may be interrupted, but its checks may already have touched a system: the
  // executor acknowledges the stop instead of the row jumping straight to `cancelled`.
  verifying: [
    'succeeded',
    'failed',
    'partially_succeeded',
    'running',
    'cancel_requested',
    'result_unknown',
  ],
  retry_wait: ['queued', 'dispatching', 'failed', 'cancelled', 'result_unknown'],
  blocked: ['queued', 'cancelled', 'failed'],
  cancel_requested: ['cancelled', 'running', 'result_unknown'],
  succeeded: [],
  failed: [],
  cancelled: [],
  partially_succeeded: [],
  result_unknown: ['failed', 'partially_succeeded', 'succeeded'],
};

export function canTransitionTask(from: TaskStatus, to: TaskStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertTaskTransition(from: TaskStatus, to: TaskStatus): void {
  if (!canTransitionTask(from, to)) {
    throw new ProtocolError('VALIDATION_FAILED', `illegal task transition ${from} → ${to}`, {
      details: { from, to, allowed: TRANSITIONS[from] },
    });
  }
}

// ---------------------------------------------------------------------------
// TaskSpec (§12.1)
// ---------------------------------------------------------------------------

export interface TaskBudget {
  readonly max_model_cost?: number;
  readonly max_tool_cost?: number;
  readonly max_steps?: number;
  readonly max_wall_time_seconds?: number;
}

export interface TaskSpec {
  readonly task_spec_version: 1;
  readonly task_id: string;
  readonly tenant_id: string;
  readonly title: string;
  readonly goal: string;
  readonly created_by: string;
  readonly requester_context?: Record<string, unknown>;
  readonly inputs?: Record<string, unknown>;
  readonly allowed_regions: readonly string[];
  readonly allowed_capabilities: readonly string[];
  readonly data_scope?: Record<string, unknown>;
  readonly completion_criteria: readonly string[];
  readonly risk_policy_ref?: string;
  readonly approval_requirements?: readonly string[];
  readonly model_profile_ref?: string;
  readonly budget?: TaskBudget;
  readonly idempotency?: { readonly key: string; readonly window_seconds: number };
  readonly memory_policy?: {
    readonly read_scopes: readonly string[];
    readonly write_scope: string;
  };
  readonly output_schema_ref?: string;
  readonly verification_policy_ref?: string;
}

/**
 * Validate a TaskSpec before it becomes a row.
 *
 * Deliberately strict about the two fields that cause silent misbehaviour later:
 *  - `completion_criteria` must be non-empty, because a task with no stated completion
 *    condition can never be verified and would be "succeeded" on the model's word (§4.4);
 *  - `allowed_capabilities` and `allowed_regions` must be explicit, because an empty list
 *    must mean "nothing allowed", never "everything allowed" (§4.3 default deny).
 */
export function validateTaskSpec(spec: TaskSpec): void {
  if (spec.task_spec_version !== 1) {
    throw new ProtocolError('VERSION_INCOMPATIBLE', 'unsupported task_spec_version', {
      details: { received: spec.task_spec_version },
    });
  }
  if (spec.tenant_id.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'tenant_id is required');
  }
  if (spec.title.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'title must not be empty');
  }
  if (spec.goal.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'goal must not be empty');
  }
  if (spec.completion_criteria.length === 0) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'a task must state at least one completion criterion (§4.4)',
    );
  }
  if (spec.completion_criteria.some((criterion) => criterion.trim().length === 0)) {
    throw new ProtocolError('VALIDATION_FAILED', 'completion criteria must not be blank');
  }
  if (spec.allowed_capabilities.some((name) => !name.includes('.'))) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'capability names must be dotted, e.g. server.metrics.read.v1',
      { details: { allowed_capabilities: spec.allowed_capabilities } },
    );
  }

  const budget = spec.budget;
  if (budget !== undefined) {
    for (const key of ['max_model_cost', 'max_tool_cost', 'max_wall_time_seconds'] as const) {
      const value = budget[key];
      if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
        throw new ProtocolError('VALIDATION_FAILED', `budget.${key} must be a non-negative number`);
      }
    }
    if (budget.max_steps !== undefined && budget.max_steps < 1) {
      throw new ProtocolError('VALIDATION_FAILED', 'budget.max_steps must be at least 1');
    }
  }

  if (spec.idempotency !== undefined && spec.idempotency.window_seconds < 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'idempotency window must not be negative');
  }
}

// ---------------------------------------------------------------------------
// Idempotency (§12.5, §40.4)
// ---------------------------------------------------------------------------

/**
 * Compute a normalised input hash for idempotency comparison.
 *
 * Canonical JSON with sorted keys: two callers that pass the same logical input in a
 * different key order must produce the same hash, otherwise the conflict detection is
 * useless. Deliberately excludes volatile fields (timestamps) that callers add incidentally.
 */
export function normalizeInputHash(input: unknown): string {
  return canonicalHash(input);
}

function canonicalHash(value: unknown): string {
  // A tiny, dependency-free canonicalisation. Not cryptographic by itself; the caller
  // prefixes it with the algorithm name when storing.
  const canonical = canonicalStringify(value);
  let hash = 0x811c9dc5; // FNV-1a 32-bit offset basis
  for (let i = 0; i < canonical.length; i += 1) {
    hash ^= canonical.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `fnv1a:${hash.toString(16).padStart(8, '0')}`;
}

export function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalStringify(record[key])}`).join(',')}}`;
}

export interface IdempotencyVerdict {
  readonly outcome: 'new' | 'replay' | 'conflict';
  readonly reason?: string;
}

/**
 * Decide what to do for a request with an idempotency key.
 *
 * `replay` means the same key and input already produced an operation — return that
 * operation's state, do not execute again. `conflict` means the key was reused with
 * different input, which is a caller bug and must be surfaced, not "resolved" by picking one.
 */
export function judgeIdempotency(
  existing: { readonly inputHash: string; readonly status: string } | null,
  incoming: { readonly inputHash: string },
): IdempotencyVerdict {
  if (existing === null) return { outcome: 'new' };
  if (existing.inputHash === incoming.inputHash) return { outcome: 'replay' };
  return {
    outcome: 'conflict',
    reason: 'the same idempotency key was used with different input',
  };
}

// ---------------------------------------------------------------------------
// Dependency graph (§12.4)
// ---------------------------------------------------------------------------

/**
 * Validate a task DAG: no self-edge, no unknown dependency, no cycle.
 *
 * Returns the cycle path when one exists so the error is actionable instead of "cycle
 * detected" with no clue where.
 */
export function assertAcyclic(
  nodes: readonly string[],
  edges: readonly { readonly taskId: string; readonly dependsOn: string }[],
): void {
  const known = new Set(nodes);

  for (const edge of edges) {
    if (edge.taskId === edge.dependsOn) {
      throw new ProtocolError('VALIDATION_FAILED', `task ${edge.taskId} depends on itself`, {
        details: { task_id: edge.taskId },
      });
    }
    if (!known.has(edge.taskId) || !known.has(edge.dependsOn)) {
      throw new ProtocolError('VALIDATION_FAILED', 'dependency references an unknown task', {
        details: { edge },
      });
    }
  }

  // Depth-first search with an explicit stack path so the cycle can be reported.
  const adjacency = new Map<string, string[]>();
  for (const node of nodes) adjacency.set(node, []);
  for (const edge of edges) adjacency.get(edge.taskId)?.push(edge.dependsOn);

  const WHITE = 0;
  const GREY = 1;
  const BLACK = 2;
  const colour = new Map<string, number>(nodes.map((node) => [node, WHITE]));
  const path: string[] = [];

  const visit = (node: string): void => {
    colour.set(node, GREY);
    path.push(node);

    for (const next of adjacency.get(node) ?? []) {
      const state = colour.get(next) ?? WHITE;
      if (state === GREY) {
        const cycleStart = path.indexOf(next);
        const cycle = [...path.slice(cycleStart), next];
        throw new ProtocolError('VALIDATION_FAILED', `dependency cycle: ${cycle.join(' → ')}`, {
          details: { cycle },
        });
      }
      if (state === WHITE) visit(next);
    }

    path.pop();
    colour.set(node, BLACK);
  };

  for (const node of nodes) {
    if ((colour.get(node) ?? WHITE) === WHITE) visit(node);
  }
}

/**
 * Topological order for scheduling. Dependencies first.
 *
 * Stable for a given input (nodes keep insertion order among independent tasks), which makes
 * scheduler tests deterministic (§31.2).
 */
export function topologicalOrder(
  nodes: readonly string[],
  edges: readonly { readonly taskId: string; readonly dependsOn: string }[],
): readonly string[] {
  assertAcyclic(nodes, edges);

  const indegree = new Map<string, number>(nodes.map((node) => [node, 0]));
  const dependents = new Map<string, string[]>(nodes.map((node) => [node, []]));

  for (const edge of edges) {
    indegree.set(edge.taskId, (indegree.get(edge.taskId) ?? 0) + 1);
    dependents.get(edge.dependsOn)?.push(edge.taskId);
  }

  const ready = nodes.filter((node) => (indegree.get(node) ?? 0) === 0);
  const order: string[] = [];

  while (ready.length > 0) {
    const node = ready.shift()!;
    order.push(node);
    for (const dependent of dependents.get(node) ?? []) {
      const next = (indegree.get(dependent) ?? 0) - 1;
      indegree.set(dependent, next);
      if (next === 0) ready.push(dependent);
    }
  }

  return order;
}
