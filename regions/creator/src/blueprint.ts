/**
 * Region blueprints (§22.1, §49.15).
 *
 * A blueprint is a complete description of a region before any code exists: purpose, providers,
 * data inputs, capabilities, roles, memory, capacity, nodes, budget, events, UI, tests, rollout and
 * exit. Validation is the first gate; it refuses a blueprint that cannot be operated or shut down.
 *
 * The similarity check exists because the most common failure of a "create a region" feature is
 * reinventing an existing one. It searches existing regions and blueprints by kind and capability
 * overlap and returns candidates to reuse — the creator must acknowledge them or change the
 * blueprint, and either way the answer is recorded.
 */

import { and, eq, ne } from 'drizzle-orm';

import { ProtocolError, newId } from '@world-harness/protocol';
import {
  assertDocument,
  validateDocument,
  type RegionBlueprintDocument,
} from '@world-harness/schemas';
import { tables, type Db, type Tx } from '@world-harness/events';

import { validateUiSpec, type UiSpec } from './ui-spec.js';

export const BLUEPRINT_STATUSES = [
  'draft',
  'proposed',
  'approved',
  'packaged',
  'tested',
  'canary',
  'active',
  'retired',
  'rejected',
] as const;

export type BlueprintStatus = (typeof BLUEPRINT_STATUSES)[number];

export const REGION_KINDS = ['service', 'device', 'research', 'information', 'workspace'] as const;
export type RegionKind = (typeof REGION_KINDS)[number];

export interface ProviderCandidate {
  readonly name: string;
  /** Where the provider comes from; a floating "some API" is not a provider. */
  readonly source: string;
  readonly license: string;
}

export interface BlueprintInput {
  readonly tenantId: string;
  readonly slug: string;
  readonly title: string;
  readonly purpose: string;
  readonly regionKind: RegionKind;
  readonly providerCandidates: readonly ProviderCandidate[];
  readonly dataInputs: readonly string[];
  readonly capabilities: readonly string[];
  readonly roles: readonly string[];
  readonly memoryScopes: readonly string[];
  readonly capacity: { readonly workers: number; readonly observers: number };
  readonly nodes: readonly string[];
  readonly budget: { readonly modelMinorPerDay: number };
  readonly events: readonly string[];
  readonly uiSpec: UiSpec;
  readonly tests: readonly string[];
  readonly rolloutPlan: { readonly steps: readonly string[] };
  readonly exitPlan: {
    readonly steps: readonly string[];
    /** Where the region's data goes when it is retired. */
    readonly dataHandling: string;
  };
  /**
   * §37.2 governance sections. Optional at the call site because the creator can derive them
   * from the convenient fields above; the *document* always carries all seven, and validation
   * refuses a blueprint whose test plan does not name contract, fault, security and recovery
   * tests.
   */
  readonly runtimeRequirements?: RegionBlueprintDocument['runtime_requirements'];
  readonly dataPolicy?: RegionBlueprintDocument['data_policy'];
  readonly securityPolicy?: RegionBlueprintDocument['security_policy'];
  readonly testPlan?: RegionBlueprintDocument['test_plan'];
  readonly approvalPolicy?: RegionBlueprintDocument['approval_policy'];
  readonly risks: readonly string[];
  readonly createdBy: string;
  readonly sourceProposalId?: string;
}

const SLUG = /^[a-z][a-z0-9-]{2,47}$/;

/**
 * Build the test plan, accepting an explicit one or deriving it from `tests`.
 *
 * Derivation is by prefix (`contract:`, `fault:`, `security:`, `recovery:`) so an existing caller
 * gets a useful error naming the missing category rather than a silent "tests passed".
 */
function testPlanFor(input: BlueprintInput): RegionBlueprintDocument['test_plan'] {
  if (input.testPlan !== undefined) return input.testPlan;
  return {
    contract: input.tests.filter((test) => test.startsWith('contract:')),
    fault: input.tests.filter((test) => test.startsWith('fault:')),
    security: input.tests.filter((test) => test.startsWith('security:')),
    recovery: input.tests.filter((test) => test.startsWith('recovery:')),
  };
}

