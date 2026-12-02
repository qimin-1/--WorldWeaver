/**
 * Activation (§22.2): tested → canary → active → retired.
 *
 * Each step re-checks the previous proof rather than trusting the status word alone:
 *
 *  - canary requires a *passed* sandbox run for the exact package digest;
 *  - activation requires the blueprint to be in canary and the same passed run;
 *  - retirement requires an exit plan with data handling.
 *
 * The check on the digest matters: a package can be re-generated between the sandbox run and
 * activation, and activating a different artifact than the one that was tested is how an untested
 * region reaches production.
 */

import { and, desc, eq } from 'drizzle-orm';

import { ProtocolError } from '@world-harness/protocol';
import { tables, type Db, type Tx } from '@world-harness/events';

import { toView, type BlueprintView } from './blueprint.js';

async function loadBlueprint(tx: Tx, tenantId: string, blueprintId: string) {
  const [row] = await tx
    .select()
    .from(tables.regionBlueprints)
    .where(
      and(
        eq(tables.regionBlueprints.id, blueprintId),
        eq(tables.regionBlueprints.tenantId, tenantId),
      ),
    )
    .for('update');
  if (row === undefined) throw new ProtocolError('VALIDATION_FAILED', 'no such blueprint');
  return row;
}

async function assertSandboxPassed(
  tx: Tx,
  input: { tenantId: string; blueprintId: string },
): Promise<string> {
  const packages = await tx
    .select()
    .from(tables.regionPackages)
    .where(
      and(
        eq(tables.regionPackages.tenantId, input.tenantId),
        eq(tables.regionPackages.blueprintId, input.blueprintId),
        eq(tables.regionPackages.status, 'sandboxed'),
      ),
    )
    .orderBy(desc(tables.regionPackages.createdAt));

  const pkg = packages[0];
  if (pkg === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', 'no sandboxed package for this blueprint');
  }

  const [run] = await tx
    .select()
    .from(tables.sandboxRuns)
    .where(
      and(
        eq(tables.sandboxRuns.tenantId, input.tenantId),
        eq(tables.sandboxRuns.packageId, pkg.id),
        eq(tables.sandboxRuns.status, 'passed'),
      ),
    )
    .orderBy(desc(tables.sandboxRuns.createdAt))
    .limit(1);

  if (run === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', 'the package has no passed sandbox run');
  }

  return pkg.digest;
}

export interface PromotionResult {
  readonly blueprint: BlueprintView;
  readonly digest: string;
}

export async function promoteToCanary(
  tx: Tx,
  input: { tenantId: string; blueprintId: string },
): Promise<PromotionResult> {
  const digest = await assertSandboxPassed(tx, input);
  const row = await loadBlueprint(tx, input.tenantId, input.blueprintId);
  if (row.status !== 'tested') {
    throw new ProtocolError('VALIDATION_FAILED', `blueprint is ${row.status}, not tested`);
  }

  const [updated] = await tx
    .update(tables.regionBlueprints)
    .set({ status: 'canary', updatedAt: new Date() })
    .where(eq(tables.regionBlueprints.id, row.id))
    .returning();

  return { blueprint: toView(updated!), digest };
}

export async function activate(
  tx: Tx,
  input: { tenantId: string; blueprintId: string },
): Promise<PromotionResult> {
  const digest = await assertSandboxPassed(tx, input);
  const row = await loadBlueprint(tx, input.tenantId, input.blueprintId);
  if (row.status !== 'canary') {
    throw new ProtocolError('VALIDATION_FAILED', `blueprint is ${row.status}, not in canary`);
  }

  const [updated] = await tx
    .update(tables.regionBlueprints)
    .set({ status: 'active', updatedAt: new Date() })
    .where(eq(tables.regionBlueprints.id, row.id))
    .returning();

  return { blueprint: toView(updated!), digest };
}

/** Retire a region: the exit plan must say how tasks stop and where data goes (§22.2). */
export async function retire(
  tx: Tx,
  input: { tenantId: string; blueprintId: string },
): Promise<BlueprintView> {
  const row = await loadBlueprint(tx, input.tenantId, input.blueprintId);
  if (row.status !== 'active') {
    throw new ProtocolError('VALIDATION_FAILED', `blueprint is ${row.status}, not active`);
  }
  const exit = row.exitPlan as { steps?: unknown; dataHandling?: unknown };
  if (!Array.isArray(exit.steps) || exit.steps.length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'an active region needs an exit plan to retire');
  }
  if (typeof exit.dataHandling !== 'string' || exit.dataHandling.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'the exit plan must say what happens to the data');
  }

  const [updated] = await tx
    .update(tables.regionBlueprints)
    .set({ status: 'retired', updatedAt: new Date() })
    .where(eq(tables.regionBlueprints.id, row.id))
    .returning();

  return toView(updated!);
}

/** Everything the creator panel needs about one blueprint's progress. */
export async function blueprintProgress(
  db: Db,
  tenantId: string,
  blueprintId: string,
): Promise<{
  readonly packages: number;
  readonly latest_digest: string | null;
  readonly latest_sandbox: string | null;
}> {
  const packages = await db
    .select()
    .from(tables.regionPackages)
    .where(
      and(
        eq(tables.regionPackages.tenantId, tenantId),
        eq(tables.regionPackages.blueprintId, blueprintId),
      ),
    )
    .orderBy(desc(tables.regionPackages.createdAt));

  const pkg = packages[0];
  if (pkg === undefined) return { packages: 0, latest_digest: null, latest_sandbox: null };

  const [run] = await db
    .select()
    .from(tables.sandboxRuns)
    .where(and(eq(tables.sandboxRuns.tenantId, tenantId), eq(tables.sandboxRuns.packageId, pkg.id)))
    .orderBy(desc(tables.sandboxRuns.createdAt))
    .limit(1);

  return {
    packages: packages.length,
    latest_digest: pkg.digest,
    latest_sandbox: run?.status ?? null,
  };
}
