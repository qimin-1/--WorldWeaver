/**
 * Model-profile binding for an agent instance (WH-SPEC-001 §8.1, §9.2; acceptance AG-01).
 *
 * Identity and engine are separate on purpose (§3.2):
 *
 *  - the **definition version** (pinned on the instance) says who the agent is and carries the
 *    `model_policy.profile_ref` it was published with;
 *  - the **active model profile** says which engine serves it *now*.
 *
 * Switching the profile therefore writes an event, not a new definition version. The instance id
 * and its pinned definition version do not change; the next model call resolves the profile and
 * routes through it. Because the binding is the latest `agent.profile_switched` event, the switch
 * is durable, auditable, and replayable in the order it happened.
 *
 * The switch is refused mid-tool: a profile swap between issuing a call and reading its result
 * would leave one step half-routed, which is a debugging nightmare and can change the tool-call
 * semantics of an in-flight step.
 */

import { and, desc, eq } from 'drizzle-orm';

import { AGENT_EVENTS, ProtocolError, newId } from '@world-harness/protocol';
import { EventStore, tables, type Db, type Tx } from '@world-harness/events';

import type { AgentStatus } from './definition.js';

/** What a profile row exposes to the runtime (never provider credentials — those stay in the vault). */
export interface ModelProfileView {
  readonly id: string;
  readonly slug: string;
  readonly displayName: string;
  readonly maxSensitivity: string;
  readonly config: Record<string, unknown>;
}

/** The primary model a profile routes to. */
export interface ProfileModel {
  readonly providerSlug: string;
  readonly model: string;
}

export async function readModelProfile(
  db: Db | Tx,
  tenantId: string,
  slug: string,
): Promise<ModelProfileView> {
  const [row] = await db
    .select({
      id: tables.modelProfiles.id,
      slug: tables.modelProfiles.slug,
      displayName: tables.modelProfiles.displayName,
      maxSensitivity: tables.modelProfiles.maxSensitivity,
      config: tables.modelProfiles.config,
    })
    .from(tables.modelProfiles)
    .where(and(eq(tables.modelProfiles.tenantId, tenantId), eq(tables.modelProfiles.slug, slug)));

  if (row === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', `model profile ${slug} does not exist`);
  }
  return {
    id: row.id,
    slug: row.slug,
    displayName: row.displayName,
    maxSensitivity: row.maxSensitivity,
    config: (row.config ?? {}) as Record<string, unknown>,
  };
}

/**
 * Extract the primary model from a profile's config.
 *
 * The config shape is `{ "primary": { "provider_slug": "...", "model": "..." } }`. Anything else
 * is refused rather than guessed: a profile that cannot name its engine cannot serve a call.
 */
export function profileModel(profile: ModelProfileView): ProfileModel {
  const primary = profile.config['primary'];
  if (primary === null || typeof primary !== 'object') {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      `model profile ${profile.slug} has no primary model`,
    );
  }
  const record = primary as Record<string, unknown>;
  const providerSlug = record['provider_slug'];
  const model = record['model'];
  if (typeof providerSlug !== 'string' || providerSlug.length === 0) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      `model profile ${profile.slug} has no primary provider_slug`,
    );
  }
  if (typeof model !== 'string' || model.length === 0) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      `model profile ${profile.slug} has no primary model name`,
    );
  }
  return { providerSlug, model };
}

export interface ActiveProfile {
  readonly instanceId: string;
  readonly profileSlug: string;
  /** `switch` means an operator rebound it; `definition` means the published default. */
  readonly source: 'switch' | 'definition';
  readonly changedAt: string | null;
}

async function loadInstanceProfileContext(
  tx: Db | Tx,
  tenantId: string,
  instanceId: string,
): Promise<{
  status: AgentStatus;
  agentDefinitionId: string;
  definitionVersion: number;
}> {
  const [instance] = await tx
    .select({
      status: tables.agentInstances.status,
      agentDefinitionId: tables.agentInstances.agentDefinitionId,
      definitionVersion: tables.agentInstances.definitionVersion,
    })
    .from(tables.agentInstances)
    .where(
      and(eq(tables.agentInstances.tenantId, tenantId), eq(tables.agentInstances.id, instanceId)),
    );

  if (instance === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', `agent instance ${instanceId} does not exist`);
  }
  return {
    status: instance.status as AgentStatus,
    agentDefinitionId: instance.agentDefinitionId,
    definitionVersion: instance.definitionVersion,
  };
}

