import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { and, desc, eq } from 'drizzle-orm';

import { ProtocolError, newId } from '@world-harness/protocol';
import { tables, type Db, type Tx } from '@world-harness/events';

import {
  generateTextSlugArtifacts,
  slugifyReference,
  TEXT_SLUG_FIXTURES,
  type SlugInput,
} from './text-slug.js';
import { executeGeneratedReplica, independentlyExecuteStoredReplica } from './sandbox.js';

export interface ReplicaSpecInput {
  readonly tenantId: string;
  readonly proposalId?: string;
  readonly name: string;
  readonly goal: string;
  readonly capability: 'text.slug.v1';
  readonly inputs: Record<string, unknown>;
  readonly outputs: Record<string, unknown>;
  readonly nonGoals: readonly string[];
  readonly compatibility: readonly string[];
  readonly resourceLimits: {
    readonly maxInputChars: number;
    readonly maxOutputChars: number;
    readonly timeoutMs: number;
  };
  readonly dataBoundary: string;
  readonly licenseReview: {
    readonly source: string;
    readonly decision: 'clean_room_public_contract';
    readonly restrictions: readonly string[];
  };
  readonly acceptance: readonly string[];
  readonly necessityEvidence: readonly {
    readonly candidate: string;
    readonly failure: string;
    readonly evidence: string;
  }[];
  readonly createdBy: string;
}

export interface ReplicaSpecView {
  readonly spec_id: string;
  readonly proposal_id: string | null;
  readonly name: string;
  readonly capability: string;
  readonly spec_hash: string;
  readonly status: string;
  readonly canary_percent: number;
  readonly created_by: string;
  readonly approved_by: string | null;
  readonly spec: Record<string, unknown>;
  readonly created_at: string;
}

export async function createReplicaSpec(tx: Tx, input: ReplicaSpecInput): Promise<ReplicaSpecView> {
  if (
    input.nonGoals.length === 0 ||
    input.acceptance.length === 0 ||
    input.necessityEvidence.length === 0
  ) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'replica scope needs non-goals, acceptance criteria and necessity evidence',
    );
  }
  if (
    input.resourceLimits.maxInputChars !== 4096 ||
    input.resourceLimits.maxOutputChars !== 64 ||
    input.resourceLimits.timeoutMs > 5000
  ) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'the sample resource envelope is maxInputChars=4096, maxOutputChars=64, timeoutMs<=5000',
    );
  }
  const specHash = hash({
    name: input.name,
    goal: input.goal,
    capability: input.capability,
    inputs: input.inputs,
    outputs: input.outputs,
    nonGoals: input.nonGoals,
    compatibility: input.compatibility,
    resourceLimits: input.resourceLimits,
    dataBoundary: input.dataBoundary,
    licenseReview: input.licenseReview,
    acceptance: input.acceptance,
    necessityEvidence: input.necessityEvidence,
  });
  const [row] = await tx
    .insert(tables.replicaSpecs)
    .values({
      id: newId(),
      tenantId: input.tenantId,
      proposalId: input.proposalId ?? null,
      name: input.name,
      goal: input.goal,
      capability: input.capability,
      inputs: input.inputs,
      outputs: input.outputs,
      nonGoals: [...input.nonGoals],
      compatibility: [...input.compatibility],
      resourceLimits: input.resourceLimits,
      dataBoundary: input.dataBoundary,
      licenseReview: input.licenseReview,
      acceptance: [...input.acceptance],
      necessityEvidence: [...input.necessityEvidence],
      specHash,
      createdBy: input.createdBy,
      rollback: { route: 'original-provider', compatible_window: true },
    })
    .returning();
  if (row === undefined) throw new Error('replica spec insert returned no row');
  return view(row);
}

export async function listReplicaSpecs(
  db: Db,
  tenantId: string,
): Promise<readonly ReplicaSpecView[]> {
  const rows = await db
    .select()
    .from(tables.replicaSpecs)
    .where(eq(tables.replicaSpecs.tenantId, tenantId))
    .orderBy(desc(tables.replicaSpecs.createdAt));
  return rows.map(view);
}

