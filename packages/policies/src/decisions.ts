/**
 * Policy decision audit (WH-SPEC-001 §37.7, §23.8).
 *
 * Every allow/deny is a fact worth keeping: "why was this allowed then" is only answerable if the
 * decision, the policy version and a *bounded* summary of the context were recorded at the time.
 *
 * Two constraints shape this module:
 *
 *  - **The record is not a copy of the request.** A summary is capped in depth, array length and
 *    string length, and any secret-shaped key is replaced with `[redacted]`. An audit table that
 *    stores the token it was auditing has made the problem worse.
 *  - **Writing a decision never changes the decision.** This is an append-only audit helper; the
 *    caller decides first, then records. A failed insert is an internal error, not a reason to
 *    allow the action.
 */

import { and, desc, eq } from 'drizzle-orm';

import { newId } from '@world-harness/protocol';
import { tables, type Db, type Tx } from '@world-harness/events';

export interface PolicyDecisionInput {
  readonly tenantId: string;
  readonly principalId: string;
  readonly action: string;
  readonly resourceType: string;
  readonly resourceId?: string | null;
  readonly contextSummary?: Record<string, unknown>;
  readonly policyVersion: number;
  readonly decision: 'allow' | 'deny';
  readonly reason: string;
  readonly traceId?: string | null;
  readonly durationMs?: number | null;
  readonly occurredAt?: string;
}

export interface PolicyDecisionView {
  readonly decision_id: string;
  readonly principal_id: string;
  readonly action: string;
  readonly resource_type: string;
  readonly resource_id: string | null;
  readonly context_summary: Record<string, unknown>;
  readonly policy_version: number;
  readonly decision: 'allow' | 'deny';
  readonly reason: string;
  readonly trace_id: string | null;
  readonly duration_ms: number | null;
  readonly occurred_at: string;
}

const SECRET_KEY = /secret|password|passwd|token|credential|api[_-]?key|authorization|cookie/i;
const MAX_DEPTH = 2;
const MAX_ARRAY = 10;
const MAX_STRING = 200;
const MAX_KEYS = 20;

/**
 * Reduce an arbitrary context to something safe to persist.
 *
 * The goal is "enough to explain the decision", not "everything the request contained". Anything
 * that looks like a credential is replaced even if its name is misleading, because a leaked value
 * cannot be un-leaked by a later fix.
 */
export function summarizeContext(
  value: unknown,
  depth = 0,
): Record<string, unknown> | unknown[] | string | number | boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    return value.length <= MAX_STRING ? value : `${value.slice(0, MAX_STRING)}…`;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    if (depth >= MAX_DEPTH) return `[${value.length} items]`;
    return value.slice(0, MAX_ARRAY).map((item) => summarizeContext(item, depth + 1));
  }
  if (typeof value === 'object') {
    if (depth >= MAX_DEPTH) return '[object]';
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, MAX_KEYS)) {
      output[key] = SECRET_KEY.test(key) ? '[redacted]' : summarizeContext(item, depth + 1);
    }
    return output;
  }
  return String(value).slice(0, MAX_STRING);
}

export async function recordPolicyDecision(
  tx: Tx,
  input: PolicyDecisionInput,
): Promise<PolicyDecisionView> {
  if (input.reason.trim().length === 0) {
    throw new Error('a policy decision must record a reason');
  }
  const occurredAt = new Date(input.occurredAt ?? Date.now());
  const id = newId(occurredAt.getTime());
  const summary = (summarizeContext(input.contextSummary ?? {}) ?? {}) as Record<string, unknown>;

  await tx.insert(tables.policyDecisions).values({
    id,
    tenantId: input.tenantId,
    principalId: input.principalId,
    action: input.action,
    resourceType: input.resourceType,
    resourceId: input.resourceId ?? null,
    context: summary,
    policyVersion: input.policyVersion,
    decision: input.decision,
    reason: input.reason,
    traceId: input.traceId ?? null,
    durationMs:
      input.durationMs === undefined || input.durationMs === null ? null : String(input.durationMs),
    occurredAt,
  });

  return {
    decision_id: id,
    principal_id: input.principalId,
    action: input.action,
    resource_type: input.resourceType,
    resource_id: input.resourceId ?? null,
    context_summary: summary,
    policy_version: input.policyVersion,
    decision: input.decision,
    reason: input.reason,
    trace_id: input.traceId ?? null,
    duration_ms: input.durationMs ?? null,
    occurred_at: occurredAt.toISOString(),
  };
}

export interface DecisionFilter {
  readonly action?: string;
  readonly decision?: 'allow' | 'deny';
  readonly principalId?: string;
  readonly limit?: number;
}

export async function listPolicyDecisions(
  db: Db,
  tenantId: string,
  filter: DecisionFilter = {},
): Promise<readonly PolicyDecisionView[]> {
  const conditions = [eq(tables.policyDecisions.tenantId, tenantId)];
  if (filter.action !== undefined) {
    conditions.push(eq(tables.policyDecisions.action, filter.action));
  }
  if (filter.decision !== undefined) {
    conditions.push(eq(tables.policyDecisions.decision, filter.decision));
  }
  if (filter.principalId !== undefined) {
    conditions.push(eq(tables.policyDecisions.principalId, filter.principalId));
  }

  const rows = await db
    .select()
    .from(tables.policyDecisions)
    .where(and(...conditions))
    .orderBy(desc(tables.policyDecisions.occurredAt))
    .limit(Math.min(filter.limit ?? 100, 500));

  return rows.map((row) => ({
    decision_id: row.id,
    principal_id: row.principalId,
    action: row.action,
    resource_type: row.resourceType,
    resource_id: row.resourceId,
    context_summary: row.context as Record<string, unknown>,
    policy_version: row.policyVersion,
    decision: row.decision as 'allow' | 'deny',
    reason: row.reason,
    trace_id: row.traceId,
    duration_ms: row.durationMs === null ? null : Number(row.durationMs),
    occurred_at: row.occurredAt.toISOString(),
  }));
}
