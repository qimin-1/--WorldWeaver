/**
 * Entering a region on behalf of a task (WH-SPEC-001 §10.3, §29.3 `POST /regions/{id}/enter`).
 *
 * Everything that decides whether an agent may be present in a region for a task lives here, so
 * the two callers that need it — the operator route and the agent's own `enter_region` tool —
 * cannot drift apart. `enterRegion` in `presence.ts` is the mechanism (capacity, session row,
 * event); this is the policy in front of it:
 *
 *  - the task must exist and not be finished;
 *  - the task must name this region among its allowed regions;
 *  - the agent is the task's current attempt unless the caller names one;
 *  - the capabilities requested must be inside the task's allowance;
 *  - the region's declared capability set narrows what the session actually grants.
 *
 * The session lifetime is resolved by the caller (defaults, configured ceilings) and passed in;
 * this module applies it but does not choose it.
 */

import { and, desc, eq } from 'drizzle-orm';

import { ProtocolError } from '@world-harness/protocol';
import { tables, type Tx } from '@world-harness/events';

import {
  enterRegion,
  type PresencePurpose,
  type PresenceSession,
  type RegionCapacity,
} from './presence.js';

export interface EnterRegionForTaskInput {
  readonly tenantId: string;
  readonly regionId: string;
  readonly taskId: string;
  /** Defaults to the agent of the task's current attempt. */
  readonly agentInstanceId?: string;
  readonly purpose?: PresencePurpose;
  /** Defaults to the task's whole allowance. */
  readonly requestedCapabilities?: readonly string[];
  readonly dataScope?: Record<string, unknown>;
  /** Region defaults as the caller resolved them; `session_ttl_seconds` here is ignored. */
  readonly capacity?: Partial<RegionCapacity>;
  readonly sessionTtlSeconds: number;
  readonly nowMs?: number;
}

const FINISHED = ['succeeded', 'failed', 'cancelled', 'partially_succeeded'];

export async function enterRegionForTask(
  tx: Tx,
  input: EnterRegionForTaskInput,
): Promise<PresenceSession> {
  const [task] = await tx
    .select()
    .from(tables.tasks)
    .where(and(eq(tables.tasks.tenantId, input.tenantId), eq(tables.tasks.id, input.taskId)))
    .limit(1);
  if (task === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', `task ${input.taskId} does not exist`);
  }
  if (FINISHED.includes(task.status)) {
    throw new ProtocolError('VALIDATION_FAILED', `task is already ${task.status}`);
  }

  const allowedRegions = Array.isArray(task.allowedRegions)
    ? (task.allowedRegions as string[])
    : [];
  if (allowedRegions.length > 0 && !allowedRegions.includes(input.regionId)) {
    throw new ProtocolError('PERMISSION_DENIED', 'the task is not allowed in this region', {
      details: { region_id: input.regionId, allowed_regions: allowedRegions },
    });
  }

  const [region] = await tx
    .select({ id: tables.regions.id })
    .from(tables.regions)
    .where(and(eq(tables.regions.tenantId, input.tenantId), eq(tables.regions.id, input.regionId)))
    .limit(1);
  if (region === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', `region ${input.regionId} does not exist`);
  }

  // The task pins an attempt; its agent is the natural principal. An explicit override is allowed
  // for an observer session, but it must still be an instance of this tenant.
  let agentInstanceId = input.agentInstanceId;
  if (agentInstanceId === undefined && task.currentAttemptId !== null) {
    const [attempt] = await tx
      .select({ agentInstanceId: tables.taskAttempts.agentInstanceId })
      .from(tables.taskAttempts)
      .where(
        and(
          eq(tables.taskAttempts.tenantId, input.tenantId),
          eq(tables.taskAttempts.id, task.currentAttemptId),
        ),
      )
      .limit(1);
    agentInstanceId = attempt?.agentInstanceId ?? undefined;
  }
  if (agentInstanceId === undefined || agentInstanceId.length === 0) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'agent_instance_id is required when the task has no assigned attempt',
    );
  }
  const [agent] = await tx
    .select({ id: tables.agentInstances.id })
    .from(tables.agentInstances)
    .where(
      and(
        eq(tables.agentInstances.tenantId, input.tenantId),
        eq(tables.agentInstances.id, agentInstanceId),
      ),
    )
    .limit(1);
  if (agent === undefined) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      `agent instance ${agentInstanceId} does not exist`,
    );
  }

  const taskCapabilities = Array.isArray(task.allowedCapabilities)
    ? (task.allowedCapabilities as string[])
    : [];
  const requested = input.requestedCapabilities ?? taskCapabilities;
  if (requested.length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'the task allows no capabilities');
  }
  const outsideTask = requested.filter(
    (capability) => taskCapabilities.length > 0 && !taskCapabilities.includes(capability),
  );
  if (outsideTask.length > 0) {
    throw new ProtocolError(
      'PERMISSION_DENIED',
      'requested capabilities are outside the task allowance',
      { details: { outside_task: outsideTask } },
    );
  }

  // A deployed region version is the declared capability set. Regions that predate a deployment
  // fall back to the task allowance rather than inventing capabilities.
  const [version] = await tx
    .select({ bundle: tables.regionVersions.bundle })
    .from(tables.regionVersions)
    .where(
      and(
        eq(tables.regionVersions.tenantId, input.tenantId),
        eq(tables.regionVersions.regionId, input.regionId),
      ),
    )
    .orderBy(desc(tables.regionVersions.versionNo))
    .limit(1);
  const bundleCapabilities =
    version !== undefined &&
    version.bundle !== null &&
    typeof version.bundle === 'object' &&
    Array.isArray((version.bundle as { capabilities?: unknown }).capabilities)
      ? (version.bundle as { capabilities: string[] }).capabilities
      : [];
  const regionCapabilities = bundleCapabilities.length > 0 ? bundleCapabilities : taskCapabilities;

  const [policy] = await tx
    .select({ currentVersion: tables.policies.currentVersion })
    .from(tables.policies)
    .where(eq(tables.policies.tenantId, input.tenantId))
    .orderBy(desc(tables.policies.currentVersion))
    .limit(1);

  const nowMs = input.nowMs ?? Date.now();
  return enterRegion(tx, {
    tenantId: input.tenantId,
    regionId: input.regionId,
    agentInstanceId,
    taskId: input.taskId,
    purpose: input.purpose ?? 'worker',
    requestedCapabilities: requested,
    regionCapabilities,
    dataScope: input.dataScope ?? {},
    ...(input.capacity === undefined ? {} : { capacity: input.capacity }),
    policyVersion: policy?.currentVersion ?? 1,
    taskDeadlineMs: nowMs + input.sessionTtlSeconds * 1000,
    nowMs,
  });
}