function governanceFor(
  input: BlueprintInput,
): Pick<
  RegionBlueprintDocument,
  | 'runtime_requirements'
  | 'data_policy'
  | 'memory_policy'
  | 'security_policy'
  | 'test_plan'
  | 'lifecycle_policy'
  | 'approval_policy'
> {
  return {
    runtime_requirements: input.runtimeRequirements ?? {
      required: {
        os: 'linux',
        arch: 'x86_64',
        gpu: false,
        memory_mb: 512,
        disk_mb: 1024,
        network: 'deny',
        devices: [],
      },
      optional: {},
      node_ids: [...input.nodes],
    },
    data_policy: input.dataPolicy ?? {
      inputs: [...input.dataInputs],
      outputs: [],
      persistence_paths: [],
      retention_days: 30,
      sensitivity: 'internal',
    },
    memory_policy: {
      scopes: [...input.memoryScopes],
      retention: 'per scope',
      approval_required: true,
      cross_region_sharing: false,
    },
    security_policy: input.securityPolicy ?? {
      default_network: 'deny',
      secrets: 'none',
      isolation: 'process',
      allowed_secret_scopes: [],
    },
    test_plan: testPlanFor(input),
    lifecycle_policy: {
      rollout_steps: [...input.rolloutPlan.steps],
      exit_steps: [...input.exitPlan.steps],
      data_handling: input.exitPlan.dataHandling,
    },
    approval_policy: input.approvalPolicy ?? {
      activation: 'human_required',
      retirement: 'human_required',
    },
  };
}

/**
 * The canonical §37.2 document. This is what is validated and what a reviewer can diff; the
 * creator's convenient input fields are an authoring surface, not the public contract.
 */
export function blueprintDocument(
  input: BlueprintInput,
  blueprintId = newId(),
  version = 1,
): RegionBlueprintDocument {
  return {
    blueprint_id: blueprintId,
    tenant_id: input.tenantId,
    version,
    kind: input.regionKind,
    objective: input.purpose,
    ...governanceFor(input),
    roles: input.roles.map((name) => ({
      name,
      purpose: 'Declared by the blueprint; the AgentDefinition carries the detailed remit.',
    })),
    capabilities: [...input.capabilities],
    capacity: {
      max_workers: input.capacity.workers,
      max_observers: input.capacity.observers,
      max_running_tasks: input.capacity.workers > 0 ? 1 : 0,
      max_queued_tasks: 50,
      per_agent_tasks: 1,
      admission_timeout_seconds: 30,
      session_ttl_seconds: 900,
    },
    ui_proposal: {
      title: input.uiSpec.title,
      components: input.uiSpec.nodes.map((node) => ({ ...node })),
    },
    provider_candidates: input.providerCandidates.map((provider) => ({ ...provider })),
    created_by: input.createdBy,
    status: 'proposed',
  };
}

/**
 * Validate a blueprint completely enough that the rest of the pipeline can rely on it.
 *
 * Every refusal names the field: an operator who gets "invalid blueprint" learns nothing, and the
 * creator is supposed to turn this into a checklist for the user.
 */
