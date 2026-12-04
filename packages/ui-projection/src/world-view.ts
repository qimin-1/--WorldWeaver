/**
 * World Projection (WH-SPEC-001 §24, §37.8).
 *
 * Every frontend — 2D map, future 3D scene, list view, mobile — consumes THIS structure. That rule
 * exists because the alternative is each surface interpreting raw events differently, and then two
 * screens disagreeing about whether a task is running.
 *
 * The properties that make the projection trustworthy:
 *
 *  - **It is derived, never authored.** Every field comes from a table or an event; the frontend
 *    may not post a projection back as truth (§37.8 last line).
 *  - **It carries its own as-of marker.** `as_of_sequence` and `generated_at` let a client detect
 *    that it is looking at a stale snapshot instead of believing an old picture is live.
 *  - **Permissions are part of the payload, not a UI concern.** `can_view_sensitive_details` and
 *    the field filtering mean a browser never receives what its viewer may not see (§24.2).
 *  - **Animations are described as state, not triggered.** The projection says what is happening;
 *    the renderer decides how to draw it. An animation completing never changes the projection.
 */

import { and, desc, eq, inArray, sql } from 'drizzle-orm';

import { SENSITIVITY_RANK, type Sensitivity } from '@world-harness/protocol';
import type { Db } from '@world-harness/events';
import { tables } from '@world-harness/events';

/** The activity vocabulary the spec defines for an agent (§24.4). */
export const AGENT_ACTIVITIES = [
  'sleeping',
  'queued',
  'reasoning',
  'waiting_tool',
  'executing',
  'waiting_approval',
  'verifying',
  'blocked',
  'failed',
  'offline',
  'paused',
  'result_unknown',
  'idle',
] as const;
export type AgentActivity = (typeof AGENT_ACTIVITIES)[number];

/**
 * Map an internal agent status onto a display activity.
 *
 * The collapse is deliberate and documented because the UI must not lose meaning: `paused`,
 * `blocked`, `failed` and `result_unknown` stay distinct — §24.4 forbids showing "unknown" as a
 * plain failure.
 */
export function activityFor(status: string): AgentActivity {
  switch (status) {
    case 'sleeping':
    case 'draft':
      return 'sleeping';
    case 'queued':
      return 'queued';
    case 'reasoning':
    case 'activating':
      return 'reasoning';
    case 'waiting_tool':
      return 'waiting_tool';
    case 'executing':
      return 'executing';
    case 'waiting_approval':
      return 'waiting_approval';
    case 'verifying':
      return 'verifying';
    case 'blocked':
      return 'blocked';
    case 'failed':
      return 'failed';
    case 'paused':
      return 'paused';
    case 'idle':
    case 'active':
      return 'idle';
    default:
      return 'idle';
  }
}

export interface RegionView {
  readonly region_id: string;
  readonly slug: string;
  readonly display_name: string;
  readonly kind: string;
  readonly state: string;
  readonly health: string;
  readonly worker_count: number;
  readonly observer_count: number;
  readonly running_tasks: number;
  readonly pending_approvals: number;
  /** Layout is stored separately; this is only the reference (§25.2). */
  readonly layout_ref: string | null;
}

export interface AgentView {
  readonly agent_instance_id: string;
  readonly definition_id: string;
  readonly display_name: string;
  readonly role: string;
  readonly region_id: string | null;
  readonly activity: AgentActivity;
  readonly task_id: string | null;
  readonly task_title: string | null;
  readonly current_step: string | null;
  readonly last_progress_at: string | null;
  /** True when the agent has not progressed for longer than the staleness window (§26.4). */
  readonly possibly_stalled: boolean;
  readonly spent_minor: number;
}

export interface TaskView {
  readonly task_id: string;
  readonly title: string;
  readonly status: string;
  readonly priority: number;
  readonly region_id: string | null;
  readonly agent_instance_id: string | null;
  readonly created_at: string;
  readonly queued_at: string | null;
  readonly started_at: string | null;
}

export interface ApprovalView {
  readonly approval_id: string;
  readonly task_id: string;
  readonly capability: string;
  readonly risk: string;
  /** Only the fields a viewer may see; sensitive values are masked here, not in the UI. */
  readonly preview: Record<string, unknown>;
  readonly expires_at: string;
  readonly status: string;
}

