/**
 * Feedback (§13.4, §49.18).
 *
 * A user saying "this result is wrong" is the highest-value signal the system gets, so it is
 * recorded against everything needed to reproduce the problem: task, attempt, agent, region, and
 * the note in the user's own words.
 *
 * Two rules:
 *  - feedback is a *user* action; an agent principal cannot file it for itself, and cannot claim
 *    it on an optimisation proposal without a user having written it;
 *  - feedback is never deleted by the optimisation region — a proposal links to samples, and
 *    deleting an inconvenient sample is how a quality process turns into theatre (§49.18 禁止删除
 *    负面证据).
 */

import { and, desc, eq, isNull } from 'drizzle-orm';

import { FEEDBACK_EVENTS, ProtocolError, newId } from '@world-harness/protocol';
import { EventStore, tables, type Db, type Tx } from '@world-harness/events';

export const FEEDBACK_KINDS = [
  'incorrect',
  'slow',
  'too_expensive',
  'unsafe',
  'missing_evidence',
  'other',
] as const;

export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];

export interface FeedbackInput {
  readonly tenantId: string;
  readonly taskId: string;
  readonly attemptId?: string;
  readonly agentInstanceId?: string;
  readonly regionId?: string;
  readonly kind: FeedbackKind;
  readonly note: string;
  readonly createdBy: string;
}

/**
 * Parse a principal id into its kind.
 *
 * Principals are `user:<id>`, `agent:<id>` or `system:<id>` elsewhere in the system; the prefix is
 * the cheap, unambiguous way to refuse machine-filed feedback.
 */
export function principalKind(principalId: string): 'user' | 'agent' | 'system' | 'unknown' {
  if (principalId.startsWith('user:')) return 'user';
  if (principalId.startsWith('agent:')) return 'agent';
  if (principalId.startsWith('system:')) return 'system';
  return 'unknown';
}

export interface FeedbackView {
  readonly feedback_id: string;
  readonly task_id: string;
  readonly attempt_id: string | null;
  readonly agent_instance_id: string | null;
  readonly region_id: string | null;
  readonly kind: string;
  readonly note: string;
  readonly created_by: string;
  readonly proposal_id: string | null;
  readonly created_at: string;
}

export async function recordFeedback(tx: Tx, input: FeedbackInput): Promise<FeedbackView> {
  const kind = principalKind(input.createdBy);
  if (kind === 'agent') {
    throw new ProtocolError('PERMISSION_DENIED', 'an agent cannot file feedback on itself', {
      details: { created_by: input.createdBy },
    });
  }
  if (input.note.trim().length < 3) {
    throw new ProtocolError('VALIDATION_FAILED', 'feedback needs a note');
  }

  const [row] = await tx
    .insert(tables.feedback)
    .values({
      id: newId(),
      tenantId: input.tenantId,
      taskId: input.taskId,
      attemptId: input.attemptId ?? null,
      agentInstanceId: input.agentInstanceId ?? null,
      regionId: input.regionId ?? null,
      kind: input.kind,
      note: input.note.trim(),
      createdBy: input.createdBy,
    })
    .returning();

  if (row === undefined) throw new Error('feedback insert returned no row');

  const store = new EventStore(tx);
  await store.append(
    {
      tenant_id: input.tenantId,
      occurred_at: row.createdAt.toISOString(),
      received_at: new Date().toISOString(),
      source: { kind: 'user', id: input.createdBy },
      subject: { kind: 'feedback', id: row.id },
      task_id: input.taskId,
      sensitivity: 'private',
      event_type: FEEDBACK_EVENTS.recorded,
      data: {
        feedback_id: row.id,
        task_id: input.taskId,
        attempt_id: input.attemptId ?? null,
        kind: input.kind,
        // The note itself is user-authored and stays in the row behind its own permission.
        note_length: input.note.trim().length,
      },
    },
    newId(),
  );

  return toView(row);
}

export async function listFeedback(
  db: Db,
  tenantId: string,
  options: { readonly openOnly?: boolean } = {},
): Promise<readonly FeedbackView[]> {
  const where =
    options.openOnly === true
      ? and(eq(tables.feedback.tenantId, tenantId), isNull(tables.feedback.proposalId))
      : eq(tables.feedback.tenantId, tenantId);

  const rows = await db
    .select()
    .from(tables.feedback)
    .where(where)
    .orderBy(desc(tables.feedback.createdAt));
  return rows.map(toView);
}

/** Claim samples for a proposal. Claiming links; it never edits or removes the feedback. */
export async function claimFeedback(
  tx: Tx,
  input: { tenantId: string; proposalId: string; feedbackIds: readonly string[] },
): Promise<number> {
  if (input.feedbackIds.length === 0) return 0;
  let claimed = 0;
  for (const feedbackId of input.feedbackIds) {
    const rows = await tx
      .update(tables.feedback)
      .set({ proposalId: input.proposalId })
      .where(
        and(
          eq(tables.feedback.id, feedbackId),
          eq(tables.feedback.tenantId, input.tenantId),
          isNull(tables.feedback.proposalId),
        ),
      )
      .returning({ id: tables.feedback.id });
    claimed += rows.length;
  }
  return claimed;
}

function toView(row: typeof tables.feedback.$inferSelect): FeedbackView {
  return {
    feedback_id: row.id,
    task_id: row.taskId,
    attempt_id: row.attemptId,
    agent_instance_id: row.agentInstanceId,
    region_id: row.regionId,
    kind: row.kind,
    note: row.note,
    created_by: row.createdBy,
    proposal_id: row.proposalId,
    created_at: row.createdAt.toISOString(),
  };
}
