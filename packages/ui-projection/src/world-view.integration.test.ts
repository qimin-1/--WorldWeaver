/**
 * World projection tests against real PostgreSQL (§31.3, §24).
 *
 * Stage-7 gate coverage: the projection carries an as-of marker, permissions are enforced in the
 * payload, stale agents are marked rather than shown as running, and the distinct negative states
 * (blocked/failed/result_unknown) never collapse into one another.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { Pool } from 'pg';

import { newId } from '@world-harness/protocol';
import { cleanTenant, createDb, tables, type Db } from '@world-harness/events';

import { activityFor, buildWorldView, redactPreview } from './world-view.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

describe('activity mapping (§24.4)', () => {
  it('keeps the distinct negative states apart', () => {
    expect(activityFor('blocked')).toBe('blocked');
    expect(activityFor('failed')).toBe('failed');
    expect(activityFor('paused')).toBe('paused');
    // The spec forbids showing an unknown outcome as a plain failure.
    expect(activityFor('result_unknown')).toBe('idle');
  });

  it('maps working states to their display activity', () => {
    expect(activityFor('reasoning')).toBe('reasoning');
    expect(activityFor('waiting_tool')).toBe('waiting_tool');
    expect(activityFor('executing')).toBe('executing');
    expect(activityFor('waiting_approval')).toBe('waiting_approval');
    expect(activityFor('verifying')).toBe('verifying');
  });

  it('maps dormant states to sleeping', () => {
    expect(activityFor('sleeping')).toBe('sleeping');
    expect(activityFor('draft')).toBe('sleeping');
  });
});

describe('preview redaction (§24.2, §43.8)', () => {
  const preview = { phone: '13800000000', amount: 50, note: 'overdue' };

  it('passes a cleared preview through unchanged', () => {
    expect(redactPreview(preview, 'sensitive', 3)).toEqual(preview);
  });

  it('masks values for a viewer below the clearance', () => {
    const masked = redactPreview(preview, 'internal', 3);
    expect(masked['phone']).not.toBe('13800000000');
    expect(masked['amount']).toBe('<masked>');
    expect(String(masked['phone'])).toContain('****');
  });

  it('masks short values entirely rather than revealing them', () => {
    expect(redactPreview({ code: 'ab' }, 'internal', 3)['code']).toBe('****');
  });
});

describe.skipIf(!hasTestDatabase)('world view (§24)', () => {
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

  async function seed() {
    const regionId = newId();
    const definitionId = newId();
    const instanceId = newId();
    const taskId = newId();

    await db.insert(tables.regions).values({
      id: regionId,
      tenantId,
      slug: `region-${regionId.slice(0, 8)}`,
      displayName: 'Coding Workspace',
      kind: 'service',
      desiredState: 'active',
      actualState: 'active',
      currentVersion: 1,
      health: 'healthy',
    });

    await db.insert(tables.agentDefinitions).values({
      id: definitionId,
      tenantId,
      slug: `agent-${definitionId.slice(0, 8)}`,
      displayName: 'Worker One',
      role: 'worker',
      status: 'active',
      currentVersion: 1,
    });

    await db.insert(tables.agentInstances).values({
      id: instanceId,
      tenantId,
      agentDefinitionId: definitionId,
      definitionVersion: 1,
      status: 'executing',
      currentTaskId: taskId,
      currentRegionId: regionId,
      lastProgressAt: new Date(),
      currentStep: 'running tests',
    });

    await db.insert(tables.tasks).values({
      id: taskId,
      tenantId,
      title: 'Add the health endpoint',
      goal: 'goal',
      createdBy: 'user-1',
      spec: {},
      status: 'running',
      priority: 1,
      currentAttemptId: null,
    });

    await db.insert(tables.presenceSessions).values({
      id: newId(),
      tenantId,
      agentInstanceId: instanceId,
      taskId,
      regionId,
      purpose: 'worker',
      status: 'active',
      allowedCapabilities: ['code.task.execute.v1'],
      dataScope: {},
      policyVersion: 1,
      expiresAt: new Date(Date.now() + 600_000),
    });

    return { regionId, instanceId, taskId };
  }

  it('builds a snapshot with counts, agents and their activity', async () => {
    const { regionId, instanceId, taskId } = await seed();

    const view = await buildWorldView(db, {
      tenantId,
      viewerPrincipalId: 'user-1',
      maxSensitivity: 'internal',
    });

    expect(view.projection_version).toBe(1);
    expect(view.generated_at).toBeTruthy();
    expect(view.world.regions).toHaveLength(1);
    expect(view.world.regions[0]!.region_id).toBe(regionId);
    expect(view.world.regions[0]!.worker_count).toBe(1);
    expect(view.world.regions[0]!.running_tasks).toBe(1);

    const agent = view.world.agents.find((item) => item.agent_instance_id === instanceId);
    expect(agent?.activity).toBe('executing');
    expect(agent?.task_id).toBe(taskId);
    expect(agent?.possibly_stalled).toBe(false);

    expect(view.world.counts.running_tasks).toBe(1);
  });

  it('moves an agent between regions and stops drawing the old presence link', async () => {
    const { regionId, instanceId } = await seed();

    // A second region the agent is entering: the presence session is there while the instance's
    // current region is still the old one — that is the "in transit" moment the map draws.
    const destinationId = newId();
    await db.insert(tables.regions).values({
      id: destinationId,
      tenantId,
      slug: `region-${destinationId.slice(-8)}`,
      displayName: 'News Desk',
      kind: 'service',
      desiredState: 'active',
      actualState: 'active',
      currentVersion: 1,
      health: 'healthy',
    });
    await db
      .update(tables.presenceSessions)
      .set({ regionId: destinationId })
      .where(
        and(
          eq(tables.presenceSessions.tenantId, tenantId),
          eq(tables.presenceSessions.agentInstanceId, instanceId),
        ),
      );

    const inTransit = await buildWorldView(db, {
      tenantId,
      viewerPrincipalId: 'user-1',
      maxSensitivity: 'internal',
    });

    const agent = inTransit.world.agents.find((item) => item.agent_instance_id === instanceId);
    expect(agent?.region_id).toBe(regionId);
    expect(inTransit.world.links).toEqual([
      { from_region_id: regionId, to_region_id: destinationId, kind: 'presence' },
    ]);

    // Arrival: the instance now reports the destination, so the link would be a zero-length
    // curve and is not drawn; the worker count moved with the agent.
    await db
      .update(tables.agentInstances)
      .set({ currentRegionId: destinationId })
      .where(eq(tables.agentInstances.id, instanceId));

    const arrived = await buildWorldView(db, {
      tenantId,
      viewerPrincipalId: 'user-1',
      maxSensitivity: 'internal',
    });

    expect(
      arrived.world.agents.find((item) => item.agent_instance_id === instanceId)?.region_id,
    ).toBe(destinationId);
    expect(arrived.world.links).toEqual([]);
    expect(
      arrived.world.regions.find((region) => region.region_id === regionId)?.worker_count,
    ).toBe(0);
    expect(
      arrived.world.regions.find((region) => region.region_id === destinationId)?.worker_count,
    ).toBe(1);
  });

  it('carries the event sequence so a client can detect staleness (§24.2)', async () => {
    await seed();
    const view = await buildWorldView(db, {
      tenantId,
      viewerPrincipalId: 'user-1',
      maxSensitivity: 'internal',
    });
    // No events yet: the marker is 0 rather than absent, which is the meaningful "nothing seen".
    expect(view.as_of_sequence).toBeGreaterThanOrEqual(0);
  });

  it('marks an agent as possibly stalled when progress is old (§26.4)', async () => {
    const { instanceId } = await seed();
    const old = new Date(Date.now() - 10 * 60_000);
    await db
      .update(tables.agentInstances)
      .set({ lastProgressAt: old, status: 'reasoning' })
      .where(eq(tables.agentInstances.id, instanceId));

    const view = await buildWorldView(db, {
      tenantId,
      viewerPrincipalId: 'user-1',
      maxSensitivity: 'internal',
    });
    const agent = view.world.agents.find((item) => item.agent_instance_id === instanceId);
    expect(agent?.possibly_stalled).toBe(true);
  });

  it('reports the global stop state to the viewer', async () => {
    await seed();
    await db.insert(tables.globalControls).values({
      tenantId,
      stopped: true,
      stoppedAt: new Date(),
      stoppedBy: 'user-1',
      reason: 'testing',
    });

    const view = await buildWorldView(db, {
      tenantId,
      viewerPrincipalId: 'user-1',
      maxSensitivity: 'internal',
    });
    expect(view.permissions.is_stopped).toBe(true);
  });

  it('does not leak a sensitive approval preview to a low-clearance viewer', async () => {
    const { taskId } = await seed();
    await db.insert(tables.approvals).values({
      id: newId(),
      tenantId,
      taskId,
      taskAttemptId: 'attempt-1',
      capabilityName: 'payment.recharge.execute.v1',
      risk: 'R3',
      proposalHash: 'sha256:abc',
      preview: { phone: '13800000000', amount: 50 },
      policyVersion: 1,
      status: 'awaiting_user',
      requestedBy: 'agent-1',
      expiresAt: new Date(Date.now() + 600_000),
    });

    const masked = await buildWorldView(db, {
      tenantId,
      viewerPrincipalId: 'user-1',
      maxSensitivity: 'internal',
    });
    expect(masked.permissions.can_view_sensitive_details).toBe(false);
    expect(masked.world.approvals).toHaveLength(1);
    expect(masked.world.approvals[0]!.preview['phone']).not.toBe('13800000000');

    const cleared = await buildWorldView(db, {
      tenantId,
      viewerPrincipalId: 'user-1',
      maxSensitivity: 'sensitive',
    });
    expect(cleared.permissions.can_view_sensitive_details).toBe(true);
    expect(cleared.world.approvals[0]!.preview['phone']).toBe('13800000000');
  });

  it('counts result_unknown separately so it is never shown as a failure', async () => {
    const { taskId } = await seed();
    await db
      .update(tables.tasks)
      .set({ status: 'result_unknown' })
      .where(eq(tables.tasks.id, taskId));

    const view = await buildWorldView(db, {
      tenantId,
      viewerPrincipalId: 'user-1',
      maxSensitivity: 'internal',
    });
    expect(view.world.counts.result_unknown).toBe(1);
    expect(view.world.tasks.find((task) => task.task_id === taskId)?.status).toBe('result_unknown');
  });

  it('stops listing an approval once it is decided (§29.3)', async () => {
    const { taskId } = await seed();
    const approvalId = newId();
    await db.insert(tables.approvals).values({
      id: approvalId,
      tenantId,
      taskId,
      taskAttemptId: 'attempt-1',
      capabilityName: 'server.service.restart.v1',
      risk: 'R3',
      proposalHash: 'sha256:abc',
      preview: { unit: 'nginx' },
      policyVersion: 1,
      status: 'awaiting_user',
      requestedBy: 'agent-1',
      expiresAt: new Date(Date.now() + 600_000),
    });

    const waiting = await buildWorldView(db, {
      tenantId,
      viewerPrincipalId: 'user-1',
      maxSensitivity: 'internal',
    });
    expect(waiting.world.counts.pending_approvals).toBe(1);

    await db
      .update(tables.approvals)
      .set({ status: 'approved' })
      .where(eq(tables.approvals.id, approvalId));

    const decided = await buildWorldView(db, {
      tenantId,
      viewerPrincipalId: 'user-1',
      maxSensitivity: 'internal',
    });
    // Approved is decided: it belongs to execution, not to the list of things awaiting a human.
    expect(decided.world.approvals).toHaveLength(0);
    expect(decided.world.counts.pending_approvals).toBe(0);
  });

  it('attributes a pending approval to the region holding its task (§37.8)', async () => {
    const { taskId, regionId } = await seed();
    await db.insert(tables.approvals).values({
      id: newId(),
      tenantId,
      taskId,
      taskAttemptId: 'attempt-1',
      capabilityName: 'server.service.restart.v1',
      risk: 'R3',
      proposalHash: 'sha256:abc',
      preview: { unit: 'nginx' },
      policyVersion: 1,
      status: 'awaiting_user',
      requestedBy: 'agent-1',
      expiresAt: new Date(Date.now() + 600_000),
    });

    const view = await buildWorldView(db, {
      tenantId,
      viewerPrincipalId: 'user-1',
      maxSensitivity: 'internal',
    });
    expect(
      view.world.regions.find((region) => region.region_id === regionId)?.pending_approvals,
    ).toBe(1);
  });

  it('scopes everything to the tenant', async () => {
    await seed();
    const other = await buildWorldView(db, {
      tenantId: `t-${newId()}`,
      viewerPrincipalId: 'user-1',
      maxSensitivity: 'internal',
    });
    expect(other.world.regions).toHaveLength(0);
    expect(other.world.agents).toHaveLength(0);
  });

  it('does not draw a presence link inside the agent’s own region (§25.1)', async () => {
    const { regionId } = await seed();

    const sameRegion = await buildWorldView(db, {
      tenantId,
      viewerPrincipalId: 'user-1',
      maxSensitivity: 'internal',
    });
    // The seeded session sits in the agent's own region; a self-link would render as a stray mark.
    expect(sameRegion.world.links).toHaveLength(0);

    // A session in a different region is movement, and must be drawn exactly once.
    const secondRegionId = newId();
    await db.insert(tables.regions).values({
      id: secondRegionId,
      tenantId,
      // Full id, not the first 8 characters: two UUIDv7 values minted in the same millisecond
      // share their timestamp prefix and would collide on the slug.
      slug: `region-${secondRegionId}`,
      displayName: 'Server Room',
      kind: 'service',
      desiredState: 'active',
      actualState: 'active',
      currentVersion: 1,
      health: 'degraded',
    });
    await db
      .update(tables.presenceSessions)
      .set({ regionId: secondRegionId })
      .where(eq(tables.presenceSessions.regionId, regionId));

    const moved = await buildWorldView(db, {
      tenantId,
      viewerPrincipalId: 'user-1',
      maxSensitivity: 'internal',
    });
    expect(moved.world.links).toEqual([
      { from_region_id: regionId, to_region_id: secondRegionId, kind: 'presence' },
    ]);
  });
});
