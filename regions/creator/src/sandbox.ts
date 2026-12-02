/**
 * Sandbox contract and fault testing (§22.2, §49.16).
 *
 * A generated package is not deployable until it has been run in isolation. This module defines
 * the adapter port the sandbox uses and the three proofs it demands:
 *
 *  1. **Contract** — every capability the manifest declares has an adapter, and a normal call
 *     returns a declared outcome instead of throwing.
 *  2. **Fault** — an adapter that throws or hangs maps the fault to `failed` or `unknown`
 *     respectively. An adapter that lets an exception escape fails the gate, because the gateway
 *     cannot turn an exception into a `result_unknown` after the fact.
 *  3. **Cleanup** — every resource the run created is released, and the report says how many were
 *     not. A leaked resource is a failed run, not a warning.
 *
 * The run also records `productionGrants: []` and refuses a manifest that declares any production
 * secret: the sandbox never receives a SecretProvider at all, so material cannot reach it even by
 * accident.
 */

import { and, desc, eq } from 'drizzle-orm';

import { ProtocolError, newId } from '@world-harness/protocol';
import { tables, type Db } from '@world-harness/events';
import type { SandboxAdapter, SandboxOutcome } from '@world-harness/capabilities';

import { toPackageView, type RegionPackageManifest } from './package.js';

/**
 * The port lives in `@world-harness/capabilities` so a region adapter depends on the contract, not
 * on the creator. Re-exported here because that is where callers expect to find it.
 */
export type { SandboxAdapter, SandboxOutcome };

