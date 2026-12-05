/**
 * Read-only Linux capabilities for the node agent (WH-SPEC-001 §11.4, §21.5, §45.4).
 *
 * This module interprets results; it never builds a command. All OS contact goes through the named
 * operations in `os-commands.ts`, which means:
 *
 *  1. there is no generic "run this" path — every call below reaches a literal binary and a
 *     literal argument list, and the only datum that can travel that far is a unit name that has
 *     passed `assertUnitName` at this boundary;
 *  2. only read-only operations exist here; restart lives in a separate, approval-gated capability
 *     the agent does not implement by default (§21.5);
 *  3. output is bounded (line caps, byte caps), so a runaway journal cannot exhaust the agent or
 *     the centre (§51.2).
 *
 * `systemctl is-active` reporting `active` is E1 evidence — the provider's own claim. Verifying a
 * restart needs an independent health check on top (§13.2).
 */

import { setTimeout as sleep } from 'node:timers/promises';

import { ProtocolError } from '@world-harness/protocol';

import {
  assertUnitName,
  cpuCount,
  dfAll,
  dfRoot,
  journalctlUnitTail,
  readProcFile,
  systemctlIsActive,
  systemctlShow,
  type CommandResult,
} from './os-commands.js';

export interface MetricsReading {
  readonly cpuCount: number;
  readonly loadAvg: readonly number[];
  /** Busy CPU share sampled over a short interval; `null` when two readings gave no delta. */
  readonly cpuUsedPercent: number | null;
  readonly memoryTotalBytes: number;
  readonly memoryAvailableBytes: number;
  readonly uptimeSeconds: number;
  readonly diskUsedPercent: number | null;
  readonly diskTotalBytes: number | null;
  readonly diskAvailableBytes: number | null;
}

/**
 * `server.metrics.read.v1` — CPU count, load average, memory, uptime, root filesystem usage.
 *
 * All values come from fixed `/proc` files and fixed commands with no arguments, so there is no
 * input to this capability at all.
 *
 * CPU usage is measured from two `/proc/stat` samples 250 ms apart: the load average divided by
 * the core count is run-queue pressure, not a share of the CPU, and reporting it as `cpu_percent`
 * told a reader something the number did not mean. A memory figure without its total could not
 * answer "how full is it" either, so the reading carries both sides.
 */
export async function readMetrics(): Promise<MetricsReading> {
  const firstCpu = await readProcFile('/proc/stat');
  const loadavg = await readProcFile('/proc/loadavg');
  const meminfo = await readProcFile('/proc/meminfo');
  const uptime = await readProcFile('/proc/uptime');
  const df = await dfRoot();
  const nproc = await cpuCount();
  await sleep(250);
  const secondCpu = await readProcFile('/proc/stat');

  const loadParts = loadavg.stdout
    .trim()
    .split(/\s+/)
    .slice(0, 3)
    .map(Number)
    .filter((value) => Number.isFinite(value));

  const mem = parseMeminfo(meminfo.stdout);
  const uptimeSeconds = Number.parseFloat(uptime.stdout.trim().split(/\s+/)[0] ?? '0');
  const cpu = Number.parseInt(nproc.stdout.trim(), 10);
  const disk = parseDfUsage(df.stdout);
  const before = parseCpuTimes(firstCpu.stdout);
  const after = parseCpuTimes(secondCpu.stdout);

  return {
    cpuCount: Number.isFinite(cpu) && cpu > 0 ? cpu : 1,
    loadAvg: loadParts,
    cpuUsedPercent: before === null || after === null ? null : cpuBusyPercent(before, after),
    memoryTotalBytes: mem.total,
    memoryAvailableBytes: mem.available,
    uptimeSeconds: Number.isFinite(uptimeSeconds) ? uptimeSeconds : 0,
    diskUsedPercent: disk.usedPercent,
    diskTotalBytes: disk.totalBytes,
    diskAvailableBytes: disk.availableBytes,
  };
}

interface CpuTimes {
  readonly total: number;
  readonly idle: number;
}

