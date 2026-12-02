/**
 * Continuity tests (§35.13, §44 TK-08, SC-08).
 *
 * The gates: a region exports and imports into a test environment with its versions, deployments
 * and knowledge intact; a tampered bundle is refused; replaying a projection writes nothing; node
 * replacement moves deployments and revokes the old credential; the isolation interface refuses to
 * pretend.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { Pool } from 'pg';

import { newId } from '@world-harness/protocol';
import { cleanTenant, createDb, tables, type Db } from '@world-harness/events';

import {
  SimulatedIsolationProvider,
  UnconfiguredIsolationProvider,
  bundleChecksum,
  exportRegion,
  importRegion,
  replayProjectionAndAssertReadOnly,
  replaceNode,
  validateIsolationSpec,
  verifyBundle,
  type RegionBundle,
} from './index.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

describe('isolation interface (§23.6)', () => {
  it('refuses everything when no provider is configured', async () => {
    const provider = new UnconfiguredIsolationProvider();
    await expect(provider.create()).rejects.toMatchObject({ code: 'CONTRACT_MISMATCH' });
    await expect(provider.health()).resolves.toMatchObject({ ready: false });
  });

  it('requires deny-network and resource limits', () => {
    expect(
      validateIsolationSpec({
        image: 'x',
        network: 'deny',
        memoryMb: 128,
        cpuMs: 1000,
        maxOutputBytes: 1024,
      }),
    ).toEqual([]);
    expect(
      validateIsolationSpec({
        image: 'x',
        network: 'deny',
        memoryMb: 0,
        cpuMs: 0,
        maxOutputBytes: 0,
      }).join(' '),
    ).toContain('memoryMb');
    expect(
      validateIsolationSpec({
        image: 'x',
        network: 'allow' as never,
        memoryMb: 1,
        cpuMs: 1,
        maxOutputBytes: 1,
      }).join(' '),
    ).toContain('network must be "deny"');
  });

  it('simulates a lifecycle and records blocked egress', async () => {
    const provider = new SimulatedIsolationProvider();
    const handle = await provider.create({
      image: 'sandbox:test',
      network: 'deny',
      memoryMb: 256,
      cpuMs: 5_000,
      maxOutputBytes: 4_096,
    });

    const blocked = await provider.run(handle, ['curl', 'https://example.invalid']);
    expect(blocked.exitCode).toBe(1);
    expect(blocked.stdout).toContain('network denied');

    const ok = await provider.run(handle, ['echo', 'hello']);
    expect(ok.exitCode).toBe(0);

    const destroyed = await provider.destroy(handle);
    expect(destroyed.destroyed).toBe(true);
    expect(destroyed.cleanedResources).toHaveLength(1);
    // Destroy is idempotent and reports that nothing was left to clean.
    expect(await provider.destroy(handle)).toMatchObject({ destroyed: false });
  });
});

describe.skipIf(!hasTestDatabase)('region migration and replay (§35.13)', () => {
  let pool: Pool;
  let db: Db;
  let sourceTenant: string;
  let targetTenant: string;

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_URL, max: 4 });
    db = createDb(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    sourceTenant = `t-${newId()}`;
    targetTenant = `t-${newId()}`;
  });

  async function seedRegion(tenantId: string): Promise<string> {
    const regionId = newId();
    await db.insert(tables.regions).values({
      id: regionId,
      tenantId,
      slug: 'coding-primary',
      displayName: 'Coding Workspace',
      kind: 'service',
      desiredState: 'active',
      actualState: 'active',
      currentVersion: 2,
      health: 'healthy',
    });
    await db.insert(tables.regionVersions).values({
      regionId,
      versionNo: 1,
      tenantId,
      bundle: { capabilities: ['code.task.execute.v1'], image: 'bundle@sha256:abc' },
      capabilityVersions: { 'code.task.execute.v1': 1 },
    });
    await db.insert(tables.regionVersions).values({
      regionId,
      versionNo: 2,
      tenantId,
      bundle: { capabilities: ['code.task.execute.v1'], image: 'bundle@sha256:def' },
      capabilityVersions: { 'code.task.execute.v1': 1 },
    });
    await db.insert(tables.regionDeployments).values({
      id: newId(),
      tenantId,
      regionId,
      regionVersion: 2,
      nodeId: 'node-old',
      runtimeKind: 'container',
      status: 'running',
      capacity: { workers: 2 },
    });
    await db.insert(tables.knowledgeItems).values({
      id: newId(),
      tenantId,
      slug: 'region-runbook',
      title: 'Runbook',
      body: 'How to operate the region.',
      sourceRefs: [{ kind: 'doc', ref: 'runbook.md' }],
      scope: { regionId },
      status: 'published',
    });
    // Knowledge for another region must not travel with this bundle.
    await db.insert(tables.knowledgeItems).values({
      id: newId(),
      tenantId,
      slug: 'other-runbook',
      title: 'Other',
      body: 'Not part of this region.',
      sourceRefs: [],
      scope: { regionId: newId() },
      status: 'published',
    });
    return regionId;
  }

  it('exports, verifies and imports a region into another tenant', async () => {
    const regionId = await seedRegion(sourceTenant);
    const bundle = await exportRegion(db, { tenantId: sourceTenant, regionId, nowMs: Date.now() });

    expect(bundle.region.slug).toBe('coding-primary');
    expect(bundle.counts).toEqual({ versions: 2, deployments: 1, knowledge: 1 });
    expect(verifyBundle(bundle)).toEqual([]);

    const imported = await db.transaction(async (tx) =>
      importRegion(tx, { tenantId: targetTenant, bundle }),
    );
    expect(imported.slug).toBe('coding-primary');
    expect(imported.counts).toEqual(bundle.counts);
    expect(imported.region_id).not.toBe(regionId);

    const [restored] = await db
      .select()
      .from(tables.regions)
      .where(eq(tables.regions.id, imported.region_id));
    expect(restored?.displayName).toBe('Coding Workspace');
    expect(restored?.currentVersion).toBe(2);

    const versions = await db
      .select()
      .from(tables.regionVersions)
      .where(eq(tables.regionVersions.regionId, imported.region_id));
    expect(versions).toHaveLength(2);
    expect(versions.map((row) => row.versionNo).sort()).toEqual([1, 2]);

    const deployments = await db
      .select()
      .from(tables.regionDeployments)
      .where(eq(tables.regionDeployments.regionId, imported.region_id));
    expect(deployments).toHaveLength(1);
    // The node does not exist in the target tenant, so the reference is cleared rather than dangling.
    expect(deployments[0]!.nodeId).toBeNull();

    const knowledge = await db
      .select()
      .from(tables.knowledgeItems)
      .where(eq(tables.knowledgeItems.tenantId, targetTenant));
    expect(knowledge).toHaveLength(1);
    expect((knowledge[0]!.scope as Record<string, unknown>)['regionId']).toBe(imported.region_id);

    await cleanTenant(db, sourceTenant);
    await cleanTenant(db, targetTenant);
  });

  it('refuses a tampered bundle before writing anything', async () => {
    const regionId = await seedRegion(sourceTenant);
    const bundle = await exportRegion(db, { tenantId: sourceTenant, regionId, nowMs: Date.now() });

    const tampered: RegionBundle = {
      ...bundle,
      region: { ...bundle.region, display_name: 'Something Else' },
    };
    expect(verifyBundle(tampered).join(' ')).toContain('checksum does not match');

    await expect(
      db.transaction(async (tx) => importRegion(tx, { tenantId: targetTenant, bundle: tampered })),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(
      await db.select().from(tables.regions).where(eq(tables.regions.tenantId, targetTenant)),
    ).toHaveLength(0);

    await cleanTenant(db, sourceTenant);
  });

  it('refuses a slug collision unless the caller asks for a rename', async () => {
    const regionId = await seedRegion(sourceTenant);
    const bundle = await exportRegion(db, { tenantId: sourceTenant, regionId, nowMs: Date.now() });

    await db.transaction(async (tx) => importRegion(tx, { tenantId: targetTenant, bundle }));
    await expect(
      db.transaction(async (tx) => importRegion(tx, { tenantId: targetTenant, bundle })),
    ).rejects.toThrow(/already exists/);

    const renamed = await db.transaction(async (tx) =>
      importRegion(tx, { tenantId: targetTenant, bundle, renameOnConflict: true }),
    );
    expect(renamed.slug.startsWith('coding-primary-imported-')).toBe(true);
    expect(renamed.renamed_from).toBe('coding-primary');

    await cleanTenant(db, sourceTenant);
    await cleanTenant(db, targetTenant);
  });

  it('replaying the projection writes nothing, twice', async () => {
    await seedRegion(sourceTenant);
    const report = await replayProjectionAndAssertReadOnly(db, {
      tenantId: sourceTenant,
      viewerPrincipalId: 'user-1',
      passes: 3,
    });
    expect(report.read_only).toBe(true);
    expect(report.differences).toEqual([]);
    expect(report.after).toEqual(report.before);

    await cleanTenant(db, sourceTenant);
  });

  it('replaces a node: deployments move and the old credential is revoked', async () => {
    await db.insert(tables.nodes).values({
      id: 'node-old',
      tenantId: sourceTenant,
      slug: 'old-box',
      hostname: 'old.example.invalid',
      os: 'linux',
      arch: 'x64',
      agentVersion: '0.1.0',
      status: 'active',
      credentialHash: 'hash-of-a-credential',
    });
    const regionId = await seedRegion(sourceTenant);

    const result = await db.transaction(async (tx) =>
      replaceNode(tx, {
        tenantId: sourceTenant,
        oldNodeId: 'node-old',
        newNode: {
          slug: 'new-box',
          hostname: 'new.example.invalid',
          os: 'linux',
          arch: 'x64',
          agentVersion: '0.1.0',
        },
        nowMs: Date.now(),
      }),
    );

    expect(result.moved_deployments).toBe(1);
    expect(result.revoked_old_node).toBe(true);

    const [deployment] = await db
      .select()
      .from(tables.regionDeployments)
      .where(eq(tables.regionDeployments.regionId, regionId));
    expect(deployment?.nodeId).toBe(result.newNodeId);

    const [oldNode] = await db.select().from(tables.nodes).where(eq(tables.nodes.id, 'node-old'));
    expect(oldNode?.status).toBe('revoked');
    expect(oldNode?.credentialHash).toBeNull();

    // Replacing again is refused: the old node is already revoked.
    await expect(
      db.transaction(async (tx) =>
        replaceNode(tx, {
          tenantId: sourceTenant,
          oldNodeId: 'node-old',
          newNode: {
            slug: 'third-box',
            hostname: 'third.example.invalid',
            os: 'linux',
            arch: 'x64',
            agentVersion: '0.1.0',
          },
          nowMs: Date.now(),
        }),
      ),
    ).rejects.toThrow(/already replaced or revoked/);

    await cleanTenant(db, sourceTenant);
  });

  it('a checksum is stable for the same payload and changes with any field', async () => {
    const regionId = await seedRegion(sourceTenant);
    const bundle = await exportRegion(db, { tenantId: sourceTenant, regionId, nowMs: 1_000 });

    const { checksum, ...rest } = bundle;
    expect(checksum).toBe(bundleChecksum(rest));
    expect(bundleChecksum({ ...rest, region: { ...rest.region, health: 'degraded' } })).not.toBe(
      checksum,
    );

    await cleanTenant(db, sourceTenant);
  });
});