export function validateBlueprint(input: BlueprintInput): readonly string[] {
  const problems: string[] = [];

  if (!SLUG.test(input.slug)) {
    problems.push('slug must be lowercase letters, digits and dashes (3-48 chars)');
  }
  if (input.title.trim().length < 3) problems.push('title is required');
  if (input.purpose.trim().length < 20) {
    problems.push('purpose must say what the region is for, in at least 20 characters');
  }
  if (!(REGION_KINDS as readonly string[]).includes(input.regionKind)) {
    problems.push(`regionKind must be one of ${REGION_KINDS.join(', ')}`);
  }
  if (input.providerCandidates.length === 0) {
    problems.push('at least one provider candidate is required (name, source, license)');
  }
  for (const provider of input.providerCandidates) {
    if (provider.name.trim().length === 0 || provider.source.trim().length === 0) {
      problems.push('every provider candidate needs a name and a source');
    }
    if (
      !/^(MIT|Apache-2\.0|BSD-3-Clause|MPL-2\.0|ISC|unlicensed|proprietary)$/i.test(
        provider.license.trim(),
      )
    ) {
      problems.push(`provider "${provider.name}" has an unrecognised license`);
    }
  }
  if (input.capabilities.length === 0) problems.push('a region without capabilities does nothing');
  if (input.roles.length === 0) problems.push('at least one role is required');
  if (!Number.isInteger(input.capacity.workers) || input.capacity.workers < 0) {
    problems.push('capacity.workers must be a non-negative integer');
  }
  if (input.capacity.workers > 8) problems.push('capacity.workers above 8 needs a capacity review');
  if (!Number.isInteger(input.capacity.observers) || input.capacity.observers < 0) {
    problems.push('capacity.observers must be a non-negative integer');
  }
  if (!Number.isInteger(input.budget.modelMinorPerDay) || input.budget.modelMinorPerDay < 0) {
    problems.push('budget.modelMinorPerDay must be a non-negative integer');
  }
  if (input.tests.length === 0) problems.push('a blueprint must name at least one test');
  if (input.rolloutPlan.steps.length === 0) problems.push('a rollout plan is required');
  if (input.exitPlan.steps.length === 0) problems.push('an exit plan is required (§22.2)');
  if (input.exitPlan.dataHandling.trim().length === 0) {
    problems.push('exitPlan.dataHandling must say what happens to the data');
  }

  problems.push(...validateUiSpec(input.uiSpec));

  const plan = testPlanFor(input);
  for (const category of ['contract', 'fault', 'security', 'recovery'] as const) {
    if (plan[category].length === 0) {
      problems.push(
        `test_plan.${category} must name at least one ${category} test (§37.2: "测试通过" is not a plan)`,
      );
    }
  }

  const document = blueprintDocument(input, 'preview');
  const schema = validateDocument('RegionBlueprint', document);
  problems.push(...schema.problems.map((problem) => `blueprint schema ${problem}`));

  return problems;
}

export interface BlueprintView {
  readonly blueprint_id: string;
  readonly slug: string;
  readonly title: string;
  readonly purpose: string;
  readonly region_kind: string;
  readonly version: number;
  readonly status: BlueprintStatus;
  readonly capabilities: readonly string[];
  readonly roles: readonly string[];
  readonly memory_scopes: readonly string[];
  readonly capacity: { readonly workers: number; readonly observers: number };
  readonly rollout: { readonly steps: readonly string[] };
  readonly provider_candidates: readonly ProviderCandidate[];
  readonly ui_spec: UiSpec;
  readonly tests: readonly string[];
  readonly exit_plan: { steps: readonly string[]; dataHandling: string };
  /** §37.2 canonical aliases and governance sections. */
  readonly objective: string;
  readonly kind: string;
  readonly runtime_requirements: RegionBlueprintDocument['runtime_requirements'];
  readonly data_policy: RegionBlueprintDocument['data_policy'];
  readonly memory_policy: RegionBlueprintDocument['memory_policy'];
  readonly security_policy: RegionBlueprintDocument['security_policy'];
  readonly test_plan: RegionBlueprintDocument['test_plan'];
  readonly lifecycle_policy: RegionBlueprintDocument['lifecycle_policy'];
  readonly approval_policy: RegionBlueprintDocument['approval_policy'];
  readonly created_at: string;
}

