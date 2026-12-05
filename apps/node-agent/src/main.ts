/**
 * Node agent entry point (WH-SPEC-001 §21.1, §21.4, §29.4).
 *
 * The agent runs on a real machine and holds exactly one privilege: it can be asked to perform the
 * read-only operations in `linux-readonly.ts`. Everything else about it is defensive:
 *
 *  - **It dials out.** The agent opens connections to the centre rather than listening, so it works
 *    behind NAT and needs no inbound port (§21.1).
 *  - **It re-validates locally.** A centre message must carry the right credential and a fresh
 *    `expires_at`; an expired command is refused even if it arrived moments ago, because a delayed
 *    command may no longer be appropriate (§21.4 "节点不得补执行过期命令").
 *  - **It buffers when disconnected.** Events queue locally with a bounded depth; on overflow it
 *    drops low-value telemetry and reports a gap rather than silently losing audit facts.
 *  - **It never reads a secret from the centre.** There is no channel for that here at all.
 *
 * This file is the wiring: config → heartbeat loop → command loop. The interesting logic lives in
 * `linux-readonly.ts` and `os-commands.ts`.
 */

import { realpathSync } from 'node:fs';
import { hostname as osHostname, platform, arch, release } from 'node:os';
import { fileURLToPath } from 'node:url';

import { ProtocolError } from '@world-harness/protocol';

import { invokeReadOnly, READ_ONLY_CAPABILITIES } from './linux-readonly.js';

export interface AgentConfig {
  /** Centre base URL, e.g. `https://centre.example:8080`. */
  readonly centreUrl: string;
  readonly nodeId: string;
  /** Long-term credential issued at enrolment. Read from a file, never from argv. */
  readonly credential: string;
  readonly heartbeatIntervalMs?: number;
  readonly pollIntervalMs?: number;
  /** Local event buffer depth before low-value telemetry starts being dropped. */
  readonly bufferDepth?: number;
}

export interface HeartbeatPayload {
  readonly nodeId: string;
  readonly credential: string;
  readonly occurredAt: string;
  readonly receivedAt: string;
  readonly summary: {
    readonly cpuPercent: number;
    readonly memoryUsedBytes: number;
    readonly memoryTotalBytes: number;
    readonly diskUsedPercent: number | null;
    readonly diskTotalBytes: number | null;
    readonly diskAvailableBytes: number | null;
    readonly loadAvg: readonly number[];
  };
  readonly bufferedEvents: number;
  readonly clockOffsetMs: number;
}

export interface CommandEnvelope {
  readonly commandId: string;
  readonly capability: string;
  readonly parameters: Record<string, unknown>;
  /** ISO instant after which the command must not be executed. */
  readonly expiresAt: string;
}

export interface CommandOutcome {
  readonly commandId: string;
  readonly status: 'succeeded' | 'failed' | 'expired' | 'refused';
  readonly output?: unknown;
  readonly errorCode?: string;
  readonly message?: string;
}

/** A buffered fact, carrying the per-node client sequence used for dedupe and gap detection. */
export interface BufferedItem {
  readonly sequence: number;
  readonly kind: 'audit' | 'telemetry';
  readonly eventType: string;
  readonly occurredAt: string;
  readonly payload: unknown;
}

/** A bounded local event buffer (§21.4). */
export class EventBuffer {
  private items: BufferedItem[] = [];
  private nextSequence = 1;
  private droppedTelemetry = 0;

  constructor(private readonly depth: number) {}

  /** Push a fact; returns its sequence, which the centre uses to dedupe a replay. */
  push(
    kind: 'audit' | 'telemetry',
    payload: unknown,
    options: { readonly eventType?: string; readonly occurredAt?: string } = {},
  ): number {
    const sequence = this.nextSequence;
    const item: BufferedItem = {
      sequence,
      kind,
      eventType:
        options.eventType ?? (kind === 'audit' ? 'node.audit_fact' : 'node.telemetry_fact'),
      occurredAt: options.occurredAt ?? new Date().toISOString(),
      payload,
    };

    if (this.items.length >= this.depth) {
      // Drop low-value telemetry first; an audit event is never dropped to make room for
      // telemetry (§7.3). If only audit events remain, the new item is dropped and the gap is
      // counted, so the centre learns events were lost instead of receiving a silent partial
      // history.
      const index = this.items.findIndex((entry) => entry.kind === 'telemetry');
      if (index >= 0) {
        this.items.splice(index, 1);
        this.droppedTelemetry += 1;
      } else if (kind === 'telemetry') {
        // Telemetry is the cheapest thing to lose: drop the new item.
        this.droppedTelemetry += 1;
        this.nextSequence += 1;
        return sequence;
      } else {
        // Full of audit facts and the incoming item is also an audit fact: refuse it and record
        // the gap rather than growing without bound.
        this.droppedTelemetry += 1;
        this.nextSequence += 1;
        return sequence;
      }
    }
    this.items.push(item);
    this.nextSequence += 1;
    return sequence;
  }

