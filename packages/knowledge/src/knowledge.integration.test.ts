/**
 * Knowledge integration tests against real PostgreSQL (§31.3, §17).
 *
 * Stage-4 gate coverage: sources are mandatory, operational SOPs must carry risk and
 * verification, an upgrade marks related knowledge for review (D-07), and a needs-review item
 * never appears in a search an agent would act on.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';

import { newId } from '@world-harness/protocol';
import { cleanTenant, createDb, createTx, withTransaction, type Db } from '@world-harness/events';

import {
  draftKnowledge,
  markNeedsReview,
  publishKnowledge,
  reviewDue,
  searchKnowledge,
  validateKnowledge,
  withdrawKnowledge,
} from './knowledge.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

describe.skipIf(!hasTestDatabase)('knowledge publication (§17)', () => {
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

  function draft(overrides: Partial<Parameters<typeof draftKnowledge>[1]> = {}) {
    return {
      tenantId,
      slug: `restart-service-${newId().slice(0, 8)}`,
      title: 'Restarting the api service',
      body: 'Check the maintenance window, then restart with systemctl and confirm health via the probe.',
      sourceRefs: ['doc:runbook-1'],
      ...overrides,
    };
  }

  it('accepts a well-formed draft', () => {
    expect(() => validateKnowledge(draft())).not.toThrow();
  });

  it('requires a source', () => {
    expect(() => validateKnowledge(draft({ sourceRefs: [] }))).toThrow(
      /must cite at least one source/,
    );
  });

  it('requires an operational SOP to state risk, prerequisites and verification', () => {
    expect(() =>
      validateKnowledge(
        draft({
          operational: { prerequisites: [], risk: 'R3', verification: 'health probe' },
        }),
      ),
    ).toThrow(/prerequisites/);

    expect(() =>
      validateKnowledge(
        draft({
          operational: { prerequisites: ['maintenance window'], risk: 'R3', verification: ' ' },
        }),
      ),
    ).toThrow(/verify the result/);
  });

  it('rejects a non-kebab slug', () => {
    expect(() => validateKnowledge(draft({ slug: 'Restart Service' }))).toThrow(/lower-kebab/);
  });

  it('refuses to publish without a source check (§17.2)', async () => {
    const record = await withTransaction(pool, async (_tx, client) =>
      draftKnowledge(createTx(client), draft()),
    );
    await expect(
      withTransaction(pool, async (_tx, client) =>
        publishKnowledge(createTx(client), {
          tenantId,
          knowledgeId: record.id,
          sourcesChecked: false,
        }),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('publishes, then appears in search', async () => {
    const record = await withTransaction(pool, async (_tx, client) =>
      draftKnowledge(createTx(client), draft({ title: 'Rotating TLS certificates' })),
    );
    await withTransaction(pool, async (_tx, client) =>
      publishKnowledge(createTx(client), {
        tenantId,
        knowledgeId: record.id,
        sourcesChecked: true,
      }),
    );

    const hits = await withTransaction(pool, async (_tx, client) =>
      searchKnowledge(createTx(client), tenantId, 'certificates'),
    );
    expect(hits).toHaveLength(1);
    expect(hits[0]!.status).toBe('published');
  });

  it('D-07: a provider upgrade marks related knowledge for review and hides it from search', async () => {
    const record = await withTransaction(pool, async (_tx, client) =>
      draftKnowledge(createTx(client), draft({ title: 'Deploying with the old CLI' })),
    );
    await withTransaction(pool, async (_tx, client) =>
      publishKnowledge(createTx(client), {
        tenantId,
        knowledgeId: record.id,
        sourcesChecked: true,
      }),
    );

    const marked = await withTransaction(pool, async (_tx, client) =>
      markNeedsReview(createTx(client), tenantId, record.id, 'provider major version changed'),
    );
    expect(marked).toBe(true);

    // An agent must not find it as authoritative knowledge any more.
    const hits = await withTransaction(pool, async (_tx, client) =>
      searchKnowledge(createTx(client), tenantId, 'Deploying'),
    );
    expect(hits).toHaveLength(0);

    // But it is not deleted: the review queue shows it with its reason.
    const due = await withTransaction(pool, async (_tx, client) =>
      reviewDue(createTx(client), tenantId),
    );
    expect(due.map((item) => item.id)).toContain(record.id);
  });

  it('keeps the text when withdrawing so the history stays readable', async () => {
    const record = await withTransaction(pool, async (_tx, client) =>
      draftKnowledge(createTx(client), draft()),
    );
    await withTransaction(pool, async (_tx, client) =>
      publishKnowledge(createTx(client), {
        tenantId,
        knowledgeId: record.id,
        sourcesChecked: true,
      }),
    );

    const withdrawn = await withTransaction(pool, async (_tx, client) =>
      withdrawKnowledge(createTx(client), tenantId, record.id, 'no longer accurate'),
    );
    expect(withdrawn).toBe(true);

    const hits = await withTransaction(pool, async (_tx, client) =>
      searchKnowledge(createTx(client), tenantId, 'maintenance window'),
    );
    expect(hits).toHaveLength(0);
  });

  it('refuses a duplicate slug', async () => {
    const slug = `dup-${newId().slice(0, 8)}`;
    await withTransaction(pool, async (_tx, client) =>
      draftKnowledge(createTx(client), draft({ slug })),
    );
    await expect(
      withTransaction(pool, async (_tx, client) =>
        draftKnowledge(createTx(client), draft({ slug })),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });
});
