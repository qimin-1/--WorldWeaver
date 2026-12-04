/**
 * Region creator tests (§22.1, §22.2, §35.11).
 *
 * The gates: a new region is data plus an adapter (the pipeline has no branch on region kind); the
 * generated UI cannot carry script; a package starts with no production secret; the sandbox proves
 * contract, fault mapping and cleanup; activation requires the exact package that passed.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { Pool } from 'pg';

import { newId } from '@world-harness/protocol';
import { cleanTenant, createDb, tables, type Db } from '@world-harness/events';

import {
  activate,
  createBlueprint,
  findSimilar,
  generatePackage,
  listBlueprints,
  manifestDigest,
  promoteToCanary,
  retire,
  runSandbox,
  transitionBlueprint,
  validateBlueprint,
  validateUiSpec,
  type BlueprintInput,
  type SandboxAdapter,
  type SandboxOutcome,
  type UiSpec,
} from './index.js';
import { buildManifest, riskForCapability } from './package.js';
import { toView } from './blueprint.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

const uiSpec: UiSpec = {
  title: 'Demo feed',
  nodes: [
    { kind: 'heading', text: 'Demo feed', level: 1 },
    { kind: 'stat', label: 'Items today', value: '3' },
    {
      kind: 'section',
      title: 'Latest',
      children: [
        { kind: 'list', items: ['first item', 'second item'] },
        { kind: 'link', label: 'Source', href: 'https://example.invalid/source' },
        { kind: 'button', label: 'Refresh', action: { kind: 'refresh' } },
      ],
    },
  ],
};

function blueprintInput(overrides: Partial<BlueprintInput> = {}): BlueprintInput {
  return {
    tenantId: 'unused',
    slug: `demo-${newId().slice(-8)}`,
    title: 'Demo feed region',
    purpose: 'Shows a synthetic feed so the creation pipeline can be exercised end to end.',
    regionKind: 'information',
    providerCandidates: [{ name: 'demo', source: 'local fixture', license: 'MIT' }],
    dataInputs: ['fixture items'],
    capabilities: ['demo.items.read.v1'],
    roles: ['observer'],
    memoryScopes: ['region:demo'],
    capacity: { workers: 1, observers: 2 },
    nodes: [],
    budget: { modelMinorPerDay: 0 },
    events: ['region.created'],
    uiSpec,
    tests: ['contract:demo.items.read.v1'],
    testPlan: {
      contract: ['contract:demo.items.read.v1'],
      fault: ['fault:timeout:demo.items.read.v1'],
      security: ['security:no-write'],
      recovery: ['recovery:restart'],
    },
    rolloutPlan: { steps: ['canary', 'activate'] },
    exitPlan: { steps: ['stop tasks', 'export fixtures'], dataHandling: 'delete fixtures' },
    risks: ['synthetic data may be mistaken for real news'],
    createdBy: 'user:1',
    ...overrides,
  };
}

describe('declarative UI validation (§35.11)', () => {
  it('accepts a semantic component with the §50 common properties', () => {
    const spec = {
      title: 'Region status',
      nodes: [
        {
          kind: 'status_card',
          component_id: 'status.region.health',
          title: '区域状态',
          data_binding: { source: 'projection', path: 'projection.regions' },
          permission: 'region.read',
          refresh: { interval_seconds: 30, on_event: true },
          empty_state: '暂无区域',
          error_state: '加载失败',
          loading_state: '加载中',
          stale_state: '数据可能已过期',
          actions: [{ kind: 'refresh', label: '刷新', risk: 'R1' }],
        },
      ],
    };
    expect(validateUiSpec(spec)).toEqual([]);
  });

  it('refuses a semantic component without a published data binding', () => {
    const problems = validateUiSpec({
      title: 'x',
      nodes: [{ kind: 'task_list', component_id: 'list.tasks', title: '任务', actions: [] }],
    });
    expect(problems).toEqual(expect.arrayContaining([expect.stringContaining('data_binding')]));
  });

  it('refuses an arbitrary URL or javascript binding path', () => {
    const problems = validateUiSpec({
      title: 'x',
      nodes: [
        {
          kind: 'observation_feed',
          component_id: 'feed.observations',
          title: '观察',
          data_binding: { source: 'api', path: 'javascript:alert(1)' },
          actions: [],
        },
      ],
    });
    expect(problems).toEqual(
      expect.arrayContaining([expect.stringContaining('data_binding.path')]),
    );
  });

  it('refuses an unknown common field on a semantic component', () => {
    const problems = validateUiSpec({
      title: 'x',
      nodes: [
        {
          kind: 'approval_card',
          component_id: 'card.approval',
          title: '审批',
          data_binding: { source: 'projection', path: 'projection.approvals' },
          actions: [],
          script: 'alert(1)',
        },
      ],
    });
    expect(problems).toEqual(expect.arrayContaining([expect.stringContaining('script')]));
  });

  it('accepts a closed-set tree', () => {
    expect(validateUiSpec(uiSpec)).toEqual([]);
  });

  it('refuses a smuggled script field', () => {
    const spec = {
      title: 'x',
      nodes: [{ kind: 'text', text: 'hello', script: 'alert(1)' }],
    };
    expect(validateUiSpec(spec)).toEqual([expect.stringContaining('"script" is not allowed')]);
  });

  it('refuses an unknown node kind and a non-https link', () => {
    expect(validateUiSpec({ title: 'x', nodes: [{ kind: 'iframe' }] })).toEqual([
      expect.stringContaining('unknown node kind'),
    ]);
    expect(
      validateUiSpec({
        title: 'x',
        nodes: [{ kind: 'link', label: 'x', href: 'javascript:alert(1)' }],
      }),
    ).toEqual([expect.stringContaining('absolute https URL')]);
  });

  it('refuses a button without a known action', () => {
    expect(validateUiSpec({ title: 'x', nodes: [{ kind: 'button', label: 'x' }] })).toEqual([
      expect.stringContaining('button needs an action'),
    ]);
    expect(
      validateUiSpec({
        title: 'x',
        nodes: [{ kind: 'button', label: 'x', action: { kind: 'shell' } }],
      }),
    ).toEqual([expect.stringContaining('unknown action')]);
  });

  it('refuses excessive nesting', () => {
    const deep = {
      title: 'x',
      nodes: [
        {
          kind: 'section',
          title: 'a',
          children: [
            {
              kind: 'section',
              title: 'b',
              children: [
                {
                  kind: 'section',
                  title: 'c',
                  children: [
                    {
                      kind: 'section',
                      title: 'd',
                      children: [
                        { kind: 'section', title: 'e', children: [{ kind: 'text', text: 'f' }] },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    expect(validateUiSpec(deep).join(' ')).toContain('nesting deeper');
  });
});

describe('blueprint validation (§22.1)', () => {
  it('accepts a complete blueprint', () => {
    expect(validateBlueprint(blueprintInput())).toEqual([]);
  });

  it('refuses a blueprint without an exit plan, a license or a sane capacity', () => {
    const problems = validateBlueprint(
      blueprintInput({
        exitPlan: { steps: [], dataHandling: '' },
        providerCandidates: [{ name: 'x', source: 'y', license: 'unknown-license' }],
        capacity: { workers: 12, observers: -1 },
      }),
    );
    expect(problems.join(' ')).toContain('exit plan is required');
    expect(problems.join(' ')).toContain('dataHandling');
    expect(problems.join(' ')).toContain('unrecognised license');
    expect(problems.join(' ')).toContain('capacity.workers above 8');
    expect(problems.join(' ')).toContain('capacity.observers');
  });

  it('infers risk from the capability name so a restart is never under-declared', () => {
    expect(riskForCapability('server.service.restart.v1')).toBe('R3');
    expect(riskForCapability('payment.recharge.execute.v1')).toBe('R3');
    expect(riskForCapability('news.items.read.v1')).toBe('R0');
    expect(riskForCapability('demo.items.write.v1')).toBe('R2');
  });
});

class DemoAdapter implements SandboxAdapter {
  readonly name = 'demo';
  private resources: string[] = [];

  constructor(private readonly mode: 'ok' | 'escape-throw' | 'leak' = 'ok') {}

  async invoke(input: {
    capability: string;
    parameters: Record<string, unknown>;
  }): Promise<SandboxOutcome> {
    if (input.parameters['__fault'] === 'throw') {
      if (this.mode === 'escape-throw') throw new Error('upstream exploded');
      return { kind: 'failed', detail: 'simulated failure' };
    }
    if (input.parameters['__fault'] === 'timeout') {
      return { kind: 'unknown', detail: 'simulated timeout' };
    }
    this.resources.push(`fixture:${input.capability}`);
    return { kind: 'ok', detail: 'served fixture' };
  }

  created(): readonly string[] {
    return this.resources;
  }

  async releaseAll(): Promise<number> {
    if (this.mode === 'leak') return 0;
    const released = this.resources.length;
    this.resources = [];
    return released;
  }
}

describe.skipIf(!hasTestDatabase)('region creation pipeline (§22.2)', () => {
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

  async function approvedBlueprint(overrides: Partial<BlueprintInput> = {}) {
    const created = await db.transaction(async (tx) =>
      createBlueprint(tx, { ...blueprintInput(overrides), tenantId }),
    );
    await db.transaction(async (tx) =>
      transitionBlueprint(tx, { tenantId, blueprintId: created.blueprint_id, to: 'approved' }),
    );
    return created;
  }

  it('runs blueprint → package → sandbox → canary → active → retired', async () => {
    const blueprint = await approvedBlueprint();
    const adapters = [{ name: 'demo', source: 'local fixture' }];

    const pkg = await db.transaction(async (tx) =>
      generatePackage(tx, { tenantId, blueprintId: blueprint.blueprint_id, adapters }),
    );
    expect(pkg.digest.startsWith('sha256:')).toBe(true);
    expect(pkg.manifest.productionSecrets).toEqual([]);
    expect(pkg.manifest.capabilities).toEqual([
      { name: 'demo.items.read.v1', risk: 'R0', adapter: 'demo' },
    ]);

    const report = await runSandbox(db, {
      tenantId,
      packageId: pkg.package_id,
      adapters: [new DemoAdapter()],
      nowMs: Date.now(),
    });
    expect(report.status).toBe('passed');
    expect(report.productionGrants).toEqual([]);
    expect(report.cleanup).toMatchObject({ leaked: 0, ok: true });
    expect(report.contract.every((check) => check.passed)).toBe(true);
    expect(report.fault.every((check) => check.passed)).toBe(true);

    const canary = await db.transaction(async (tx) =>
      promoteToCanary(tx, { tenantId, blueprintId: blueprint.blueprint_id }),
    );
    expect(canary.blueprint.status).toBe('canary');

    const active = await db.transaction(async (tx) =>
      activate(tx, { tenantId, blueprintId: blueprint.blueprint_id }),
    );
    expect(active.blueprint.status).toBe('active');
    expect(active.region_id).not.toBeNull();
    const [createdRegion] = await db
      .select()
      .from(tables.regions)
      .where(eq(tables.regions.id, active.region_id!));
    expect(createdRegion).toMatchObject({
      slug: blueprint.slug,
      actualState: 'active',
      health: 'degraded',
    });
    const [deployment] = await db
      .select()
      .from(tables.regionDeployments)
      .where(eq(tables.regionDeployments.regionId, active.region_id!));
    expect(deployment).toMatchObject({ runtimeKind: 'simulation', status: 'degraded' });
    const [provider] = await db
      .select()
      .from(tables.providers)
      .where(eq(tables.providers.regionId, active.region_id!));
    expect(provider).toMatchObject({ artifactDigest: pkg.digest, enabled: true });
    const [capability] = await db
      .select()
      .from(tables.capabilities)
      .where(eq(tables.capabilities.name, 'demo.items.read.v1'));
    expect(capability).toMatchObject({ riskLevel: 'R0', readOnly: true });

    const retired = await db.transaction(async (tx) =>
      retire(tx, { tenantId, blueprintId: blueprint.blueprint_id }),
    );
    expect(retired.status).toBe('retired');
    const [retiredRegion] = await db
      .select()
      .from(tables.regions)
      .where(eq(tables.regions.id, active.region_id!));
    expect(retiredRegion).toMatchObject({ actualState: 'retired', desiredState: 'retired' });
    const [disabledProvider] = await db
      .select()
      .from(tables.providers)
      .where(eq(tables.providers.regionId, active.region_id!));
    expect(disabledProvider?.enabled).toBe(false);

    const rows = await listBlueprints(db, tenantId);
    expect(rows[0]!.status).toBe('retired');
  });

  it('refuses to package a capability with no adapter — no core change, no silent stub', async () => {
    const blueprint = await approvedBlueprint({ capabilities: ['news.items.read.v1'] });
    await expect(
      db.transaction(async (tx) =>
        generatePackage(tx, {
          tenantId,
          blueprintId: blueprint.blueprint_id,
          adapters: [{ name: 'demo', source: 'local fixture' }],
        }),
      ),
    ).rejects.toThrow(/no adapter named "news"/);
  });

  it('refuses a template placeholder adapter instead of pretending a provider exists', async () => {
    const blueprint = await approvedBlueprint();
    await expect(
      db.transaction(async (tx) =>
        generatePackage(tx, {
          tenantId,
          blueprintId: blueprint.blueprint_id,
          adapters: [{ name: 'demo', source: '模板占位：演示信息流 尚未绑定适配器' }],
        }),
      ),
    ).rejects.toThrow(/template placeholder/);
  });

  it('fails the sandbox when an adapter escapes a fault instead of mapping it', async () => {
    const blueprint = await approvedBlueprint();
    const pkg = await db.transaction(async (tx) =>
      generatePackage(tx, {
        tenantId,
        blueprintId: blueprint.blueprint_id,
        adapters: [{ name: 'demo', source: 'local fixture' }],
      }),
    );

    const report = await runSandbox(db, {
      tenantId,
      packageId: pkg.package_id,
      adapters: [new DemoAdapter('escape-throw')],
      nowMs: Date.now(),
    });

    expect(report.status).toBe('failed');
    expect(report.fault.some((check) => !check.passed && /escape/.test(check.detail))).toBe(true);

    // A failed run cannot be promoted.
    await expect(
      db.transaction(async (tx) =>
        promoteToCanary(tx, { tenantId, blueprintId: blueprint.blueprint_id }),
      ),
    ).rejects.toThrow(/no sandboxed package/);
  });

  it('fails the sandbox when the adapter leaks a resource', async () => {
    const blueprint = await approvedBlueprint();
    const pkg = await db.transaction(async (tx) =>
      generatePackage(tx, {
        tenantId,
        blueprintId: blueprint.blueprint_id,
        adapters: [{ name: 'demo', source: 'local fixture' }],
      }),
    );

    const report = await runSandbox(db, {
      tenantId,
      packageId: pkg.package_id,
      adapters: [new DemoAdapter('leak')],
      nowMs: Date.now(),
    });
    expect(report.status).toBe('failed');
    expect(report.cleanup.leaked).toBeGreaterThan(0);
  });

  it('points out an existing blueprint that does the same job', async () => {
    const first = await approvedBlueprint({ slug: `demo-${newId().slice(-6)}` });
    const hits = await findSimilar(db, {
      tenantId,
      slug: `another-${newId().slice(-6)}`,
      regionKind: 'information',
      capabilities: ['demo.items.read.v1'],
    });

    expect(hits.some((hit) => hit.kind === 'blueprint' && hit.id === first.blueprint_id)).toBe(
      true,
    );
    expect(hits[0]!.reason).toContain('shares 1 capability');
  });

  it('produces a stable digest for the same manifest and a different one when data changes', async () => {
    const blueprint = await approvedBlueprint();
    const view = toView(
      (
        await db
          .select()
          .from(tables.regionBlueprints)
          .where(eq(tables.regionBlueprints.tenantId, tenantId))
      )[0]!,
    );
    const adapters = [{ name: 'demo', source: 'local fixture' }];

    const a = manifestDigest(buildManifest(view, adapters));
    const b = manifestDigest(buildManifest(view, adapters));
    expect(a).toBe(b);

    const changed = manifestDigest(
      buildManifest({ ...view, title: 'A different title' }, adapters),
    );
    expect(changed).not.toBe(a);
    expect(blueprint.title).not.toBe('A different title');
  });

  it('cannot skip the approval step', async () => {
    const created = await db.transaction(async (tx) =>
      createBlueprint(tx, { ...blueprintInput(), tenantId }),
    );
    await expect(
      db.transaction(async (tx) =>
        generatePackage(tx, {
          tenantId,
          blueprintId: created.blueprint_id,
          adapters: [{ name: 'demo', source: 'local fixture' }],
        }),
      ),
    ).rejects.toThrow(/must be approved/);
  });
});