export async function createBlueprint(tx: Tx, input: BlueprintInput): Promise<BlueprintView> {
  const problems = validateBlueprint(input);
  if (problems.length > 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'blueprint rejected', { details: { problems } });
  }

  const id = newId();
  const governance = governanceFor(input);
  assertDocument('RegionBlueprint', blueprintDocument(input, id));

  const [row] = await tx
    .insert(tables.regionBlueprints)
    .values({
      id,
      tenantId: input.tenantId,
      slug: input.slug,
      title: input.title,
      purpose: input.purpose,
      regionKind: input.regionKind,
      providerCandidates: [...input.providerCandidates],
      dataInputs: [...input.dataInputs],
      capabilities: [...input.capabilities],
      roles: [...input.roles],
      memoryScopes: [...input.memoryScopes],
      runtimeRequirements: governance.runtime_requirements,
      dataPolicy: governance.data_policy,
      memoryPolicy: governance.memory_policy,
      securityPolicy: governance.security_policy,
      testPlan: governance.test_plan,
      lifecyclePolicy: governance.lifecycle_policy,
      approvalPolicy: governance.approval_policy,
      capacity: input.capacity,
      nodes: [...input.nodes],
      budget: input.budget,
      events: [...input.events],
      uiSpec: input.uiSpec,
      tests: [...input.tests],
      rolloutPlan: input.rolloutPlan,
      exitPlan: input.exitPlan,
      risks: [...input.risks],
      status: 'proposed',
      sourceProposalId: input.sourceProposalId ?? null,
      createdBy: input.createdBy,
    })
    .returning();

  if (row === undefined) throw new Error('blueprint insert returned no row');
  return toView(row);
}

export interface SimilarityHit {
  readonly kind: 'region' | 'blueprint';
  readonly id: string;
  readonly label: string;
  readonly score: number;
  readonly reason: string;
}

/**
 * Find existing regions and blueprints that would do the same job.
 *
 * Scored by shared capabilities (the strongest signal) and matching region kind. The caller is
 * expected to show this to the user; it is not a hard refusal, because a second region of the same
 * kind can be legitimate — but "create another" must be a decision, not an accident.
 */
export async function findSimilar(
  db: Db,
  input: { tenantId: string; slug: string; regionKind: string; capabilities: readonly string[] },
): Promise<readonly SimilarityHit[]> {
  const wanted = new Set(input.capabilities);
  const hits: SimilarityHit[] = [];

  const regions = await db
    .select()
    .from(tables.regions)
    .where(eq(tables.regions.tenantId, input.tenantId));

  for (const region of regions) {
    // A region's capabilities live on its versions; the kind and slug are enough for a first pass.
    const sameKind = region.kind === input.regionKind;
    if (!sameKind && region.slug !== input.slug) continue;
    hits.push({
      kind: 'region',
      id: region.id,
      label: `${region.displayName} (${region.slug})`,
      score: sameKind ? 50 : 20,
      reason: sameKind ? 'same region kind' : 'same slug',
    });
  }

  const blueprints = await db
    .select()
    .from(tables.regionBlueprints)
    .where(
      and(
        eq(tables.regionBlueprints.tenantId, input.tenantId),
        ne(tables.regionBlueprints.slug, input.slug),
      ),
    );

  for (const blueprint of blueprints) {
    const existing = Array.isArray(blueprint.capabilities)
      ? (blueprint.capabilities as string[])
      : [];
    const shared = existing.filter((capability) => wanted.has(capability));
    const sameKind = blueprint.regionKind === input.regionKind;
    if (shared.length === 0 && !sameKind) continue;
    hits.push({
      kind: 'blueprint',
      id: blueprint.id,
      label: `${blueprint.title} (${blueprint.slug}, ${blueprint.status})`,
      score: Math.min(100, shared.length * 25 + (sameKind ? 40 : 0)),
      reason:
        shared.length > 0
          ? `shares ${shared.length} capabilit${shared.length === 1 ? 'y' : 'ies'}: ${shared.join(', ')}`
          : 'same region kind',
    });
  }

  return hits.sort((a, b) => b.score - a.score);
}

