/**
 * Agent instance + usage ledger integration tests against real PostgreSQL (§31.3).
 *
 * Covers the stage-2 gate (§35.3):
 *  - a definition version must exist before an instance can pin it;
 *  - transitions go through the state machine;
 *  - sleeping is refused while a tool call is in flight (no orphaned lease);
 *  - heartbeat and progress are tracked separately so "stalled" is detectable;
 *  - the usage ledger records actual cost and keeps the task's spent counter in step.
 *
 * Isolation: this file owns one tenant id and cleans only its own rows, so it can run in
 * parallel with the other integration suites without either destroying the other's fixtures.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { Pool } from 'pg';

import { newId } from '@world-harness/protocol';
import {
  cleanTenant,
  createDb,
  createTx,
  tables,
  withTransaction,
  type Db,
} from '@world-harness/events';
import { recordUsage, readBudget, assertBudget } from '@world-harness/models';

import {
  activateInstance,
  createInstance,
  findStalledAgents,
  pauseInstance,
  recordHeartbeat,
  recordProgress,
  resumeInstance,
  sleepInstance,
  terminateInstance,
} from './instance.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

interface Fixture {
  db: Db;
  tenantId: string;
  definitionId: string;
}

/**
 * Insert a definition and its published version with the typed builder.
 *
 * Typed inserts rather than a SQL string: a renamed column then fails at compile time
 * instead of at 3am in a test run.
 */
async function seedAgentFixture(db: Db, tenantId: string): Promise<Fixture> {
  const definitionId = newId();
  await db.insert(tables.agentDefinitions).values({
    id: definitionId,
    tenantId,
    slug: `agent-${definitionId.slice(0, 8)}`,
    displayName: 'Worker',
    role: 'worker',
    status: 'active',
    currentVersion: 1,
  });
  await db.insert(tables.agentDefinitionVersions).values({
    agentDefinitionId: definitionId,
    versionNo: 1,
    tenantId,
    role: 'worker',
    definition: { display_name: 'Worker' },
    publishedAt: new Date(),
    publishedBy: 'test',
  });
  return { db, tenantId, definitionId };
}

/**
 * A recording event appender.
 *
 * The event store itself is covered by `packages/events`; these tests assert the runtime's
 * behaviour, so the appender records the type and payload it was handed.
 */
function recordingAppender(): {
  append: (eventType: string, data: Record<string, unknown>) => Promise<unknown>;
  calls: { eventType: string; data: Record<string, unknown> }[];
} {
  const calls: { eventType: string; data: Record<string, unknown> }[] = [];
  return {
    calls,
    append: async (eventType, data) => {
      calls.push({ eventType, data });
      return undefined;
    },
  };
}