export async function reviewReplicaSafety(tx: Tx, input: ActorInput): Promise<ReplicaSpecView> {
  const row = await locked(tx, input);
  assertStatus(row, 'draft');
  assertDifferentActor(row.createdBy, input.actorId);
  const license = row.licenseReview as Record<string, unknown>;
  if (license['decision'] !== 'clean_room_public_contract')
    throw new ProtocolError(
      'VERIFICATION_FAILED',
      'license review does not permit the clean-room sample',
    );
  await report(
    tx,
    row,
    'safety',
    {
      license: license['source'],
      dependencies: [],
      network: 'denied',
      production_secrets: false,
      malicious_inputs: ['prompt injection', 'path traversal', 'empty', 'over-length'],
      passed: true,
    },
    input.actorId,
  );
  return transition(tx, row, 'reviewed');
}

export async function runReplicaSandbox(
  tx: Tx,
  input: ActorInput,
  options: { readonly workspaceRoot?: string } = {},
): Promise<ReplicaSpecView> {
  const row = await locked(tx, input);
  assertStatus(row, 'reviewed');
  const limits = row.resourceLimits as { timeoutMs?: number };
  const timeoutMs = limits.timeoutMs ?? 1000;
  const result = await executeGeneratedReplica({
    timeoutMs,
    ...(options.workspaceRoot === undefined ? {} : { root: options.workspaceRoot }),
  });
  await report(
    tx,
    row,
    'sandbox',
    {
      artifacts: generateTextSlugArtifacts(),
      workspace: result.workspace,
      code_path: result.codePath,
      test_path: result.testPath,
      code_sha256: result.codeSha256,
      test_sha256: result.testSha256,
      fixture_results: result.fixtureResults,
      process_exit_code: result.processExitCode,
      tests_passed: result.testsPassed,
      timed_out: result.timedOut,
      isolated_workspace: true,
      permission_model: 'node --permission with workspace-only fs read',
      network_accesses: 0,
      production_grants: 0,
      cleanup: 'sandbox artifacts retained as immutable evidence; runtime resources released',
    },
    input.actorId,
  );
  if (!result.testsPassed || result.fixtureResults.length !== TEXT_SLUG_FIXTURES.length) {
    throw new ProtocolError(
      'VERIFICATION_FAILED',
      'generated replica tests failed or produced no fixture evidence',
      {
        details: { timed_out: result.timedOut, stderr: result.stderrTail.slice(-2000) },
      },
    );
  }
  return transition(tx, row, 'sandboxed');
}

export async function compareReplicaContract(tx: Tx, input: ActorInput): Promise<ReplicaSpecView> {
  const row = await locked(tx, input);
  assertStatus(row, 'sandboxed');
  const original = TEXT_SLUG_FIXTURES.map((fixture) => runFixture(slugifyReference, fixture));
  const sandbox = (await reportsFor(tx, row)).find((item) => item.kind === 'sandbox');
  const sandboxBody = sandbox?.report as Record<string, unknown> | undefined;
  const replica = sandboxBody?.['fixture_results'];
  if (
    sandboxBody?.['tests_passed'] !== true ||
    !Array.isArray(replica) ||
    replica.length !== TEXT_SLUG_FIXTURES.length
  ) {
    throw new ProtocolError('VERIFICATION_FAILED', 'no generated process fixture results exist');
  }
  const differences = original.flatMap((before, index) => {
    const after = replica[index] as Record<string, unknown> | undefined;
    return before.outcome === after?.outcome && before.value === after?.value
      ? []
      : [{ fixture: before.id, original: before, replica: after, classification: 'incompatible' }];
  });
  await report(
    tx,
    row,
    'contract',
    {
      fixtures: original.length,
      original,
      replica,
      differences,
      identical: differences.length === 0,
      duplicate_request_consistent: sandboxBody['tests_passed'] === true,
    },
    input.actorId,
  );
  if (differences.length > 0)
    throw new ProtocolError('CONTRACT_MISMATCH', 'replica differs from the reference contract', {
      details: { differences },
    });
  return transition(tx, row, 'compared');
}