export async function listBlueprints(db: Db, tenantId: string): Promise<readonly BlueprintView[]> {
  const rows = await db
    .select()
    .from(tables.regionBlueprints)
    .where(eq(tables.regionBlueprints.tenantId, tenantId))
    .orderBy(tables.regionBlueprints.createdAt);
  return rows.map(toView);
}

/** Move a blueprint forward. Transitions are explicit; nothing jumps to `active`. */
const ALLOWED: Readonly<Record<BlueprintStatus, readonly BlueprintStatus[]>> = {
  draft: ['proposed', 'rejected'],
  proposed: ['approved', 'rejected'],
  approved: ['packaged'],
  packaged: ['tested'],
  tested: ['canary'],
  canary: ['active'],
  active: ['retired'],
  retired: [],
  rejected: [],
};

export async function transitionBlueprint(
  tx: Tx,
  input: { tenantId: string; blueprintId: string; to: BlueprintStatus },
): Promise<BlueprintView> {
  const [row] = await tx
    .select()
    .from(tables.regionBlueprints)
    .where(
      and(
        eq(tables.regionBlueprints.id, input.blueprintId),
        eq(tables.regionBlueprints.tenantId, input.tenantId),
      ),
    )
    .for('update');

  if (row === undefined) throw new ProtocolError('VALIDATION_FAILED', 'no such blueprint');

  const from = row.status as BlueprintStatus;
  if (!ALLOWED[from].includes(input.to)) {
    throw new ProtocolError('VALIDATION_FAILED', `blueprint cannot go ${from} → ${input.to}`, {
      details: { allowed: ALLOWED[from] },
    });
  }

  const [updated] = await tx
    .update(tables.regionBlueprints)
    .set({ status: input.to, updatedAt: new Date() })
    .where(eq(tables.regionBlueprints.id, row.id))
    .returning();

  return toView(updated!);
}

export function toView(row: typeof tables.regionBlueprints.$inferSelect): BlueprintView {
  const emptyPlan: RegionBlueprintDocument['test_plan'] = {
    contract: [],
    fault: [],
    security: [],
    recovery: [],
  };
  return {
    blueprint_id: row.id,
    slug: row.slug,
    title: row.title,
    purpose: row.purpose,
    region_kind: row.regionKind,
    version: row.blueprintVersion,
    status: row.status as BlueprintStatus,
    capabilities: Array.isArray(row.capabilities) ? (row.capabilities as string[]) : [],
    roles: Array.isArray(row.roles) ? (row.roles as string[]) : [],
    memory_scopes: Array.isArray(row.memoryScopes) ? (row.memoryScopes as string[]) : [],
    capacity: row.capacity as { workers: number; observers: number },
    rollout: row.rolloutPlan as { steps: readonly string[] },
    provider_candidates: (row.providerCandidates as ProviderCandidate[]) ?? [],
    ui_spec: row.uiSpec as UiSpec,
    tests: Array.isArray(row.tests) ? (row.tests as string[]) : [],
    exit_plan: row.exitPlan as { steps: readonly string[]; dataHandling: string },
    objective: row.purpose,
    kind: row.regionKind,
    runtime_requirements:
      row.runtimeRequirements as RegionBlueprintDocument['runtime_requirements'],
    data_policy: row.dataPolicy as RegionBlueprintDocument['data_policy'],
    memory_policy: row.memoryPolicy as RegionBlueprintDocument['memory_policy'],
    security_policy: row.securityPolicy as RegionBlueprintDocument['security_policy'],
    test_plan: (row.testPlan ?? emptyPlan) as RegionBlueprintDocument['test_plan'],
    lifecycle_policy: row.lifecyclePolicy as RegionBlueprintDocument['lifecycle_policy'],
    approval_policy: row.approvalPolicy as RegionBlueprintDocument['approval_policy'],
    created_at: row.createdAt.toISOString(),
  };
}