describe.skipIf(!hasTestDatabase)('agent instance lifecycle (§8.3, §8.4)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;
  let fixture: Fixture;

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_URL, max: 4 });
    const check = await pool.query<{ n: number }>(
      "select count(*)::int as n from information_schema.tables where table_schema='public'",
    );
    if ((check.rows[0]?.n ?? 0) === 0) {
      throw new Error('test database has no tables — run the migration first');
    }
    db = createDb(pool);
    tenantId = `t-${newId()}`;
  });

  afterAll(async () => {
    await cleanTenant(db, tenantId);
    await pool.end();
  });

  beforeEach(async () => {
    await cleanTenant(db, tenantId);
    fixture = await seedAgentFixture(db, tenantId);
  });

  async function createInstanceFor(): Promise<string> {
    const { append } = recordingAppender();
    const instance = await withTransaction(pool, async (_tx, client) =>
      createInstance(createTx(client), append, {
        tenantId: fixture.tenantId,
        agentDefinitionId: fixture.definitionId,
        definitionVersion: 1,
      }),
    );
    return instance.id;
  }

  async function statusOf(id: string): Promise<string> {
    const rows = await db
      .select({ status: tables.agentInstances.status })
      .from(tables.agentInstances)
      .where(eq(tables.agentInstances.id, id));
    return rows[0]!.status;
  }

  it('creates an instance pinned to an existing definition version', async () => {
    const id = await createInstanceFor();
    const rows = await db
      .select()
      .from(tables.agentInstances)
      .where(eq(tables.agentInstances.id, id));

    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe('idle');
    expect(rows[0]!.definitionVersion).toBe(1);
  });

  it('refuses to pin a definition version that does not exist', async () => {
    const { append } = recordingAppender();
    await expect(
      withTransaction(pool, async (_tx, client) =>
        createInstance(createTx(client), append, {
          tenantId: fixture.tenantId,
          agentDefinitionId: fixture.definitionId,
          definitionVersion: 99,
        }),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('sleeps an idle agent and wakes it back to idle (§8.4)', async () => {
    const id = await createInstanceFor();
    const { append } = recordingAppender();

    await withTransaction(pool, async (_tx, client) =>
      sleepInstance(createTx(client), append, fixture.tenantId, id, 'no work'),
    );
    expect(await statusOf(id)).toBe('sleeping');

    await withTransaction(pool, async (_tx, client) =>
      activateInstance(createTx(client), append, fixture.tenantId, id, 'user opened chat'),
    );
    expect(await statusOf(id)).toBe('idle');
  });

  it('records an event for every transition', async () => {
    const id = await createInstanceFor();
    const appender = recordingAppender();

    await withTransaction(pool, async (_tx, client) =>
      sleepInstance(createTx(client), appender.append, fixture.tenantId, id, 'no work'),
    );

    expect(appender.calls).toHaveLength(1);
    expect(appender.calls[0]!.eventType).toBe('agent.sleeping');
    expect(appender.calls[0]!.data).toMatchObject({ from_status: 'idle', to_status: 'sleeping' });
  });

  it('refuses to sleep while a tool call is in flight (§10.5)', async () => {
    const id = await createInstanceFor();
    const { append } = recordingAppender();

    // Force into waiting_tool; the transition table itself is unit-tested.
    await db
      .update(tables.agentInstances)
      .set({ status: 'waiting_tool' })
      .where(eq(tables.agentInstances.id, id));

    await expect(
      withTransaction(pool, async (_tx, client) =>
        sleepInstance(createTx(client), append, fixture.tenantId, id, 'no work'),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('pause keeps state and resume returns to idle, not the interrupted step', async () => {
    const id = await createInstanceFor();
    const { append } = recordingAppender();

    await withTransaction(pool, async (_tx, client) =>
      pauseInstance(createTx(client), append, fixture.tenantId, id, 'user-1', 'stop'),
    );
    await withTransaction(pool, async (_tx, client) =>
      resumeInstance(createTx(client), append, fixture.tenantId, id, 'user-1'),
    );

    const row = (
      await db.select().from(tables.agentInstances).where(eq(tables.agentInstances.id, id))
    )[0]!;
    expect(row.status).toBe('idle');
    expect(row.currentStep).toBeNull();
  });

  it('terminates and refuses further transitions', async () => {
    const id = await createInstanceFor();
    const { append } = recordingAppender();

    await withTransaction(pool, async (_tx, client) =>
      terminateInstance(createTx(client), append, fixture.tenantId, id, 'terminated', {
        reason: 'done',
      }),
    );

    await expect(
      withTransaction(pool, async (_tx, client) =>
        sleepInstance(createTx(client), append, fixture.tenantId, id, 'x'),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('separates heartbeat from progress so a stalled agent is detectable (§8.3)', async () => {
    const id = await createInstanceFor();
    const { append } = recordingAppender();

    await db
      .update(tables.agentInstances)
      .set({
        status: 'reasoning',
        lastProgressAt: new Date(Date.now() - 10 * 60 * 1000),
        lastHeartbeatAt: new Date(),
      })
      .where(eq(tables.agentInstances.id, id));

    await withTransaction(pool, async (_tx, client) =>
      recordHeartbeat(createTx(client), fixture.tenantId, id, 'thinking'),
    );

    // A fresh heartbeat alone must not clear the stalled signal.
    expect((await findStalledAgents(db, fixture.tenantId, 60)).map((s) => s.id)).toContain(id);

    // Real progress clears it.
    await withTransaction(pool, async (_tx, client) =>
      recordProgress(createTx(client), append, fixture.tenantId, id, 'step 2'),
    );
    expect((await findStalledAgents(db, fixture.tenantId, 60)).map((s) => s.id)).not.toContain(id);
  });
});

describe.skipIf(!hasTestDatabase)('usage ledger (§9.6)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;
  let taskId: string;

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
    taskId = newId();
    await db.insert(tables.tasks).values({
      id: taskId,
      tenantId,
      title: 't',
      goal: 'g',
      createdBy: 'user-1',
      spec: {},
      status: 'running',
      budget: { max_model_cost: 100 },
      spentModelMinor: 0,
    });
  });

  it('records a request and its ledger row together', async () => {
    await withTransaction(pool, async (_tx, client) =>
      recordUsage(createTx(client), {
        tenantId,
        providerId: 'provider-1',
        model: 'chat-standard',
        agentInstanceId: null,
        taskId,
        attemptId: null,
        contextRef: null,
        inputTokens: 100,
        outputTokens: 50,
        costMinor: 7,
        sensitivity: 'internal',
        traceId: null,
        status: 'succeeded',
      }),
    );

    // Filtered by tenant: several test files write to this table against the same database, and
    // an unfiltered count asserts on whatever another file happened to leave behind.
    const ledger = await db
      .select()
      .from(tables.usageLedger)
      .where(eq(tables.usageLedger.tenantId, tenantId));
    expect(ledger).toHaveLength(1);
    expect(Number(ledger[0]!.costMinor)).toBe(7);
    expect(ledger[0]!.currency).toBe('USD');

    // The task's spent counter must move with it, or the next pre-flight under-counts.
    const verdict = await readBudget(db, tenantId, taskId);
    expect(verdict.spentMinor).toBe(7);
    expect(verdict.remainingMinor).toBe(93);
  });

  it('marks an unknown price as unknown rather than free', async () => {
    await withTransaction(pool, async (_tx, client) =>
      recordUsage(createTx(client), {
        tenantId,
        providerId: 'provider-2',
        model: 'local-model',
        agentInstanceId: null,
        taskId,
        attemptId: null,
        contextRef: null,
        inputTokens: 10,
        outputTokens: 10,
        costMinor: null,
        sensitivity: 'internal',
        traceId: null,
        status: 'succeeded',
      }),
    );
    const ledger = await db
      .select()
      .from(tables.usageLedger)
      .where(eq(tables.usageLedger.tenantId, tenantId));
    expect(ledger[0]!.currency).toBe('unknown');
  });

  it('refuses a request that would exceed the budget', async () => {
    const verdict = await readBudget(db, tenantId, taskId);
    expect(() => assertBudget(verdict, 101)).toThrow(/budget/);
    expect(() => assertBudget(verdict, 50)).not.toThrow();
  });
});