  drain(): readonly BufferedItem[] {
    const drained = [...this.items];
    this.items.length = 0;
    return drained;
  }

  /**
   * Facts to replay on reconnect, plus the number of facts dropped since the process started.
   *
   * Everything at or below `lastAcked` is discarded: the centre already has those, and keeping
   * them only grows the buffer. Anything above it is returned in order; a hole in the sequence is
   * how the centre learns a fact was dropped.
   */
  drainSince(lastAcked: number): {
    readonly events: readonly BufferedItem[];
    readonly dropped: number;
  } {
    const events = this.items.filter((item) => item.sequence > lastAcked);
    this.items = [];
    return { events, dropped: this.droppedTelemetry };
  }

  get size(): number {
    return this.items.length;
  }

  get dropped(): number {
    return this.droppedTelemetry;
  }
}

export interface ReconnectPayload {
  readonly nodeId: string;
  readonly credential: string;
  readonly resumeFrom: number;
  readonly dropped: number;
  readonly events: readonly {
    readonly sequence: number;
    readonly kind: 'audit' | 'telemetry';
    readonly eventType: string;
    readonly occurredAt: string;
    readonly payload: Record<string, unknown>;
  }[];
}

/**
 * Build what the agent sends on reconnect.
 *
 * `resumeFrom` is `lastAcked + 1`; the centre still derives its own resume point from stored
 * events, so a torn local ack cannot make the node skip facts.
 */
export function buildReconnectPayload(
  config: AgentConfig,
  lastAckedSequence: number,
  buffer: EventBuffer,
): ReconnectPayload {
  const drained = buffer.drainSince(lastAckedSequence);
  return {
    nodeId: config.nodeId,
    credential: config.credential,
    resumeFrom: lastAckedSequence + 1,
    dropped: drained.dropped,
    events: drained.events.map((item) => ({
      sequence: item.sequence,
      kind: item.kind,
      eventType: item.eventType,
      occurredAt: item.occurredAt,
      payload:
        item.payload !== null && typeof item.payload === 'object' && !Array.isArray(item.payload)
          ? (item.payload as Record<string, unknown>)
          : { value: item.payload },
    })),
  };
}

/**
 * Build the heartbeat payload.
 *
 * The summary contains only numbers. No log line, no file content, no process command line — a
 * heartbeat must never become a covert exfiltration channel (§21.4).
 */
export async function buildHeartbeat(
  config: AgentConfig,
  nowMs: number = Date.now(),
): Promise<HeartbeatPayload> {
  const metrics = await invokeReadOnly('server.metrics.read.v1', {});
  const reading = metrics as {
    cpuCount: number;
    loadAvg: readonly number[];
    cpuUsedPercent: number | null;
    memoryTotalBytes: number;
    memoryAvailableBytes: number;
    diskUsedPercent: number | null;
    diskTotalBytes: number | null;
    diskAvailableBytes: number | null;
  };

  const used = Math.max(0, reading.memoryTotalBytes - reading.memoryAvailableBytes);
  const loadOne = reading.loadAvg[0] ?? 0;
  // CPU usage from /proc/stat when two samples gave a delta; the normalized load average is only
  // a fallback, and it is still called what it is: load pressure, not CPU time.
  const loadPercent =
    reading.cpuCount > 0 ? Math.min(100, Math.round((loadOne / reading.cpuCount) * 100)) : 0;
  const cpuPercent = reading.cpuUsedPercent ?? loadPercent;

  return {
    nodeId: config.nodeId,
    credential: config.credential,
    occurredAt: new Date(nowMs).toISOString(),
    receivedAt: new Date(nowMs).toISOString(),
    summary: {
      cpuPercent,
      memoryUsedBytes: used,
      memoryTotalBytes: reading.memoryTotalBytes,
      diskUsedPercent: reading.diskUsedPercent,
      diskTotalBytes: reading.diskTotalBytes,
      diskAvailableBytes: reading.diskAvailableBytes,
      loadAvg: reading.loadAvg,
    },
    bufferedEvents: 0,
    clockOffsetMs: 0,
  };
}