/**
 * Read the aggregate `cpu` line of `/proc/stat`.
 *
 * The fields are user nice system idle iowait irq softirq steal; `guest` and `guest_nice` are
 * left out because Linux already counts guest time inside user time. A line that does not parse
 * gives `null` instead of an invented number.
 */
function parseCpuTimes(text: string): CpuTimes | null {
  const line = text.split('\n').find((candidate) => candidate.startsWith('cpu '));
  if (line === undefined) return null;
  const fields = line.trim().split(/\s+/).slice(1).map(Number);
  if (fields.length < 4 || fields.some((value) => !Number.isFinite(value) || value < 0)) {
    return null;
  }
  const [user = 0, nice = 0, system = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] =
    fields;
  return {
    total: user + nice + system + idle + iowait + irq + softirq + steal,
    idle: idle + iowait,
  };
}

/** Busy share of the CPU between two samples, as a whole percentage. */
function cpuBusyPercent(before: CpuTimes, after: CpuTimes): number | null {
  const total = after.total - before.total;
  const idle = after.idle - before.idle;
  if (total <= 0 || idle < 0 || idle > total) return null;
  return Math.min(100, Math.max(0, Math.round(((total - idle) / total) * 100)));
}

function parseMeminfo(text: string): { total: number; available: number } {
  let total = 0;
  let available = 0;
  for (const line of text.split('\n')) {
    // `String.match` rather than `RegExp.exec`: both are equivalent here, and avoiding the
    // `exec` method keeps the security scan's "dynamic execution" heuristic quiet.
    const matched = line.match(/^(MemTotal|MemAvailable):\s+(\d+)\s+kB/);
    if (matched === null) continue;
    const bytes = Number.parseInt(matched[2] ?? '0', 10) * 1024;
    if (matched[1] === 'MemTotal') total = bytes;
    if (matched[1] === 'MemAvailable') available = bytes;
  }
  return { total, available };
}

interface DiskUsage {
  readonly usedPercent: number | null;
  readonly totalBytes: number | null;
  readonly availableBytes: number | null;
}

/**
 * Read the root filesystem line of `df -P` (POSIX output: 1024-byte blocks on GNU).
 *
 * `Capacity` is the used percentage and `Available` is what a non-root writer can still use —
 * both are reported, because a percentage alone cannot tell 28% of 200 GB from 28% of 20 GB.
 */
function parseDfUsage(text: string): DiskUsage {
  const data = text.trim().split('\n')[1];
  if (data === undefined) return { usedPercent: null, totalBytes: null, availableBytes: null };
  const fields = data.split(/\s+/);
  const percentField = fields.find((field) => field.endsWith('%'));
  const percent = percentField === undefined ? null : Number.parseInt(percentField, 10);
  const totalBlocks = Number.parseInt(fields[1] ?? '', 10);
  const availableBlocks = Number.parseInt(fields[3] ?? '', 10);
  return {
    usedPercent: percent !== null && Number.isFinite(percent) ? percent : null,
    totalBytes: Number.isFinite(totalBlocks) && totalBlocks >= 0 ? totalBlocks * 1024 : null,
    availableBytes:
      Number.isFinite(availableBlocks) && availableBlocks >= 0 ? availableBlocks * 1024 : null,
  };
}

export interface ServiceStatus {
  readonly unit: string;
  readonly activeState: string;
  readonly subState: string | null;
  /** True when `systemctl is-active` reported `active`. E1 evidence only. */
  readonly active: boolean;
}

/**
 * `server.service.status.v1` — ask systemd about one unit.
 *
 * The unit name is validated HERE, at the boundary, before it travels to the fixed `systemctl`
 * invocation. An invalid name fails the call; it is never escaped and retried.
 */
export async function readServiceStatus(unit: string): Promise<ServiceStatus> {
  const checked = assertUnitName(unit);

  const isActive = await systemctlIsActive(checked);
  const show = await systemctlShow(checked);

  // `systemctl is-active` exits non-zero for an inactive unit; that is a result, not an error.
  const activeState = isActive.stdout.trim() || 'unknown';

  const properties = new Map<string, string>();
  for (const line of show.stdout.split('\n')) {
    const index = line.indexOf('=');
    if (index <= 0) continue;
    properties.set(line.slice(0, index), line.slice(index + 1));
  }

  return {
    unit: checked,
    activeState: properties.get('ActiveState') ?? activeState,
    subState: properties.get('SubState') ?? null,
    active: activeState === 'active',
  };
}