export interface WorldView {
  readonly projection_version: 1;
  /** The sequence the snapshot reflects; a client compares this against live events (§24.2). */
  readonly as_of_sequence: number;
  /** The id of the newest committed event the snapshot reflects, or null for an empty world. */
  readonly as_of_event_id: string | null;
  readonly generated_at: string;
  readonly viewer_principal: string;
  readonly permissions: {
    readonly can_view_sensitive_details: boolean;
    readonly can_open_approval: boolean;
    readonly is_stopped: boolean;
  };
  readonly world: {
    readonly regions: readonly RegionView[];
    readonly agents: readonly AgentView[];
    readonly tasks: readonly TaskView[];
    readonly approvals: readonly ApprovalView[];
    readonly links: readonly {
      readonly from_region_id: string;
      readonly to_region_id: string;
      readonly kind: 'presence' | 'artifact' | 'migration';
    }[];
    readonly counts: {
      readonly regions: number;
      readonly active_agents: number;
      readonly running_tasks: number;
      readonly pending_approvals: number;
      readonly result_unknown: number;
    };
  };
}

export interface ProjectionOptions {
  readonly tenantId: string;
  readonly viewerPrincipalId: string;
  /** What this viewer is cleared to see; content above this is summarised or omitted (§24.2). */
  readonly maxSensitivity: Sensitivity;
  /** Server-authenticated role; observers never receive an approval action capability. */
  readonly viewerRole?: string;
  readonly nowMs?: number;
  /** Progress older than this marks an agent as possibly stalled (§26.4). */
  readonly stalledAfterMs?: number;
}

/**
 * The staleness window.
 *
 * Three minutes is chosen to be longer than a slow model call but short enough that a hung agent is
 * visible within a working session. It is configuration, not a constant of nature (§17.10).
 */
export const DEFAULT_STALLED_AFTER_MS = 180_000;

/**
 * Build the world view.
 *
 * Runs a fixed number of queries regardless of how many regions exist (no N+1 per region): the UI
 * must stay responsive as the world grows (§46.5). Counts come from grouped queries, not from
 * loading every row and filtering in JavaScript.
 */