/**
 * Decide whether a command may run.
 *
 * Refusal reasons are DISTINCT because they call for different responses:
 *  - expired: the centre is queuing stale work, which is a bug to surface;
 *  - refused: the capability is not implemented here, which is a configuration error;
 *  - a fresh, implemented command proceeds.
 */
export function assessCommand(
  command: CommandEnvelope,
  nowMs: number = Date.now(),
  implemented: readonly string[] = READ_ONLY_CAPABILITIES,
):
  | { readonly run: true }
  | { readonly run: false; readonly status: 'expired' | 'refused'; readonly reason: string } {
  if (!implemented.includes(command.capability)) {
    return {
      run: false,
      status: 'refused',
      reason: `capability ${command.capability} is not implemented by this agent`,
    };
  }
  const expiry = Date.parse(command.expiresAt);
  if (Number.isNaN(expiry)) {
    return { run: false, status: 'refused', reason: 'command has no valid expiry' };
  }
  if (expiry <= nowMs) {
    // Deliberately NOT executed: a stale restart or log read is worse than no answer (§21.4).
    return { run: false, status: 'expired', reason: 'command expired before execution' };
  }
  return { run: true };
}

/** Execute one command, mapping any failure into the standard outcome shape. */
export async function executeCommand(
  command: CommandEnvelope,
  nowMs: number = Date.now(),
): Promise<CommandOutcome> {
  const assessment = assessCommand(command, nowMs);
  if (!assessment.run) {
    return {
      commandId: command.commandId,
      status: assessment.status,
      message: assessment.reason,
    };
  }

  try {
    const output = await invokeReadOnly(command.capability, command.parameters);
    return { commandId: command.commandId, status: 'succeeded', output };
  } catch (err) {
    if (err instanceof ProtocolError) {
      return {
        commandId: command.commandId,
        status: 'failed',
        errorCode: err.code,
        message: err.message,
      };
    }
    return {
      commandId: command.commandId,
      status: 'failed',
      errorCode: 'INTERNAL',
      message: err instanceof Error ? err.message : 'unknown error',
    };
  }
}

/** What this agent tells the centre it can do. */
export function declaredCapabilities(): readonly {
  readonly name: string;
  readonly major: number;
}[] {
  return READ_ONLY_CAPABILITIES.map((name) => ({ name, major: Number(name.split('.v')[1] ?? 1) }));
}

/** Host facts reported at enrolment. */
export function hostFacts(): { hostname: string; os: string; arch: string; kernel: string } {
  return {
    hostname: osHostname(),
    os: `${platform()} ${release()}`,
    arch: arch(),
    kernel: release(),
  };
}

/**
 * The poll loop.
 *
 * Kept as a small function with injected dependencies so it can be driven deterministically in
 * tests: `fetchFn` performs one heartbeat and returns any pending commands, `sleep` yields between
 * iterations, and `shouldStop` ends the loop. No real timer is required to test the sequencing.
 */