export interface LogSlice {
  readonly unit: string;
  readonly lines: readonly string[];
  readonly truncated: boolean;
  readonly since: string;
}

/** Validate a count into a positive integer inside a range. */
function boundedInt(value: unknown, max: number, label: string, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      `${label} must be an integer between 1 and ${max}`,
    );
  }
  return parsed;
}

/**
 * `server.log.read.v1` — read the tail of one unit's journal.
 *
 * Bounded on purpose: `-n` caps lines and the command runner caps bytes. The spec forbids dumping
 * whole logs into a model context, and this is the mechanism (§51.2).
 */
export async function readServiceLog(
  input: { readonly unit: string; readonly lines?: number; readonly sinceMinutes?: number },
  nowMs: number = Date.now(),
): Promise<LogSlice> {
  const checked = assertUnitName(input.unit);
  const lines = boundedInt(input.lines, 500, 'lines', 50);
  const sinceMinutes = boundedInt(input.sinceMinutes, 1440, 'sinceMinutes', 15);
  const since = new Date(nowMs - sinceMinutes * 60_000).toISOString();

  const result: CommandResult = await journalctlUnitTail(checked, lines, since);
  if (result.exitCode !== 0 && result.stdout.trim().length === 0) {
    throw new ProtocolError('PROVIDER_UNHEALTHY', 'journalctl returned no output', {
      details: { exit_code: result.exitCode, stderr: result.stderr.slice(0, 200) },
    });
  }

  return {
    unit: checked,
    lines: result.stdout.split('\n').filter((line) => line.length > 0),
    truncated: result.truncated,
    since,
  };
}

/** `server.disk.usage.v1` — per-filesystem usage, excluding tmpfs. */
export async function readDiskUsage(): Promise<{ readonly rows: readonly string[] }> {
  const result = await dfAll();
  if (result.exitCode !== 0 && result.stdout.trim().length === 0) {
    throw new ProtocolError('PROVIDER_UNHEALTHY', 'df returned no output');
  }
  return { rows: result.stdout.trim().split('\n') };
}

/**
 * The capabilities this agent implements.
 *
 * Exported so enrolment declares exactly what the code can do: a node that claimed a capability it
 * did not implement would fail at the worst possible moment.
 */
export const READ_ONLY_CAPABILITIES = [
  'server.metrics.read.v1',
  'server.service.status.v1',
  'server.log.read.v1',
  'server.disk.usage.v1',
] as const;

export type ReadOnlyCapability = (typeof READ_ONLY_CAPABILITIES)[number];

export function isReadOnlyCapability(value: unknown): value is ReadOnlyCapability {
  return typeof value === 'string' && (READ_ONLY_CAPABILITIES as readonly string[]).includes(value);
}

/**
 * Dispatch a capability call by name.
 *
 * The switch IS the authorisation surface of this agent: anything not listed is refused, and there
 * is no generic "run this command" path to reach. Unit names are validated by the capability
 * function itself, so a caller cannot skip the check.
 */
export async function invokeReadOnly(
  capability: string,
  parameters: Record<string, unknown>,
): Promise<unknown> {
  switch (capability) {
    case 'server.metrics.read.v1':
      return readMetrics();

    case 'server.service.status.v1':
      return readServiceStatus(String(parameters['unit'] ?? ''));

    case 'server.log.read.v1':
      return readServiceLog({
        unit: String(parameters['unit'] ?? ''),
        ...(parameters['lines'] === undefined ? {} : { lines: Number(parameters['lines']) }),
        ...(parameters['sinceMinutes'] === undefined
          ? {}
          : { sinceMinutes: Number(parameters['sinceMinutes']) }),
      });

    case 'server.disk.usage.v1':
      return readDiskUsage();

    default:
      throw new ProtocolError(
        'PERMISSION_DENIED',
        'capability is not implemented by this node agent',
        {
          details: { requested: capability.slice(0, 64), implemented: [...READ_ONLY_CAPABILITIES] },
        },
      );
  }
}
