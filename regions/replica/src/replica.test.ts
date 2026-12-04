import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { eq } from 'drizzle-orm';

import { newId } from '@world-harness/protocol';
import { cleanTenant, createDb, tables } from '@world-harness/events';

import {
  approveReplica,
  canaryReplica,
  compareReplicaContract,
  createReplicaSpec,
  independentlyVerifyReplica,
  reviewReplicaSafety,
  rollbackReplica,
  runReplicaSandbox,
  type ReplicaSpecInput,
} from './lifecycle.js';
import { TEXT_SLUG_FIXTURES, slugifyReference, slugifyReplica } from './text-slug.js';

const url = process.env.WH_TEST_DATABASE_URL;

describe.skipIf(!url)('replica full lifecycle on PostgreSQL', () => {
  const pool = new Pool({ connectionString: url, max: 4 });
  const db = createDb(pool);
  const tenantId = `replica-${newId()}`;

  beforeAll(async () => {
    await db
      .insert(tables.tenants)
      .values({ id: tenantId, slug: tenantId, displayName: 'Replica test' });
  });
  beforeEach(async () => {
    await db.delete(tables.replicaReports).where(eq(tables.replicaReports.tenantId, tenantId));
    await db.delete(tables.replicaSpecs).where(eq(tables.replicaSpecs.tenantId, tenantId));
  });
  afterAll(async () => {
    await cleanTenant(db, tenantId);
    await pool.end();
  });

  function spec(): Promise<{ spec_id: string; spec_hash: string }> {
    return db.transaction((tx) => createReplicaSpec(tx, input()));
  }

  function input(): ReplicaSpecInput {
    return {
      tenantId,
      name: 'Small public-contract slug provider',
      goal: 'Convert bounded text to a stable URL slug without external side effects',
      capability: 'text.slug.v1',
      inputs: { text: 'string <= 4096 chars', maxLength: 'integer 1..64' },
      outputs: { slug: 'lowercase ASCII words joined by hyphens' },
      nonGoals: ['no web hosting', 'no source-code copying', 'no network or production writes'],
      compatibility: [
        'same fixture values',
        'same empty-input failure',
        'bounded idempotent output',
      ],
      resourceLimits: { maxInputChars: 4096, maxOutputChars: 64, timeoutMs: 1000 },
      dataBoundary: 'synthetic fixture strings only; no user data',
      licenseReview: {
        source: 'new public behaviour contract',
        decision: 'clean_room_public_contract',
        restrictions: ['no trademarks', 'no upstream source or assets'],
      },
      acceptance: [
        'all reference fixtures match',
        'independent code review',
        'initial canary <=25%',
        'original provider retained',
      ],
      necessityEvidence: [
        {
          candidate: 'existing regions',
          failure: 'no text slug capability exists',
          evidence: 'region:catalog',
        },
      ],
      createdBy: 'agent:replica-builder',
    };
  }

  it('freezes the scope and prevents stage skipping or self-approval', async () => {
    const created = await spec();
    expect(created.spec_hash).toHaveLength(64);
    await expect(
      db.transaction((tx) =>
        approveReplica(tx, { tenantId, specId: created.spec_id, actorId: 'owner' }),
      ),
    ).rejects.toThrow(/must be verified/);
    await expect(
      db.transaction((tx) =>
        reviewReplicaSafety(tx, {
          tenantId,
          specId: created.spec_id,
          actorId: 'agent:replica-builder',
        }),
      ),
    ).rejects.toThrow(/cannot review or approve itself/);
    await expect(
      db.transaction((tx) => createReplicaSpec(tx, { ...input(), nonGoals: [] })),
    ).rejects.toThrow(/non-goals/);
  });

  it('runs both providers against identical fixtures, independently verifies, canaries and rolls back', async () => {
    const created = await spec();
    const actor = { tenantId, specId: created.spec_id };
    await db.transaction((tx) =>
      reviewReplicaSafety(tx, { ...actor, actorId: 'agent:license-reviewer' }),
    );
    await db.transaction((tx) =>
      runReplicaSandbox(tx, { ...actor, actorId: 'agent:replica-builder' }),
    );
    const compared = await db.transaction((tx) =>
      compareReplicaContract(tx, { ...actor, actorId: 'agent:contract-runner' }),
    );
    expect(compared.status).toBe('compared');
    const reports = await db.select().from(tables.replicaReports);
    const contract = reports.find((item) => item.kind === 'contract')?.report as {
      identical: boolean;
      original: unknown[];
      replica: unknown[];
    };
    expect(contract.identical).toBe(true);
    expect(contract.original).toEqual(contract.replica);
    const fresh = TEXT_SLUG_FIXTURES.map((fixture) => {
      try {
        return { id: fixture.id, outcome: 'value', value: slugifyReplica(fixture.input) };
      } catch (error) {
        return {
          id: fixture.id,
          outcome: 'error',
          value: error instanceof Error ? error.message : 'error',
        };
      }
    });
    expect(fresh.filter((item) => item.outcome === 'value')).toEqual(
      (contract.replica as { outcome: string }[]).filter((item) => item.outcome === 'value'),
    );
    expect(TEXT_SLUG_FIXTURES.length).toBeGreaterThanOrEqual(8);

    await db.transaction((tx) =>
      independentlyVerifyReplica(tx, { ...actor, actorId: 'agent:independent-verifier' }),
    );
    await expect(
      db.transaction((tx) =>
        approveReplica(tx, { ...actor, actorId: 'agent:independent-verifier' }),
      ),
    ).rejects.toThrow(/independent of both/);
    const approved = await db.transaction((tx) =>
      approveReplica(tx, { ...actor, actorId: 'user:owner' }),
    );
    expect(approved.status).toBe('approved');
    await expect(
      db.transaction((tx) => canaryReplica(tx, { ...actor, actorId: 'user:owner', percent: 100 })),
    ).rejects.toThrow(/1..25/);
    const canary = await db.transaction((tx) =>
      canaryReplica(tx, { ...actor, actorId: 'user:owner', percent: 10 }),
    );
    expect(canary.canary_percent).toBe(10);
    const rolledBack = await db.transaction((tx) =>
      rollbackReplica(tx, {
        ...actor,
        actorId: 'user:owner',
        reason: 'canary review requested rollback',
      }),
    );
    expect(rolledBack.status).toBe('rolled_back');
    expect(rolledBack.canary_percent).toBe(0);
  });

  it('detects incompatible fixture output rather than trusting generated tests', async () => {
    const differences = TEXT_SLUG_FIXTURES.filter((fixture) => {
      if ('expected' in fixture)
        return slugifyReference(fixture.input) !== slugifyReplica(fixture.input);
      return false;
    });
    expect(differences).toEqual([]);
  });
});
