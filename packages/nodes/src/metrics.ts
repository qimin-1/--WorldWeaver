/**
 * The latest metrics each node reported (WH-SPEC-001 §21.4, §11.1 `server.metrics.read.v1`).
 *
 * A heartbeat carries numbers only — CPU, memory, disk, load — and that is all this returns. It
 * is a read model over rows the centre already holds: no command is sent to the node, so reading
 * it costs the node nothing and cannot disturb it.
 *
 * Staleness is part of the answer. A reading is always returned with the moment it was taken and
 * its age, because a figure without its time invites the reader to trust a node that went silent
 * minutes ago.
 */

import { and, desc, eq, inArray } from 'drizzle-orm';

import { tables, type Db } from '@world-harness/events';

export interface NodeMetrics {
  readonly node_id: string;
  readonly hostname: string;
  readonly status: string;
  readonly online: boolean;
  /** When the reading was taken; `null` when the node has never reported. */
  readonly observed_at: string | null;
  /** How old the reading was when it was read; `null` when there is none. */
  readonly age_seconds: number | null;
  readonly cpu_percent: number | null;
  readonly memory_used_bytes: number | null;
  readonly memory_total_bytes: number | null;
  readonly disk_used_percent: number | null;
  readonly disk_total_bytes: number | null;
  readonly disk_available_bytes: number | null;
  readonly load_avg: readonly number[] | null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asNumbers(value: unknown): readonly number[] | null {
  if (!Array.isArray(value)) return null;
  const numbers = value.filter(
    (item): item is number => typeof item === 'number' && Number.isFinite(item),
  );
  return numbers.length === value.length ? numbers : null;
}

/**
 * Read the newest heartbeat of every node, or of one node.
 *
 * Unknown or absent nodes are simply absent from the result: a caller asking for a node that does
 * not exist gets an empty list, which it can tell apart from a node that exists but has not
 * reported (present, with `observed_at: null`).
 */
export async function latestNodeMetrics(
  db: Db,
  tenantId: string,
  options: { readonly nodeId?: string; readonly nowMs?: number } = {},
): Promise<readonly NodeMetrics[]> {
  const nodes = await db
    .select({
      id: tables.nodes.id,
      hostname: tables.nodes.hostname,
      status: tables.nodes.status,
      online: tables.nodes.online,
    })
    .from(tables.nodes)
    .where(
      and(
        eq(tables.nodes.tenantId, tenantId),
        options.nodeId === undefined ? undefined : eq(tables.nodes.id, options.nodeId),
      ),
    )
    .orderBy(tables.nodes.hostname);
  if (nodes.length === 0) return [];

  const nowMs = options.nowMs ?? Date.now();
  const beats = await db
    .selectDistinctOn([tables.nodeHeartbeats.nodeId], {
      nodeId: tables.nodeHeartbeats.nodeId,
      occurredAt: tables.nodeHeartbeats.occurredAt,
      summary: tables.nodeHeartbeats.summary,
    })
    .from(tables.nodeHeartbeats)
    .where(
      and(
        eq(tables.nodeHeartbeats.tenantId, tenantId),
        inArray(
          tables.nodeHeartbeats.nodeId,
          nodes.map((node) => node.id),
        ),
      ),
    )
    .orderBy(tables.nodeHeartbeats.nodeId, desc(tables.nodeHeartbeats.occurredAt));

  const latest = new Map(beats.map((beat) => [beat.nodeId, beat]));

  return nodes.map((node) => {
    const beat = latest.get(node.id);
    const summary =
      beat !== undefined && typeof beat.summary === 'object' && beat.summary !== null
        ? (beat.summary as Record<string, unknown>)
        : {};
    return {
      node_id: node.id,
      hostname: node.hostname,
      status: node.status,
      online: node.online,
      observed_at: beat === undefined ? null : beat.occurredAt.toISOString(),
      age_seconds:
        beat === undefined
          ? null
          : Math.max(0, Math.round((nowMs - beat.occurredAt.getTime()) / 1000)),
      cpu_percent: asNumber(summary['cpuPercent']),
      memory_used_bytes: asNumber(summary['memoryUsedBytes']),
      memory_total_bytes: asNumber(summary['memoryTotalBytes']),
      disk_used_percent: asNumber(summary['diskUsedPercent']),
      disk_total_bytes: asNumber(summary['diskTotalBytes']),
      disk_available_bytes: asNumber(summary['diskAvailableBytes']),
      load_avg: asNumbers(summary['loadAvg']),
    };
  });
}