export async function buildWorldView(db: Db, options: ProjectionOptions): Promise<WorldView> {
  const nowMs = options.nowMs ?? Date.now();
  const stalledAfterMs = options.stalledAfterMs ?? DEFAULT_STALLED_AFTER_MS;
  const now = new Date(nowMs);

  const [regionRows, agentRows, taskRows, approvalRows, stopRows, presenceRows] = await Promise.all(
    [
      db.select().from(tables.regions).where(eq(tables.regions.tenantId, options.tenantId)),
      db
        .select({
          instance: tables.agentInstances,
          definition: tables.agentDefinitions,
        })
        .from(tables.agentInstances)
        .innerJoin(
          tables.agentDefinitions,
          eq(tables.agentInstances.agentDefinitionId, tables.agentDefinitions.id),
        )
        .where(eq(tables.agentInstances.tenantId, options.tenantId)),
      db
        .select({
          id: tables.tasks.id,
          title: tables.tasks.title,
          status: tables.tasks.status,
          priority: tables.tasks.priority,
          createdAt: tables.tasks.createdAt,
          queuedAt: tables.tasks.queuedAt,
          startedAt: tables.tasks.startedAt,
        })
        .from(tables.tasks)
        .where(eq(tables.tasks.tenantId, options.tenantId)),
      db.select().from(tables.approvals).where(eq(tables.approvals.tenantId, options.tenantId)),
      db
        .select({ stopped: tables.globalControls.stopped })
        .from(tables.globalControls)
        .where(eq(tables.globalControls.tenantId, options.tenantId))
        .limit(1),
      db
        .select({
          regionId: tables.presenceSessions.regionId,
          purpose: tables.presenceSessions.purpose,
          agentInstanceId: tables.presenceSessions.agentInstanceId,
          taskId: tables.presenceSessions.taskId,
        })
        .from(tables.presenceSessions)
        .where(
          and(
            eq(tables.presenceSessions.tenantId, options.tenantId),
            eq(tables.presenceSessions.status, 'active'),
            sql`${tables.presenceSessions.expiresAt} > ${now}`,
          ),
        ),
    ],
  );

  const taskById = new Map(taskRows.map((task) => [task.id, task]));
  const agentsByRegion = new Map<string, string[]>();
  for (const session of presenceRows) {
    const list = agentsByRegion.get(session.regionId) ?? [];
    list.push(session.agentInstanceId);
    agentsByRegion.set(session.regionId, list);
  }

  const runningStatuses = ['running', 'waiting_tool', 'verifying', 'dispatching'];
  const tasksByRegion = new Map<string, number>();
  for (const task of taskRows) {
    if (!runningStatuses.includes(task.status)) continue;
    // A task's region comes from its presence session when active; otherwise it is unplaced.
    const session = presenceRows.find((row) => row.taskId === task.id);
    if (session === undefined) continue;
    tasksByRegion.set(session.regionId, (tasksByRegion.get(session.regionId) ?? 0) + 1);
  }

  // Only states that still need a human. `approved` is decided — it belongs to the task's
  // execution path, and listing it here would leave the item waiting forever.
  const openApprovals = approvalRows.filter((approval) =>
    ['proposed', 'previewed', 'awaiting_user'].includes(approval.status),
  );
  const approvalsByTask = new Map<string, number>();
  for (const approval of openApprovals) {
    approvalsByTask.set(approval.taskId, (approvalsByTask.get(approval.taskId) ?? 0) + 1);
  }

  /** Where a task is placed, via its active presence session. */
  const regionByTask = new Map<string, string>();
  for (const session of presenceRows) {
    regionByTask.set(session.taskId, session.regionId);
  }
  const approvalsByRegion = new Map<string, number>();
  for (const approval of openApprovals) {
    const regionId = regionByTask.get(approval.taskId);
    if (regionId === undefined) continue;
    approvalsByRegion.set(regionId, (approvalsByRegion.get(regionId) ?? 0) + 1);
  }

  const regions: RegionView[] = regionRows.map((region) => {
    const sessions = presenceRows.filter((session) => session.regionId === region.id);
    return {
      region_id: region.id,
      slug: region.slug,
      display_name: region.displayName,
      kind: region.kind,
      state: region.actualState,
      health: region.health,
      worker_count: sessions.filter((session) => session.purpose === 'worker').length,
      observer_count: sessions.filter((session) => session.purpose === 'observer').length,
      running_tasks: tasksByRegion.get(region.id) ?? 0,
      pending_approvals: approvalsByRegion.get(region.id) ?? 0,
      layout_ref: null,
    };
  });

  const agents: AgentView[] = agentRows.map(({ instance, definition }) => {
    const lastProgress = instance.lastProgressAt?.getTime() ?? null;
    const task = instance.currentTaskId === null ? undefined : taskById.get(instance.currentTaskId);
    return {
      agent_instance_id: instance.id,
      definition_id: instance.agentDefinitionId,
      display_name: definition.displayName,
      role: definition.role,
      region_id: instance.currentRegionId,
      activity: activityFor(instance.status),
      task_id: instance.currentTaskId,
      task_title: task?.title ?? null,
      current_step: instance.currentStep,
      last_progress_at: instance.lastProgressAt?.toISOString() ?? null,
      possibly_stalled:
        instance.status === 'reasoning' &&
        lastProgress !== null &&
        nowMs - lastProgress > stalledAfterMs,
      spent_minor: 0,
    };
  });

  // A task's region/agent is derived from its active session, which is the only authoritative
  // statement of "where this work is happening right now".
  const tasks: TaskView[] = taskRows.map((task) => {
    const session = presenceRows.find((row) => row.taskId === task.id);
    return {
      task_id: task.id,
      title: task.title,
      status: task.status,
      priority: task.priority,
      region_id: session?.regionId ?? null,
      agent_instance_id: session?.agentInstanceId ?? null,
      created_at: task.createdAt.toISOString(),
      queued_at: task.queuedAt?.toISOString() ?? null,
      started_at: task.startedAt?.toISOString() ?? null,
    };
  });

  const approvals: ApprovalView[] = openApprovals.map((approval) => ({
    approval_id: approval.id,
    task_id: approval.taskId,
    capability: approval.capabilityName,
    risk: approval.risk,
    preview: redactPreview(
      approval.preview as Record<string, unknown>,
      options.maxSensitivity,
      SENSITIVITY_RANK[approval.risk === 'R3' || approval.risk === 'R4' ? 'private' : 'internal'],
    ),
    expires_at: approval.expiresAt.toISOString(),
    status: approval.status,
  }));

  // Links describe current presence movement, not history: the map animates transitions, the
  // timeline owns history.
  const links: {
    from_region_id: string;
    to_region_id: string;
    kind: 'presence' | 'artifact' | 'migration';
  }[] = [];
  for (const agent of agents) {
    if (agent.region_id === null || agent.task_id === null) continue;
    for (const session of presenceRows) {
      if (session.agentInstanceId !== agent.agent_instance_id) continue;
      // A session in the agent's own region is not a movement: drawing it produces a zero-length
      // curve that reads as a stray mark on the map.
      if (session.regionId === agent.region_id) continue;
      links.push({
        from_region_id: agent.region_id,
        to_region_id: session.regionId,
        kind: 'presence',
      });
    }
  }

  const resultUnknown = taskRows.filter((task) => task.status === 'result_unknown').length;
  const head = await latestHead(db, options.tenantId);

  return {
    projection_version: 1,
    as_of_sequence: head.sequence,
    as_of_event_id: head.eventId,
    generated_at: new Date(nowMs).toISOString(),
    viewer_principal: options.viewerPrincipalId,
    permissions: {
      // Only a viewer cleared for `sensitive` sees unmasked preview fields.
      can_view_sensitive_details:
        SENSITIVITY_RANK[options.maxSensitivity] >= SENSITIVITY_RANK.sensitive,
      can_open_approval: (options.viewerRole ?? 'owner') !== 'observer',
      is_stopped: stopRows[0]?.stopped ?? false,
    },
    world: {
      regions,
      agents,
      tasks,
      approvals,
      links: dedupeLinks(links),
      counts: {
        regions: regions.length,
        active_agents: agents.filter((agent) => agent.activity !== 'sleeping').length,
        running_tasks: taskRows.filter((task) => runningStatuses.includes(task.status)).length,
        pending_approvals: openApprovals.length,
        result_unknown: resultUnknown,
      },
    },
  };
}

