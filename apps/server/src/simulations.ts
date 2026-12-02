/**
 * Simulation wiring for the centre (development and staging only, §35.9).
 *
 * The providers need the *same* tokens that live in the vault, so this module reads them once per
 * tenant at startup of the first simulation request and keeps the provider instances — the
 * idempotency map and the charge counter are part of the simulation, and a new instance per
 * request would silently allow double charges in the demo.
 *
 * Nothing here is reachable in production: `buildServer` refuses to register these routes there.
 */

import { randomBytes } from 'node:crypto';

import { and, eq, isNull } from 'drizzle-orm';

import { tables, type Db } from '@world-harness/events';
import { createSecret, type SecretProvider } from '@world-harness/vault';
import {
  SimulatedPaymentProvider,
  SimulatedServiceRestartProvider,
  type LoopDeps,
} from '@world-harness/simulations';

export interface SimulationEntry {
  readonly deps: LoopDeps;
  readonly paymentSecretId: string;
  readonly restartSecretId: string;
}

const cache = new Map<string, SimulationEntry>();

/**
 * Ensure a named secret exists and return its id and material.
 *
 * The material is used to configure the simulated provider in this process; it is never returned
 * to a caller of this module's HTTP routes.
 */
async function ensureSecret(
  db: Db,
  vault: SecretProvider,
  tenantId: string,
  name: string,
): Promise<{ secretId: string; material: string }> {
  const [existing] = await db
    .select()
    .from(tables.secretsMetadata)
    .where(
      and(
        eq(tables.secretsMetadata.tenantId, tenantId),
        eq(tables.secretsMetadata.name, name),
        isNull(tables.secretsMetadata.revokedAt),
      ),
    );

  if (existing !== undefined) {
    return { secretId: existing.id, material: await vault.read(existing.vaultRef) };
  }

  const material = randomBytes(24).toString('base64url');
  const created = await db.transaction(async (tx) =>
    createSecret(
      tx,
      { provider: vault },
      {
        tenantId,
        name,
        material,
        scopes: ['simulation'],
        actorId: 'system:bootstrap',
        nowMs: Date.now(),
      },
    ),
  );

  return { secretId: created.secret_id, material };
}

export async function simulationEntry(
  db: Db,
  vault: SecretProvider,
  tenantId: string,
  nowMs: () => number,
): Promise<SimulationEntry> {
  const cached = cache.get(tenantId);
  if (cached !== undefined) return cached;

  const payment = await ensureSecret(db, vault, tenantId, 'sim-payment-token');
  const restart = await ensureSecret(db, vault, tenantId, 'sim-node-credential');

  const entry: SimulationEntry = {
    deps: {
      db,
      payment: new SimulatedPaymentProvider(payment.material),
      restart: new SimulatedServiceRestartProvider(restart.material),
      nowMs,
      secretProvider: vault,
    },
    paymentSecretId: payment.secretId,
    restartSecretId: restart.secretId,
  };

  cache.set(tenantId, entry);
  return entry;
}

/** Tests build fresh providers; the process-wide cache must not leak between tenants. */
export function clearSimulationCache(): void {
  cache.clear();
}
