/**
 * Review & optimisation tests (§13.4, §49.18).
 *
 * The gates: a machine cannot file feedback on itself; metrics come from facts and count unknown
 * outcomes against the system; a proposal needs a failing sample, a regression test and a verified
 * rollback; it cannot approve itself; the canary only moves forward and nothing is "applied"
 * without reaching 100%; rollback works even after it was applied.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { Pool } from 'pg';

import { newId } from '@world-harness/protocol';
import { cleanTenant, createDb, tables, type Db } from '@world-harness/events';

import { claimFeedback, listFeedback, recordFeedback } from './feedback.js';
import { collectMetrics } from './metrics.js';
import {
  applyOptimization,
  approveOptimization,
  listProposals,
  proposeOptimization,
  rollbackOptimization,
  setCanary,
} from './proposal.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

describe.skipIf(!hasTestDatabase)('review & optimisation (§49.18)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_URL, max: 4 });
    db = createDb(pool);
    tenantId = `t-${newId()}`;
  });

  afterAll(async () => {
    await cleanTenant(db, tenantId);
    await pool.end();
  });

  beforeEach(async () => {
    await cleanTenant(db, tenantId);
  });

  async function task(status: string, spent = 0): Promise<string> {
    const id = newId();
    await db.insert(tables.tasks).values({
      id,
      tenantId,
      title: 'task',
      goal: 'goal',
      createdBy: 'user-1',
      spec: {},
      status,
      spentModelMinor: spent,
    });
    return id;
  }

  it('refuses feedback filed by an agent principal', async () => {
    const taskId = await task('succeeded');
    await expect(
      db.transaction(async (tx) =>
        recordFeedback(tx, {
          tenantId,
          taskId,
          kind: 'incorrect',
          note: 'the agent says it failed',
          createdBy: 'agent:optimiser',
        }),
      ),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it('records user feedback and links it to a proposal without altering it', async () => {
    const taskId = await task('succeeded');
    const feedback = await db.transaction(async (tx) =>
      recordFeedback(tx, {
        tenantId,
        taskId,
        kind: 'incorrect',
        note: 'the report cites a figure that is not in the source',
        createdBy: 'user:1',
      }),
    );

    const proposal = await db.transaction(async (tx) =>
      proposeOptimization(tx, {
        tenantId,
        area: 'verifier',
        title: 'reject unsourced figures',
        rootCause: 'verification_missing',
        summary: 'The verifier accepted a report whose numbers were not traceable to a source.',
        evidence: { metrics: {}, sample_task_ids: [taskId], feedback_ids: [feedback.feedback_id] },
        proposedChange: { verifier: 'require source citation for numeric claims' },
        regressionTest: {
          name: 'verifier/unsourced-figure',
          description: 'the sample must fail verification before the change',
          sample_task_ids: [taskId],
        },
        rollback: { steps: ['restore previous verifier'], verified_by: 'user:1' },
        raisedBy: 'agent:optimiser',
      }),
    );

    const claimed = await db.transaction(async (tx) =>
      claimFeedback(tx, {
        tenantId,
        proposalId: proposal.proposal_id,
        feedbackIds: [feedback.feedback_id],
      }),
    );
    expect(claimed).toBe(1);

    const [row] = await db
      .select()
      .from(tables.feedback)
      .where(eq(tables.feedback.id, feedback.feedback_id));
    expect(row?.note).toBe('the report cites a figure that is not in the source');
    expect(row?.proposalId).toBe(proposal.proposal_id);

    const open = await listFeedback(db, tenantId, { openOnly: true });
    expect(open).toHaveLength(0);
  });

  it('computes metrics from facts and counts unknown outcomes as not successful', async () => {
    await task('succeeded', 10);
    await task('succeeded', 5);
    await task('failed', 3);
    await task('result_unknown', 2);
    await task('cancelled', 0);

    const taskId = await task('succeeded');
    await db.insert(tables.taskAttempts).values({
      id: newId(),
      tenantId,
      taskId,
      attemptNo: 2,
      status: 'running',
    });

    const metrics = await collectMetrics(db, {
      tenantId,
      sinceMs: Date.now() - 60 * 60_000,
      nowMs: Date.now(),
    });

    expect(metrics.tasks.total).toBe(6);
    expect(metrics.tasks.succeeded).toBe(3);
    expect(metrics.tasks.failed).toBe(1);
    expect(metrics.tasks.result_unknown).toBe(1);
    expect(metrics.retries).toBe(1);
    expect(metrics.spent_model_minor).toBe(20);
    // (failed + result_unknown) / finished = 2/6 ≈ 33.3%
    expect(metrics.failure_rate).toBe(33.3);
  });

  it('refuses a proposal without samples, regression test or rollback', async () => {
    const base = {
      tenantId,
      area: 'prompt' as const,
      title: 't',
      rootCause: 'prompt' as const,
      summary: 's',
      evidence: { metrics: {}, sample_task_ids: ['task-1'] },
      proposedChange: { prompt: 'x' },
      regressionTest: { name: 'r', description: 'd', sample_task_ids: ['task-1'] },
      rollback: { steps: ['undo'], verified_by: 'user:1' },
      raisedBy: 'agent:a',
    };

    await expect(
      db.transaction(async (tx) =>
        proposeOptimization(tx, { ...base, evidence: { metrics: {}, sample_task_ids: [] } }),
      ),
    ).rejects.toThrow(/at least one failing sample/);

    await expect(
      db.transaction(async (tx) =>
        proposeOptimization(tx, {
          ...base,
          regressionTest: { name: '', description: 'd', sample_task_ids: ['t'] },
        }),
      ),
    ).rejects.toThrow(/regression test name/);

    await expect(
      db.transaction(async (tx) =>
        proposeOptimization(tx, { ...base, rollback: { steps: [], verified_by: 'user:1' } }),
      ),
    ).rejects.toThrow(/rollback plan is required/);

    await expect(
      db.transaction(async (tx) =>
        proposeOptimization(tx, { ...base, rollback: { steps: ['undo'], verified_by: ' ' } }),
      ),
    ).rejects.toThrow(/verified the rollback/);
  });

  it('refuses self-approval, and only applies after 100% canary', async () => {
    const taskId = await task('failed');
    const proposal = await db.transaction(async (tx) =>
      proposeOptimization(tx, {
        tenantId,
        area: 'routing',
        title: 'route coding tasks to the cheaper model',
        rootCause: 'model_routing',
        summary: 'Two failures came from a model that could not follow the tool schema.',
        evidence: { metrics: { failure_rate: 33.3 }, sample_task_ids: [taskId] },
        proposedChange: { routing: 'coding → model-b' },
        regressionTest: {
          name: 'routing/tool-schema',
          description: 'replaying the sample with model-b must pass',
          sample_task_ids: [taskId],
        },
        rollback: { steps: ['restore model-a routing'], verified_by: 'user:1' },
        raisedBy: 'agent:optimiser',
      }),
    );

    await expect(
      db.transaction(async (tx) =>
        approveOptimization(tx, {
          tenantId,
          proposalId: proposal.proposal_id,
          approvedBy: 'agent:optimiser',
          nowMs: Date.now(),
        }),
      ),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    await db.transaction(async (tx) =>
      approveOptimization(tx, {
        tenantId,
        proposalId: proposal.proposal_id,
        approvedBy: 'user:1',
        nowMs: Date.now(),
      }),
    );

    // Applying before any canary is refused.
    await expect(
      db.transaction(async (tx) =>
        applyOptimization(tx, { tenantId, proposalId: proposal.proposal_id, nowMs: Date.now() }),
      ),
    ).rejects.toThrow(/100% canary/);

    await db.transaction(async (tx) =>
      setCanary(tx, { tenantId, proposalId: proposal.proposal_id, percent: 5, nowMs: Date.now() }),
    );
    await expect(
      db.transaction(async (tx) =>
        setCanary(tx, {
          tenantId,
          proposalId: proposal.proposal_id,
          percent: 3,
          nowMs: Date.now(),
        }),
      ),
    ).rejects.toThrow(/only moves forward/);

    await db.transaction(async (tx) =>
      setCanary(tx, {
        tenantId,
        proposalId: proposal.proposal_id,
        percent: 100,
        nowMs: Date.now(),
      }),
    );
    const applied = await db.transaction(async (tx) =>
      applyOptimization(tx, { tenantId, proposalId: proposal.proposal_id, nowMs: Date.now() }),
    );
    expect(applied.status).toBe('applied');

    const rolled = await db.transaction(async (tx) =>
      rollbackOptimization(tx, {
        tenantId,
        proposalId: proposal.proposal_id,
        reason: 'failure rate rose in the canary',
        nowMs: Date.now(),
      }),
    );
    expect(rolled.status).toBe('rolled_back');
    expect(rolled.canary_percent).toBe(0);
    expect(rolled.proposed_change['rollback_reason']).toBe('failure rate rose in the canary');
  });

  it('lists proposals newest first with their evidence intact', async () => {
    const taskId = await task('failed');
    await db.transaction(async (tx) =>
      proposeOptimization(tx, {
        tenantId,
        area: 'capacity',
        title: 'raise the worker limit',
        rootCause: 'capacity',
        summary: 'Tasks queued behind one worker.',
        evidence: { metrics: { lease_conflicts: 4 }, sample_task_ids: [taskId] },
        proposedChange: { maxWorkers: 3 },
        regressionTest: {
          name: 'capacity/queue',
          description: 'queue drains',
          sample_task_ids: [taskId],
        },
        rollback: { steps: ['restore maxWorkers=2'], verified_by: 'user:1' },
        raisedBy: 'agent:optimiser',
      }),
    );

    const listed = await listProposals(db, tenantId);
    expect(listed).toHaveLength(1);
    expect((listed[0]!.evidence['sample_task_ids'] as string[])[0]).toBe(taskId);
  });
});