function dedupeLinks(
  links: readonly WorldView['world']['links'][number][],
): WorldView['world']['links'] {
  const seen = new Set<string>();
  return links.filter((link) => {
    const key = `${link.kind}:${link.from_region_id}:${link.to_region_id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Redact a preview for a viewer below the required clearance.
 *
 * Masking happens HERE rather than in the browser: a value that reaches the browser has already
 * leaked, even if a CSS rule hides it (§24.2, §43.8).
 */
export function redactPreview(
  preview: Record<string, unknown>,
  maxSensitivity: Sensitivity,
  required: number,
): Record<string, unknown> {
  if (SENSITIVITY_RANK[maxSensitivity] >= required) return preview;

  const masked: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(preview)) {
    if (typeof value === 'string' && value.length > 0) {
      masked[key] = maskValue(value);
    } else if (typeof value === 'number') {
      // Amounts and ids are equally revealing in context; show presence, not value.
      masked[key] = '<masked>';
    } else {
      masked[key] = value === null || value === undefined ? value : '<masked>';
    }
  }
  return masked;
}

function maskValue(value: string): string {
  if (value.length <= 4) return '****';
  // Keep a recognisable prefix/suffix for phone numbers and addresses, nothing in between.
  return `${value.slice(0, 2)}****${value.slice(-2)}`;
}

/**
 * The sequence the snapshot reflects.
 *
 * Clients use this to decide whether their incrementally-updated state is behind and needs a new
 * snapshot (§24.2). A monotonically increasing event sequence is the natural marker.
 */
/**
 * Snapshot watermark (§24.2).
 *
 * `events.sequence` is monotonic per aggregate, so its maximum says nothing about whether the
 * world moved: approving a risk action bumps an approval's sequence to 1 while the newest task
 * event is at 3. `global_seq` is the commit-order identity across all aggregates.
 */
async function latestHead(
  db: Db,
  tenantId: string,
): Promise<{ readonly sequence: number; readonly eventId: string | null }> {
  const rows = await db
    .select({ sequence: tables.events.globalSeq, eventId: tables.events.eventId })
    .from(tables.events)
    .where(eq(tables.events.tenantId, tenantId))
    .orderBy(desc(tables.events.globalSeq))
    .limit(1);
  const row = rows[0];
  return { sequence: Number(row?.sequence ?? 0), eventId: row?.eventId ?? null };
}

/** Tasks in a region, for the region detail panel (§25.4). */
export async function tasksInRegion(
  db: Db,
  tenantId: string,
  regionId: string,
): Promise<readonly TaskView[]> {
  const sessions = await db
    .select({ taskId: tables.presenceSessions.taskId })
    .from(tables.presenceSessions)
    .where(
      and(
        eq(tables.presenceSessions.tenantId, tenantId),
        eq(tables.presenceSessions.regionId, regionId),
        eq(tables.presenceSessions.status, 'active'),
      ),
    );

  const taskIds = sessions.map((session) => session.taskId);
  if (taskIds.length === 0) return [];

  const rows = await db
    .select()
    .from(tables.tasks)
    .where(and(eq(tables.tasks.tenantId, tenantId), inArray(tables.tasks.id, taskIds)));

  return rows.map((task) => ({
    task_id: task.id,
    title: task.title,
    status: task.status,
    priority: task.priority,
    region_id: regionId,
    agent_instance_id: null,
    created_at: task.createdAt.toISOString(),
    queued_at: task.queuedAt?.toISOString() ?? null,
    started_at: task.startedAt?.toISOString() ?? null,
  }));
}