export interface CheckResult {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface SandboxReport {
  readonly run_id: string;
  readonly package_id: string;
  readonly digest: string;
  readonly status: 'passed' | 'failed';
  readonly contract: readonly CheckResult[];
  readonly fault: readonly CheckResult[];
  readonly cleanup: { readonly released: number; readonly leaked: number; readonly ok: boolean };
  readonly productionGrants: readonly string[];
  readonly manifestProductionSecrets: number;
}

export async function runSandbox(
  db: Db,
  input: {
    tenantId: string;
    packageId: string;
    adapters: readonly SandboxAdapter[];
    nowMs: number;
  },
): Promise<SandboxReport> {
  const [row] = await db
    .select()
    .from(tables.regionPackages)
    .where(
      and(
        eq(tables.regionPackages.id, input.packageId),
        eq(tables.regionPackages.tenantId, input.tenantId),
      ),
    );

  if (row === undefined) throw new ProtocolError('VALIDATION_FAILED', 'no such package');
  const pkg = toPackageView(row);
  const manifest = pkg.manifest;
  const byName = new Map(input.adapters.map((adapter) => [adapter.name, adapter]));

  const contract: CheckResult[] = [];
  const fault: CheckResult[] = [];

  // --- production secret gate -------------------------------------------------
  const manifestProductionSecrets = manifest.productionSecrets.length;
  if (manifestProductionSecrets > 0) {
    contract.push({
      name: 'no production secrets',
      passed: false,
      detail: 'a new region must not declare production secrets',
    });
  } else {
    contract.push({
      name: 'no production secrets',
      passed: true,
      detail: 'manifest declares none, and the sandbox holds no SecretProvider',
    });
  }

  for (const binding of manifest.capabilities) {
    const adapter = byName.get(binding.adapter);

    if (adapter === undefined) {
      contract.push({
        name: `contract:${binding.name}`,
        passed: false,
        detail: `no adapter named "${binding.adapter}"`,
      });
      continue;
    }

    // --- contract: a normal call answers without throwing ---------------------
    try {
      const outcome = await adapter.invoke({
        capability: binding.name,
        parameters: { sandbox: true },
      });
      contract.push({
        name: `contract:${binding.name}`,
        passed: true,
        detail: `declared outcome: ${outcome.kind}`,
      });
    } catch (err) {
      contract.push({
        name: `contract:${binding.name}`,
        passed: false,
        detail: `adapter threw on a normal call: ${err instanceof Error ? err.message : 'unknown'}`,
      });
    }

    // --- fault: throw must be mapped, not escape ------------------------------
    try {
      const outcome = await adapter.invoke({
        capability: binding.name,
        parameters: { sandbox: true, __fault: 'throw' },
      });
      fault.push({
        name: `fault:throw:${binding.name}`,
        passed: outcome.kind === 'failed',
        detail: `adapter answered ${outcome.kind} (expected failed)`,
      });
    } catch (err) {
      fault.push({
        name: `fault:throw:${binding.name}`,
        passed: false,
        detail: `adapter let the fault escape: ${err instanceof Error ? err.message : 'unknown'}`,
      });
    }

    // --- fault: timeout becomes unknown, never a silent success ---------------
    try {
      const outcome = await adapter.invoke({
        capability: binding.name,
        parameters: { sandbox: true, __fault: 'timeout' },
      });
      fault.push({
        name: `fault:timeout:${binding.name}`,
        passed: outcome.kind === 'unknown',
        detail: `adapter answered ${outcome.kind} (expected unknown)`,
      });
    } catch (err) {
      fault.push({
        name: `fault:timeout:${binding.name}`,
        passed: false,
        detail: `adapter threw instead of reporting unknown: ${err instanceof Error ? err.message : 'unknown'}`,
      });
    }
  }

  // --- cleanup ---------------------------------------------------------------
  let released = 0;
  let createdCount = 0;
  for (const adapter of input.adapters) {
    createdCount += adapter.created().length;
    released += await adapter.releaseAll();
  }
  const leaked = Math.max(0, createdCount - released);
  const cleanup = { released, leaked, ok: leaked === 0 };

  if (!cleanup.ok) {
    contract.push({
      name: 'cleanup',
      passed: false,
      detail: `${leaked} resource(s) were not released`,
    });
  }

  const status: 'passed' | 'failed' =
    contract.every((check) => check.passed) && fault.every((check) => check.passed) && cleanup.ok
      ? 'passed'
      : 'failed';

  const runId = newId();
  await db.transaction(async (tx) => {
    await tx.insert(tables.sandboxRuns).values({
      id: runId,
      tenantId: input.tenantId,
      packageId: pkg.package_id,
      status,
      contractResults: contract,
      faultResults: fault,
      cleanup,
      productionGrants: [],
      startedAt: new Date(input.nowMs),
      finishedAt: new Date(input.nowMs),
    });

    await tx
      .update(tables.regionPackages)
      .set({ status: status === 'passed' ? 'sandboxed' : 'rejected' })
      .where(eq(tables.regionPackages.id, pkg.package_id));

    if (status === 'passed') {
      await tx
        .update(tables.regionBlueprints)
        .set({ status: 'tested', updatedAt: new Date(input.nowMs) })
        .where(eq(tables.regionBlueprints.id, pkg.blueprint_id));
    }
  });

  return {
    run_id: runId,
    package_id: pkg.package_id,
    digest: pkg.digest,
    status,
    contract,
    fault,
    cleanup,
    productionGrants: [],
    manifestProductionSecrets,
  };
}

/** Latest sandbox report for a package, for the creator panel. */
export async function latestSandboxReport(
  db: Db,
  tenantId: string,
  packageId: string,
): Promise<SandboxReport | null> {
  const [row] = await db
    .select()
    .from(tables.sandboxRuns)
    .where(
      and(eq(tables.sandboxRuns.tenantId, tenantId), eq(tables.sandboxRuns.packageId, packageId)),
    )
    .orderBy(desc(tables.sandboxRuns.createdAt))
    .limit(1);

  if (row === undefined) return null;
  return {
    run_id: row.id,
    package_id: row.packageId,
    digest: '',
    status: row.status as 'passed' | 'failed',
    contract: row.contractResults as CheckResult[],
    fault: row.faultResults as CheckResult[],
    cleanup: row.cleanup as SandboxReport['cleanup'],
    productionGrants: row.productionGrants as string[],
    manifestProductionSecrets: 0,
  };
}

export type { RegionPackageManifest };