/** The profile_ref from the definition version the instance pinned. */
async function definitionProfileRef(
  tx: Db | Tx,
  tenantId: string,
  agentDefinitionId: string,
  definitionVersion: number,
): Promise<string> {
  const [row] = await tx
    .select({ definition: tables.agentDefinitionVersions.definition })
    .from(tables.agentDefinitionVersions)
    .where(
      and(
        eq(tables.agentDefinitionVersions.tenantId, tenantId),
        eq(tables.agentDefinitionVersions.agentDefinitionId, agentDefinitionId),
        eq(tables.agentDefinitionVersions.versionNo, definitionVersion),
      ),
    );

  if (row === undefined) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'the instance pins a definition version that is gone',
    );
  }

  const definition = row.definition as { model_policy?: { profile_ref?: unknown } };
  const ref = definition.model_policy?.profile_ref;
  if (typeof ref !== 'string' || ref.length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'the definition has no model_policy.profile_ref');
  }
  return ref;
}

/**
 * Which profile serves this instance now.
 *
 * Read order is explicit: the latest switch wins, otherwise the pinned definition's
 * `model_policy.profile_ref`. The latest switch is found by aggregate sequence, so the answer does
 * not depend on wall-clock timestamps that two events could share.
 */
export async function activeModelProfile(
  tx: Db | Tx,
  tenantId: string,
  instanceId: string,
): Promise<ActiveProfile> {
  const context = await loadInstanceProfileContext(tx, tenantId, instanceId);
  const fallback = await definitionProfileRef(
    tx,
    tenantId,
    context.agentDefinitionId,
    context.definitionVersion,
  );

  const [latest] = await tx
    .select({ data: tables.events.data, occurredAt: tables.events.occurredAt })
    .from(tables.events)
    .where(
      and(
        eq(tables.events.tenantId, tenantId),
        eq(tables.events.eventType, AGENT_EVENTS.profileSwitched),
        eq(tables.events.aggregateType, 'agent_instance'),
        eq(tables.events.aggregateId, instanceId),
      ),
    )
    .orderBy(desc(tables.events.sequence))
    .limit(1);

  if (latest === undefined) {
    return { instanceId, profileSlug: fallback, source: 'definition', changedAt: null };
  }

  const data = latest.data as { to_profile?: unknown };
  const slug = typeof data.to_profile === 'string' ? data.to_profile : fallback;
  return {
    instanceId,
    profileSlug: slug,
    source: 'switch',
    changedAt: latest.occurredAt.toISOString(),
  };
}

export interface SwitchProfileInput {
  readonly tenantId: string;
  readonly instanceId: string;
  readonly profileSlug: string;
  readonly operatorId: string;
  readonly reason: string;
  readonly nowMs: number;
}

export interface SwitchProfileResult {
  readonly instanceId: string;
  readonly fromProfile: string;
  readonly profileSlug: string;
  /** False when the instance was already on this profile — no event is written. */
  readonly changed: boolean;
}

const TERMINAL_STATUSES: readonly AgentStatus[] = ['terminated', 'archived'];
const IN_FLIGHT_STATUSES: readonly AgentStatus[] = ['executing', 'waiting_tool', 'verifying'];

export async function switchModelProfile(
  tx: Tx,
  input: SwitchProfileInput,
): Promise<SwitchProfileResult> {
  if (input.reason.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'a profile switch must record a reason');
  }

  // The profile must exist before anything is written: binding an instance to a slug that cannot
  // serve a call would turn the next request into a mysterious failure.
  await readModelProfile(tx, input.tenantId, input.profileSlug);

  const context = await loadInstanceProfileContext(tx, input.tenantId, input.instanceId);
  if (TERMINAL_STATUSES.includes(context.status)) {
    throw new ProtocolError('VALIDATION_FAILED', `instance is ${context.status}`, {
      details: { status: context.status },
    });
  }
  if (IN_FLIGHT_STATUSES.includes(context.status)) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'cannot switch profiles while a step is in flight; finish or pause it first',
      { details: { status: context.status } },
    );
  }

  const current = await activeModelProfile(tx, input.tenantId, input.instanceId);
  if (current.profileSlug === input.profileSlug) {
    return {
      instanceId: input.instanceId,
      fromProfile: current.profileSlug,
      profileSlug: input.profileSlug,
      changed: false,
    };
  }

  const store = new EventStore(tx);
  await store.append(
    {
      tenant_id: input.tenantId,
      occurred_at: new Date(input.nowMs).toISOString(),
      received_at: new Date(input.nowMs).toISOString(),
      source: { kind: 'user', id: input.operatorId },
      subject: { kind: 'agent_instance', id: input.instanceId },
      agent_instance_id: input.instanceId,
      principal_id: input.operatorId,
      sensitivity: 'internal',
      event_type: AGENT_EVENTS.profileSwitched,
      data: {
        from_profile: current.profileSlug,
        to_profile: input.profileSlug,
        from_source: current.source,
        reason: input.reason,
        operator_id: input.operatorId,
        // The identity is explicitly untouched; recording it makes the claim checkable.
        definition_version: context.definitionVersion,
      },
    },
    newId(),
  );

  return {
    instanceId: input.instanceId,
    fromProfile: current.profileSlug,
    profileSlug: input.profileSlug,
    changed: true,
  };
}
