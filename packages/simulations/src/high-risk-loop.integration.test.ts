/**
 * High-risk action loop tests (§35.9 gate).
 *
 * The gate is a list of negative properties as much as a happy path, so each test pins one:
 *
 *  - the material never appears in the database, the events, or the receipt;
 *  - changing a parameter after approval invalidates it (nothing is charged);
 *  - an approval is consumable exactly once;
 *  - an expired approval cannot be used;
 *  - a timeout becomes `result_unknown`, and reconciliation settles it without re-charging;
 *  - a restart cannot be aimed at anything but a simulation;
 *  - the verifier cannot be the executor.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { Pool } from 'pg';

import { newId } from '@world-harness/protocol';
import { cleanTenant, createDb, tables, type Db } from '@world-harness/events';
import { decideApproval, proposalHashFor } from '@world-harness/policies';
import { InMemorySecretProvider, createSecret, grantsForTask } from '@world-harness/vault';

import { SimulatedPaymentProvider } from './simulated-payment.js';
import { SimulatedServiceRestartProvider } from './simulated-restart.js';
import {
  executeHighRiskAction,
  prepareHighRiskAction,
  reconcileHighRiskAction,
  type LoopDeps,
} from './high-risk-loop.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

const PAYMENT_TOKEN = ['sim', 'payment', 'token', '0123456789abcdef'].join('-');
const RESTART_TOKEN = ['sim', 'restart', 'token', '0123456789abcdef'].join('-');

describe.skipIf(!hasTestDatabase)('high-risk loop (§35.9)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;
  let clock: number;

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
    clock = Date.now();
  });

  interface Harness {
    readonly deps: LoopDeps;
    readonly taskId: string;
    readonly attemptId: string;
    readonly paymentSecretId: string;
    readonly restartSecretId: string;
    readonly payment: SimulatedPaymentProvider;
  }

  async function harness(): Promise<Harness> {
    const taskId = newId();
    const attemptId = newId();
    await db.insert(tables.tasks).values({
      id: taskId,
      tenantId,
      title: 'recharge the phone',
      goal: 'recharge 50 CNY',
      createdBy: 'user-1',
      spec: {},
      status: 'awaiting_approval',
    });

    // The attempt is the row that later reports the result; a task without one cannot be executed.
    await db.insert(tables.taskAttempts).values({
      id: attemptId,
      tenantId,
      taskId,
      attemptNo: 1,
      status: 'running',
      startedAt: new Date(clock),
    });

    const secretProvider = new InMemorySecretProvider();
    const paymentSecret = await db.transaction(async (tx) =>
      createSecret(
        tx,
        { provider: secretProvider },
        {
          tenantId,
          name: 'payment-token',
          material: PAYMENT_TOKEN,
          actorId: 'user-1',
          nowMs: clock,
        },
      ),
    );
    const restartSecret = await db.transaction(async (tx) =>
      createSecret(
        tx,
        { provider: secretProvider },
        {
          tenantId,
          name: 'node-credential',
          material: RESTART_TOKEN,
          actorId: 'user-1',
          nowMs: clock,
        },
      ),
    );

    const payment = new SimulatedPaymentProvider(PAYMENT_TOKEN);
    const restart = new SimulatedServiceRestartProvider(RESTART_TOKEN);

    return {
      deps: { db, payment, restart, nowMs: () => clock, secretProvider },
      taskId,
      attemptId,
      paymentSecretId: paymentSecret.secret_id,
      restartSecretId: restartSecret.secret_id,
      payment,
    };
  }

  const paymentParameters = {
    amount_minor: 5000,
    currency: 'CNY',
    target: '138****0000',
  };
  const paymentPreview = { phone_masked: '138****0000', amount: 50, currency: 'CNY' };

  async function prepare(
    h: Harness,
    overrides: { parameters?: Record<string, unknown>; preview?: Record<string, unknown> } = {},
  ) {
    return prepareHighRiskAction(h.deps, {
      tenantId,
      taskId: h.taskId,
      attemptId: h.attemptId,
      capability: 'payment.recharge.execute.v1',
      targetService: 'sim.payment',
      preview: overrides.preview ?? paymentPreview,
      parameters: overrides.parameters ?? paymentParameters,
      requestedBy: 'agent-1',
    });
  }

  async function approve(approvalId: string, proposed?: { parameters?: Record<string, unknown> }) {
    const hash = proposalHashFor({
      capability: 'payment.recharge.execute.v1',
      preview: paymentPreview,
      parameters: proposed?.parameters ?? paymentParameters,
    });
    await db.transaction(async (tx) =>
      decideApproval(tx, {
        tenantId,
        approvalId,
        decision: 'approve',
        decidedBy: 'user-1',
        proposalHash: hash,
        nowMs: clock,
      }),
    );
  }

  it('runs prepare → approve → execute → verify and records no material anywhere', async () => {
    const h = await harness();
    const prepared = await prepare(h);
    await approve(prepared.approvalId);

    const result = await executeHighRiskAction(h.deps, {
      tenantId,
      approvalId: prepared.approvalId,
      capability: 'payment.recharge.execute.v1',
      parameters: paymentParameters,
      secretId: h.paymentSecretId,
      executedBy: 'system:executor',
      verifiedBy: 'system:verifier',
    });

    expect(result.status).toBe('succeeded');
    if (result.status !== 'succeeded') return;

    expect(result.receipt.simulated).toBe(true);
    expect(result.receipt.provider).toBe('sim.payment');
    expect(result.verification.conclusion).toBe('passed');
    expect(result.verification.highestGrade).toBe('E4');
    expect(h.payment.chargeCount()).toBe(1);

    const [task] = await db.select().from(tables.tasks).where(eq(tables.tasks.id, h.taskId));
    expect(task?.status).toBe('succeeded');
    expect(task?.finishedAt).not.toBeNull();

    // The attempt reports the result too: a succeeded task with a forever-running attempt is a
    // contradiction the timeline would show.
    const [attempt] = await db
      .select()
      .from(tables.taskAttempts)
      .where(eq(tables.taskAttempts.id, h.attemptId));
    expect(attempt?.status).toBe('succeeded');
    expect(attempt?.finishedAt).not.toBeNull();

    const grants = await grantsForTask(db, tenantId, h.taskId);
    expect(grants).toHaveLength(1);
    expect(grants[0]!.used_count).toBe(1);
    expect(grants[0]!.max_uses).toBe(1);

    const [approval] = await db
      .select()
      .from(tables.approvals)
      .where(eq(tables.approvals.id, prepared.approvalId));
    expect(approval?.status).toBe('consumed');
    expect(approval?.consumedAt).not.toBeNull();

    // The whole point of the vault: the material is in none of the stored data.
    const events = await db
      .select()
      .from(tables.events)
      .where(eq(tables.events.tenantId, tenantId));
    expect(events.length).toBeGreaterThan(0);
    expect(JSON.stringify(events.map((row) => row.data))).not.toContain(PAYMENT_TOKEN);
    const secrets = await db.select().from(tables.secretsMetadata);
    expect(JSON.stringify(secrets)).not.toContain(PAYMENT_TOKEN);
    expect(JSON.stringify(result)).not.toContain(PAYMENT_TOKEN);
  });

  it('refuses to execute when a parameter changed after approval', async () => {
    const h = await harness();
    const prepared = await prepare(h);
    await approve(prepared.approvalId);

    const result = await executeHighRiskAction(h.deps, {
      tenantId,
      approvalId: prepared.approvalId,
      capability: 'payment.recharge.execute.v1',
      parameters: { ...paymentParameters, amount_minor: 999_99 },
      secretId: h.paymentSecretId,
      executedBy: 'system:executor',
      verifiedBy: 'system:verifier',
    });

    expect(result).toMatchObject({ status: 'refused', reason: 'approval_changed' });
    expect(h.payment.chargeCount()).toBe(0);

    const [task] = await db.select().from(tables.tasks).where(eq(tables.tasks.id, h.taskId));
    expect(task?.status).toBe('awaiting_approval');
    const grants = await grantsForTask(db, tenantId, h.taskId);
    expect(grants).toHaveLength(0);
  });

  it('consumes an approval exactly once', async () => {
    const h = await harness();
    const prepared = await prepare(h);
    await approve(prepared.approvalId);

    const first = await executeHighRiskAction(h.deps, {
      tenantId,
      approvalId: prepared.approvalId,
      capability: 'payment.recharge.execute.v1',
      parameters: paymentParameters,
      secretId: h.paymentSecretId,
      executedBy: 'system:executor',
      verifiedBy: 'system:verifier',
    });
    expect(first.status).toBe('succeeded');

    const second = await executeHighRiskAction(h.deps, {
      tenantId,
      approvalId: prepared.approvalId,
      capability: 'payment.recharge.execute.v1',
      parameters: paymentParameters,
      secretId: h.paymentSecretId,
      executedBy: 'system:executor',
      verifiedBy: 'system:verifier',
    });
    expect(second).toMatchObject({ status: 'refused', reason: 'approval_already_consumed' });
    expect(h.payment.chargeCount()).toBe(1);
  });

  it('refuses an expired approval', async () => {
    const h = await harness();
    const prepared = await prepareHighRiskAction(h.deps, {
      tenantId,
      taskId: h.taskId,
      attemptId: h.attemptId,
      capability: 'payment.recharge.execute.v1',
      targetService: 'sim.payment',
      preview: paymentPreview,
      parameters: paymentParameters,
      requestedBy: 'agent-1',
      ttlMs: 1000,
    });
    await approve(prepared.approvalId);
    clock += 2000;

    const result = await executeHighRiskAction(h.deps, {
      tenantId,
      approvalId: prepared.approvalId,
      capability: 'payment.recharge.execute.v1',
      parameters: paymentParameters,
      secretId: h.paymentSecretId,
      executedBy: 'system:executor',
      verifiedBy: 'system:verifier',
    });

    expect(result).toMatchObject({ status: 'refused', reason: 'approval_expired' });
    expect(h.payment.chargeCount()).toBe(0);
  });

  it('turns a provider timeout into result_unknown and reconciles it', async () => {
    const h = await harness();
    h.payment.setScript('timeout');
    const prepared = await prepare(h);
    await approve(prepared.approvalId);

    const result = await executeHighRiskAction(h.deps, {
      tenantId,
      approvalId: prepared.approvalId,
      capability: 'payment.recharge.execute.v1',
      parameters: paymentParameters,
      secretId: h.paymentSecretId,
      executedBy: 'system:executor',
      verifiedBy: 'system:verifier',
    });

    expect(result.status).toBe('result_unknown');
    if (result.status !== 'result_unknown') return;
    expect(result.externalId).not.toBeNull();

    const [unknownTask] = await db.select().from(tables.tasks).where(eq(tables.tasks.id, h.taskId));
    expect(unknownTask?.status).toBe('result_unknown');

    // Reconciliation asks the provider; it does not charge again.
    const reconciled = await reconcileHighRiskAction(h.deps, {
      tenantId,
      taskId: h.taskId,
      attemptId: h.attemptId,
      externalId: result.externalId!,
    });
    expect(reconciled.status).toBe('settled');
    expect(h.payment.chargeCount()).toBe(1);

    const [settledTask] = await db.select().from(tables.tasks).where(eq(tables.tasks.id, h.taskId));
    expect(settledTask?.status).toBe('succeeded');
  });

  it('a declined payment fails the task and its verification', async () => {
    const h = await harness();
    h.payment.setScript('fail');
    const prepared = await prepare(h);
    await approve(prepared.approvalId);

    const result = await executeHighRiskAction(h.deps, {
      tenantId,
      approvalId: prepared.approvalId,
      capability: 'payment.recharge.execute.v1',
      parameters: paymentParameters,
      secretId: h.paymentSecretId,
      executedBy: 'system:executor',
      verifiedBy: 'system:verifier',
    });

    expect(result.status).toBe('failed');
    if (result.status !== 'failed') return;
    expect(result.code).toBe('DECLINED_SIM');
    expect(result.verification.conclusion).toBe('failed');

    const [task] = await db.select().from(tables.tasks).where(eq(tables.tasks.id, h.taskId));
    expect(task?.status).toBe('failed');
  });

  it('restarts a simulated service, and refuses anything that is not a simulation', async () => {
    const h = await harness();
    const parameters = { unit: 'nginx', environment: 'simulation' };

    const prepared = await prepareHighRiskAction(h.deps, {
      tenantId,
      taskId: h.taskId,
      attemptId: h.attemptId,
      capability: 'server.service.restart.v1',
      targetService: 'sim.server',
      preview: { unit: 'nginx', environment: 'simulation' },
      parameters,
      requestedBy: 'agent-1',
    });
    await db.transaction(async (tx) =>
      decideApproval(tx, {
        tenantId,
        approvalId: prepared.approvalId,
        decision: 'approve',
        decidedBy: 'user-1',
        proposalHash: prepared.proposalHash,
        nowMs: clock,
      }),
    );

    const result = await executeHighRiskAction(h.deps, {
      tenantId,
      approvalId: prepared.approvalId,
      capability: 'server.service.restart.v1',
      parameters,
      secretId: h.restartSecretId,
      executedBy: 'system:executor',
      verifiedBy: 'system:verifier',
    });

    expect(result.status).toBe('succeeded');
    if (result.status !== 'succeeded') return;
    expect(result.verification.highestGrade).toBe('E3');

    // The simulation provider refuses a production environment outright.
    const direct = await h.deps.restart.restart({
      idempotencyKey: newId(),
      unit: 'nginx',
      environment: 'production',
      token: RESTART_TOKEN,
    });
    expect(direct).toMatchObject({ kind: 'failed', code: 'NOT_SIMULATION' });
  });

  it('refuses a verifier that is the executor', async () => {
    const h = await harness();
    const prepared = await prepare(h);
    await approve(prepared.approvalId);

    await expect(
      executeHighRiskAction(h.deps, {
        tenantId,
        approvalId: prepared.approvalId,
        capability: 'payment.recharge.execute.v1',
        parameters: paymentParameters,
        secretId: h.paymentSecretId,
        executedBy: 'same-principal',
        verifiedBy: 'same-principal',
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(h.payment.chargeCount()).toBe(0);
  });
});