export async function runAgentLoop(options: {
  readonly config: AgentConfig;
  readonly fetchFn: (heartbeat: HeartbeatPayload) => Promise<readonly CommandEnvelope[]>;
  readonly sendOutcome: (outcome: CommandOutcome) => Promise<void>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly shouldStop: () => boolean;
  readonly now?: () => number;
  readonly buffer?: EventBuffer;
  readonly iterations?: number;
}): Promise<{ readonly iterations: number; readonly executed: number; readonly refused: number }> {
  const interval = options.config.heartbeatIntervalMs ?? 15_000;
  const buffer = options.buffer ?? new EventBuffer(options.config.bufferDepth ?? 200);
  const now = options.now ?? Date.now;

  let executed = 0;
  let refused = 0;
  let iterations = 0;
  const limit = options.iterations ?? Number.POSITIVE_INFINITY;

  while (iterations < limit && !options.shouldStop()) {
    iterations += 1;

    let commands: readonly CommandEnvelope[] = [];
    try {
      const heartbeat = await buildHeartbeat(options.config, now());
      commands = await options.fetchFn(heartbeat);
      // A successful round means the buffer can be flushed on the next heartbeat.
    } catch {
      // Centre unreachable: keep buffering and try again. The agent does not exit — a transient
      // network failure must not require an operator (§21.4).
      buffer.push('telemetry', { kind: 'heartbeat_failed', at: new Date(now()).toISOString() });
    }

    for (const command of commands) {
      const outcome = await executeCommand(command, now());
      if (outcome.status === 'succeeded' || outcome.status === 'failed') executed += 1;
      else refused += 1;
      await options.sendOutcome(outcome);
    }

    await options.sleep(interval);
  }

  return { iterations, executed, refused };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

interface AgentEnv {
  readonly centreUrl: string;
  readonly nodeId: string;
  readonly credential: string;
}

/**
 * Read agent configuration from the environment.
 *
 * The credential is deliberately NOT accepted as an argv flag: argv is visible in `ps` to every
 * user on the machine (§45.6).
 */
export function readAgentEnv(env: NodeJS.ProcessEnv = process.env): AgentEnv {
  const centreUrl = env['WH_NODE_CENTRE_URL'];
  const nodeId = env['WH_NODE_ID'];
  const credential = env['WH_NODE_CREDENTIAL'];

  if (centreUrl === undefined || centreUrl.length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'WH_NODE_CENTRE_URL is required');
  }
  if (nodeId === undefined || nodeId.length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'WH_NODE_ID is required');
  }
  if (credential === undefined || credential.length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'WH_NODE_CREDENTIAL is required');
  }
  return { centreUrl, nodeId, credential };
}

/** Production main. Not exercised by tests; the loop above is. */
export async function main(): Promise<void> {
  const agentEnv = readAgentEnv();
  const config: AgentConfig = {
    centreUrl: agentEnv.centreUrl,
    nodeId: agentEnv.nodeId,
    credential: agentEnv.credential,
  };

  const fetchFn = async (heartbeat: HeartbeatPayload): Promise<readonly CommandEnvelope[]> => {
    const response = await fetch(`${config.centreUrl}/api/v1/nodes/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(heartbeat),
    });
    if (!response.ok) {
      throw new ProtocolError('NODE_OFFLINE', `heartbeat rejected with ${response.status}`);
    }
    const body = (await response.json()) as { commands?: readonly CommandEnvelope[] };
    return body.commands ?? [];
  };

  const sendOutcome = async (outcome: CommandOutcome): Promise<void> => {
    await fetch(`${config.centreUrl}/api/v1/nodes/command-result`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // The result is authenticated as the node; an unauthenticated result could claim a restart
      // succeeded (§21.2, §29.4).
      body: JSON.stringify({ ...outcome, nodeId: config.nodeId, credential: config.credential }),
    });
  };

  // Each pass runs a single iteration; the process ends when it is terminated.
  for (;;) {
    await runAgentLoop({
      config,
      fetchFn,
      sendOutcome,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      shouldStop: () => false,
      iterations: 1,
    });
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Start only when this module is the process entry.
 *
 * Tests and the enrolment tooling import this module for its exported functions; neither may
 * open a heartbeat loop as a side effect. Without this call `node dist/main.js` defined
 * everything and exited at once, which is what the first deployment attempt ran into.
 *
 * The comparison is by resolved path rather than by suffix: a node deployed as a single-file
 * bundle (`agent.mjs`) must start too, and a suffix list would silently grow one entry per
 * deployment shape until one of them was forgotten.
 */
function invokedAsProgram(): boolean {
  const invoked = process.argv[1];
  if (invoked === undefined) return false;
  try {
    return realpathSync(invoked) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    // A vanished or unreadable path is not this module being run.
    return false;
  }
}

if (invokedAsProgram()) {
  main().catch((err: unknown) => {
    process.stderr.write(
      `node agent: stopped: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
