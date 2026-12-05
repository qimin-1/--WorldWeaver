/**
 * Capability catalogue reads (WH-SPEC-001 §11.1, §29.2 `/capabilities/*`).
 *
 * The catalogue is the answer to "what can this world do, and which provider actually does it".
 * It is deliberately a read model: registration is an operator action validated by
 * `validateCapability`, and a caller must not be able to widen the catalogue through a query.
 */

import { and, desc, eq } from 'drizzle-orm';

import { tables, type Db } from '@world-harness/events';

export interface CapabilityView {
  readonly capability_id: string;
  readonly name: string;
  readonly version: number;
  readonly description: string;
  readonly input_schema_ref: string;
  readonly output_schema_ref: string;
  readonly read_only: boolean;
  readonly side_effects: boolean;
  readonly risk: string;
  readonly approval: string;
  readonly lease_mode: string;
  readonly async: boolean;
  readonly cancel_supported: boolean;
  readonly supports_result_query: boolean;
  readonly unknown_result_policy: string;
  readonly max_sensitivity: string;
  readonly timeout_seconds: number;
}

export interface ProviderView {
  readonly provider_id: string;
  readonly slug: string;
  readonly region_id: string;
  readonly display_name: string;
  readonly version: string;
  readonly health: string;
  readonly artifact_digest: string;
  readonly enabled: boolean;
}

export interface ProviderBindingView {
  readonly provider_id: string;
  readonly capability_id: string;
  readonly contract_status: string;
  readonly enabled: boolean;
}

function toView(row: typeof tables.capabilities.$inferSelect): CapabilityView {
  return {
    capability_id: row.id,
    name: row.name,
    version: row.major,
    description: row.description,
    input_schema_ref: row.inputSchemaRef,
    output_schema_ref: row.outputSchemaRef,
    read_only: row.readOnly,
    side_effects: row.sideEffects,
    risk: row.riskLevel,
    approval: row.approval,
    lease_mode: row.leaseMode,
    async: row.asyncExecution,
    cancel_supported: row.cancelSupported,
    supports_result_query: row.supportsResultQuery,
    unknown_result_policy: row.unknownResultPolicy,
    max_sensitivity: row.maxSensitivity,
    timeout_seconds: row.timeoutSeconds,
  };
}

export async function listCapabilities(
  db: Db,
  tenantId: string,
): Promise<readonly CapabilityView[]> {
  const rows = await db
    .select()
    .from(tables.capabilities)
    .where(eq(tables.capabilities.tenantId, tenantId))
    .orderBy(desc(tables.capabilities.riskLevel), tables.capabilities.name);
  return rows.map(toView);
}

export async function getCapability(
  db: Db,
  tenantId: string,
  capabilityId: string,
): Promise<CapabilityView | null> {
  const rows = await db
    .select()
    .from(tables.capabilities)
    .where(
      and(eq(tables.capabilities.tenantId, tenantId), eq(tables.capabilities.id, capabilityId)),
    )
    .limit(1);
  return rows[0] === undefined ? null : toView(rows[0]);
}

/**
 * Look a capability up by its dotted name.
 *
 * Names are unique per tenant within a major version; when more than one major is registered the
 * highest wins, which is the version a new call should be bound to.
 */
export async function capabilityByName(
  db: Db,
  tenantId: string,
  name: string,
): Promise<CapabilityView | null> {
  const rows = await db
    .select()
    .from(tables.capabilities)
    .where(and(eq(tables.capabilities.tenantId, tenantId), eq(tables.capabilities.name, name)))
    .orderBy(desc(tables.capabilities.major))
    .limit(1);
  return rows[0] === undefined ? null : toView(rows[0]);
}

export async function listProviders(db: Db, tenantId: string): Promise<readonly ProviderView[]> {
  const rows = await db
    .select()
    .from(tables.providers)
    .where(eq(tables.providers.tenantId, tenantId))
    .orderBy(tables.providers.slug);
  return rows.map((row) => ({
    provider_id: row.id,
    slug: row.slug,
    region_id: row.regionId,
    display_name: row.displayName,
    version: row.version,
    health: row.health,
    artifact_digest: row.artifactDigest,
    enabled: row.enabled,
  }));
}

export async function listProviderBindings(
  db: Db,
  tenantId: string,
  providerId?: string,
): Promise<readonly ProviderBindingView[]> {
  const where =
    providerId === undefined
      ? eq(tables.providerCapabilities.tenantId, tenantId)
      : and(
          eq(tables.providerCapabilities.tenantId, tenantId),
          eq(tables.providerCapabilities.providerId, providerId),
        );
  const rows = await db.select().from(tables.providerCapabilities).where(where);
  return rows.map((row) => ({
    provider_id: row.providerId,
    capability_id: row.capabilityId,
    contract_status: row.contractStatus,
    enabled: row.enabled,
  }));
}