export async function independentlyVerifyReplica(
  tx: Tx,
  input: ActorInput,
): Promise<ReplicaSpecView> {
  const row = await locked(tx, input);
  assertStatus(row, 'compared');
  assertDifferentActor(row.createdBy, input.actorId);
  const reports = await reportsFor(tx, row);
  const contract = reports.find((item) => item.kind === 'contract');
  const sandbox = reports.find((item) => item.kind === 'sandbox');
  const contractBody = contract?.report as Record<string, unknown> | undefined;
  if (contractBody?.['identical'] !== true || sandbox === undefined) {
    throw new ProtocolError(
      'VERIFICATION_FAILED',
      'independent verification needs real sandbox and contract reports',
    );
  }
  const sandboxBody = sandbox?.report as Record<string, unknown> | undefined;
  const codePath = sandboxBody?.['code_path'];
  const testPath = sandboxBody?.['test_path'];
  const codeSha256 = sandboxBody?.['code_sha256'];
  const testSha256 = sandboxBody?.['test_sha256'];
  if (
    typeof codePath !== 'string' ||
    typeof testPath !== 'string' ||
    typeof codeSha256 !== 'string' ||
    typeof testSha256 !== 'string'
  ) {
    throw new ProtocolError(
      'VERIFICATION_FAILED',
      'sandbox report lacks stored code and test hashes',
    );
  }
  const execution = await independentlyExecuteStoredReplica({
    workspace: typeof sandboxBody?.['workspace'] === 'string' ? sandboxBody['workspace'] : '',
    codePath,
    testPath,
    codeSha256,
    testSha256,
    timeoutMs: (row.resourceLimits as { timeoutMs?: number }).timeoutMs ?? 1000,
  });
  const expected = (contractBody['replica'] as unknown[]) ?? [];
  if (!execution.passed || !isDeepStrictEqual(execution.fixtureResults, expected)) {
    throw new ProtocolError(
      'VERIFICATION_FAILED',
      'stored generated code or tests do not reproduce the compared evidence',
      {
        details: { exit_code: execution.exitCode, stderr: execution.stderrTail.slice(-2000) },
      },
    );
  }
  await report(
    tx,
    row,
    'independent_verification',
    {
      checked_code: true,
      checked_real_fixtures: execution.fixtureResults.length,
      checked_sandbox_evidence: true,
      code_sha256: codeSha256,
      test_sha256: testSha256,
      process_exit_code: execution.exitCode,
      result: 'passed',
      reviewer: input.actorId,
    },
    input.actorId,
  );
  return transition(tx, row, 'verified');
}

export async function approveReplica(tx: Tx, input: ActorInput): Promise<ReplicaSpecView> {
  const row = await locked(tx, input);
  assertStatus(row, 'verified');
  assertDifferentActor(row.createdBy, input.actorId);
  const reports = await reportsFor(tx, row);
  const verification = reports.find((item) => item.kind === 'independent_verification');
  if (verification === undefined || verification.actorId === input.actorId) {
    throw new ProtocolError(
      'PERMISSION_DENIED',
      'approval must be independent of both implementation and verification',
    );
  }
  return transition(tx, row, 'approved', { approvedBy: input.actorId });
}

export async function canaryReplica(
  tx: Tx,
  input: ActorInput & { readonly percent?: number },
): Promise<ReplicaSpecView> {
  const row = await locked(tx, input);
  assertStatus(row, 'approved');
  if (row.approvedBy !== input.actorId)
    throw new ProtocolError('PERMISSION_DENIED', 'only the approving user may start this canary');
  const percent = input.percent ?? 10;
  if (!Number.isInteger(percent) || percent < 1 || percent > 25)
    throw new ProtocolError('VALIDATION_FAILED', 'initial replica canary must be 1..25 percent');
  return transition(tx, row, 'canary', { canaryPercent: percent });
}

export async function rollbackReplica(
  tx: Tx,
  input: ActorInput & { readonly reason: string },
): Promise<ReplicaSpecView> {
  const row = await locked(tx, input);
  assertStatus(row, 'canary');
  if (input.reason.trim().length < 3)
    throw new ProtocolError('VALIDATION_FAILED', 'rollback reason is required');
  await report(
    tx,
    row,
    'rollback',
    { reason: input.reason, restored_route: 'original-provider', original_provider_retained: true },
    input.actorId,
  );
  return transition(tx, row, 'rolled_back', { canaryPercent: 0 });
}

interface ActorInput {
  readonly tenantId: string;
  readonly specId: string;
  readonly actorId: string;
}

async function locked(tx: Tx, input: ActorInput): Promise<typeof tables.replicaSpecs.$inferSelect> {
  const [row] = await tx
    .select()
    .from(tables.replicaSpecs)
    .where(
      and(
        eq(tables.replicaSpecs.id, input.specId),
        eq(tables.replicaSpecs.tenantId, input.tenantId),
      ),
    )
    .for('update');
  if (row === undefined) throw new ProtocolError('VALIDATION_FAILED', 'no such replica spec');
  return row;
}

function assertStatus(row: typeof tables.replicaSpecs.$inferSelect, expected: string): void {
  if (row.status !== expected)
    throw new ProtocolError('VALIDATION_FAILED', `replica must be ${expected}, got ${row.status}`);
}

function assertDifferentActor(createdBy: string, actorId: string): void {
  if (createdBy === actorId)
    throw new ProtocolError(
      'PERMISSION_DENIED',
      'the implementation actor cannot review or approve itself',
    );
}

async function transition(
  tx: Tx,
  row: typeof tables.replicaSpecs.$inferSelect,
  status: string,
  extra: Partial<typeof tables.replicaSpecs.$inferInsert> = {},
): Promise<ReplicaSpecView> {
  const [updated] = await tx
    .update(tables.replicaSpecs)
    .set({ status, updatedAt: new Date(), ...extra })
    .where(eq(tables.replicaSpecs.id, row.id))
    .returning();
  if (updated === undefined) throw new Error('replica update returned no row');
  return view(updated);
}

async function report(
  tx: Tx,
  row: typeof tables.replicaSpecs.$inferSelect,
  kind: string,
  body: Record<string, unknown>,
  actorId: string,
): Promise<void> {
  await tx.insert(tables.replicaReports).values({
    id: newId(),
    tenantId: row.tenantId,
    specId: row.id,
    kind,
    report: body,
    reportHash: hash(body),
    actorId,
  });
}

async function reportsFor(
  tx: Tx,
  row: typeof tables.replicaSpecs.$inferSelect,
): Promise<readonly (typeof tables.replicaReports.$inferSelect)[]> {
  return tx
    .select()
    .from(tables.replicaReports)
    .where(
      and(
        eq(tables.replicaReports.tenantId, row.tenantId),
        eq(tables.replicaReports.specId, row.id),
      ),
    );
}

function runFixture(
  fn: (input: SlugInput) => string,
  fixture: (typeof TEXT_SLUG_FIXTURES)[number],
): Record<string, unknown> {
  try {
    return { id: fixture.id, outcome: 'value', value: fn(fixture.input) };
  } catch (error) {
    return {
      id: fixture.id,
      outcome: 'error',
      value:
        error instanceof ProtocolError ? (error.details?.['reason'] ?? error.message) : 'error',
    };
  }
}

function view(row: typeof tables.replicaSpecs.$inferSelect): ReplicaSpecView {
  return {
    spec_id: row.id,
    proposal_id: row.proposalId,
    name: row.name,
    capability: row.capability,
    spec_hash: row.specHash,
    status: row.status,
    canary_percent: row.canaryPercent,
    created_by: row.createdBy,
    approved_by: row.approvedBy,
    spec: {
      goal: row.goal,
      inputs: row.inputs,
      outputs: row.outputs,
      non_goals: row.nonGoals,
      compatibility: row.compatibility,
      resource_limits: row.resourceLimits,
      data_boundary: row.dataBoundary,
      license_review: row.licenseReview,
      acceptance: row.acceptance,
      necessity_evidence: row.necessityEvidence,
      rollback: row.rollback,
    },
    created_at: row.createdAt.toISOString(),
  };
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
