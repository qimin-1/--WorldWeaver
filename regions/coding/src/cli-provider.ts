/**
 * CLI-backed coding provider (WH-SPEC-001 §20.4, §45.2).
 *
 * This adapter turns a sub-agent CLI (DSH, Pi, OpenCode) into the `CodeTaskProvider` contract. Three
 * rules shape it:
 *
 *  1. **The provider is a subprocess, not a function** (§20.4). It has its own loop and its own
 *     tools; the parent only sends a task packet and reads status, artifacts and the result. So the
 *     contract is `start` / `status` / `cancel`, and the adapter never pretends a text reply means
 *     completion.
 *  2. **The binary is a closed set, not a string.** `CliBinary` is a union of the supported CLIs,
 *     and each maps to a literal invocation. A workspace path or a goal can never become a binary
 *     name or a flag.
 *  3. **Validation happens before launch.** The request is checked against the workspace root, then
 *     the task packet is written INSIDE that workspace and the CLI is pointed at the packet — the
 *     parent never interpolates the goal into a command line (§45.2 provider_extensions discipline).
 *
 * The process launcher is injected so this module stays free of OS concerns and can be tested with
 * a fake launcher; the production launcher lives in the worker app.
 */

import { ProtocolError } from '@world-harness/protocol';

import {
  validateCodeTaskRequest,
  type CodeChange,
  type CodeTaskProvider,
  type CodeTaskRequest,
  type CodeTaskState,
  type CodeTaskStatus,
} from './code-task.js';

/** The CLIs this adapter knows how to drive. Adding one is a deliberate change. */
export const CLI_BINARIES = ['dsh', 'pi', 'opencode'] as const;
export type CliBinary = (typeof CLI_BINARIES)[number];

export function isCliBinary(value: unknown): value is CliBinary {
  return typeof value === 'string' && (CLI_BINARIES as readonly string[]).includes(value);
}

/** What the launcher is asked to do. The launcher owns process creation. */
export interface LaunchRequest {
  readonly binary: CliBinary;
  /** Arguments, already validated by this adapter. */
  readonly args: readonly string[];
  /** Working directory: always inside the workspace root. */
  readonly cwd: string;
  readonly timeoutMs: number;
}

export interface LaunchResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type ProcessLauncher = (request: LaunchRequest) => Promise<LaunchResult>;

/**
 * Payload the adapter hands the CLI.
 *
 * Written into the workspace as `task-packet.json` so the CLI reads a file rather than a
 * 10-kilobyte quoted argument (§45.2: large input travels as an artifact reference).
 */
export interface TaskPacket {
  readonly task_id: string;
  readonly goal: string;
  readonly repository: string;
  readonly branch: string;
  readonly protected_paths: readonly string[];
  readonly test_command: string | null;
  readonly deadline_ms: number | null;
  readonly schema_version: 1;
}

export function buildTaskPacket(request: CodeTaskRequest): TaskPacket {
  return {
    task_id: request.taskId,
    goal: request.goal,
    repository: request.repository,
    branch: request.branch,
    protected_paths: request.protectedPaths ?? [],
    test_command: request.testCommand ?? null,
    deadline_ms: request.deadlineMs ?? null,
    schema_version: 1,
  };
}

/**
 * The arguments for each supported CLI.
 *
 * Literal per binary, differing only in the subcommand that runs a task packet non-interactively.
 * These are the flags the CLIs document for headless use; they are data here so a version that
 * changes them is a one-line change with a contract test failure, not a code hunt.
 */
export function argsFor(binary: CliBinary, packetPath: string): readonly string[] {
  switch (binary) {
    case 'dsh':
      return ['run', '--non-interactive', '--task', packetPath, '--json'];
    case 'pi':
      return ['task', 'run', '--input', packetPath, '--output-format', 'json'];
    case 'opencode':
      return ['run', '--task-file', packetPath, '--json'];
  }
}

export interface CliProviderOptions {
  readonly binary: CliBinary;
  readonly version: string;
  readonly allowedRoot: string;
  readonly launcher: ProcessLauncher;
  /** Injected writer so tests need no filesystem. */
  readonly writePacket: (path: string, packet: TaskPacket) => Promise<void>;
  readonly defaultTimeoutMs?: number;
}

interface OperationRecord {
  readonly request: CodeTaskRequest;
  readonly packetPath: string;
  status: CodeTaskStatus;
  readonly startedAt: string;
  finishedAt: string | null;
  changes: readonly CodeChange[];
  detail: string | null;
  costMinor: number | null;
}

/**
 * Adapter that runs a supported sub-agent CLI for each task.
 *
 * State is held in memory keyed by task id. Persisting it would be better for a long-lived region,
 * and that is what the region controller's operation table is for — this adapter is deliberately
 * small enough to be replaced by a provider that reports status over an API.
 */
export class CliCodeProvider implements CodeTaskProvider {
  readonly slug: string;
  readonly version: string;

  private readonly operations = new Map<string, OperationRecord>();
  private readonly options: CliProviderOptions;

  constructor(options: CliProviderOptions) {
    if (!isCliBinary(options.binary)) {
      throw new ProtocolError('VALIDATION_FAILED', 'unsupported CLI binary');
    }
    this.options = options;
    // The slug names the adapter, not the vendor's product UI: `coding-cli:dsh` is enough for the
    // ledger to be attributable without any business logic branching on it.
    this.slug = `coding-cli:${options.binary}`;
    this.version = options.version;
  }

  async start(request: CodeTaskRequest): Promise<{ readonly operationId: string }> {
    validateCodeTaskRequest(request, this.options.allowedRoot);

    const existing = [...this.operations.entries()].find(
      ([, record]) => record.request.taskId === request.taskId,
    );
    if (existing !== undefined) return { operationId: existing[0] };

    const operationId = `cli-${request.taskId}`;
    const packetPath = `${request.workspacePath}/.world-harness/task-packet.json`;

    await this.options.writePacket(packetPath, buildTaskPacket(request));

    const record: OperationRecord = {
      request,
      packetPath,
      status: 'queued',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      changes: [],
      detail: null,
      costMinor: null,
    };
    this.operations.set(operationId, record);

    // Launch asynchronously: `start` must return as soon as the provider accepted the work.
    void this.launch(operationId, record);
    return { operationId };
  }

  private async launch(operationId: string, record: OperationRecord): Promise<void> {
    record.status = 'running';

    const timeoutMs =
      record.request.deadlineMs === undefined
        ? (this.options.defaultTimeoutMs ?? 30 * 60_000)
        : Math.max(1000, record.request.deadlineMs - Date.now());

    try {
      const result = await this.options.launcher({
        binary: this.options.binary,
        args: argsFor(this.options.binary, record.packetPath),
        cwd: record.request.workspacePath,
        timeoutMs,
      });

      // The CLI's exit code is E1 evidence: it says the process finished, not that the work is
      // correct. The status records what happened; verification decides what it means (§13.2).
      const parsed = parseCliOutput(result.stdout);

      this.operations.set(operationId, {
        ...record,
        status: result.exitCode === 0 && parsed.status !== 'unknown' ? parsed.status : 'failed',
        finishedAt: new Date().toISOString(),
        changes: parsed.changes,
        detail:
          result.exitCode === 0
            ? parsed.detail
            : `cli exited ${result.exitCode}: ${result.stderr.slice(0, 200)}`,
        costMinor: parsed.costMinor,
      });
    } catch (err) {
      // A launcher failure means the outcome is genuinely unknown: the CLI may have started and
      // done work. Saying `failed` would invite a retry that duplicates it (§6.5).
      this.operations.set(operationId, {
        ...record,
        status: 'unknown',
        finishedAt: new Date().toISOString(),
        detail: err instanceof Error ? err.message : 'launcher failed',
      });
    }
  }

  async status(operationId: string): Promise<CodeTaskState> {
    const record = this.operations.get(operationId);
    if (record === undefined) {
      throw new ProtocolError('VALIDATION_FAILED', 'unknown operation');
    }
    return {
      operationId,
      status: record.status,
      progress: null,
      changes: record.changes,
      costMinor: record.costMinor,
      ...(record.detail === null ? {} : { detail: record.detail }),
      startedAt: record.startedAt,
      finishedAt: record.finishedAt,
    };
  }

  async cancel(operationId: string): Promise<void> {
    const record = this.operations.get(operationId);
    if (record === undefined) return;
    if (record.status === 'succeeded' || record.status === 'failed') return;
    // Cancellation is a request; the launcher owns the process and a later `status` confirms the
    // real outcome, so this marks intent rather than claiming the work stopped.
    this.operations.set(operationId, {
      ...record,
      status: record.status === 'unknown' ? 'unknown' : 'cancelled',
      detail: 'cancellation requested',
      finishedAt: new Date().toISOString(),
    });
  }

  async health(): Promise<{
    readonly state: 'healthy' | 'degraded' | 'unhealthy';
    readonly detail?: string;
  }> {
    // A real implementation would probe the CLI's version endpoint; here the adapter is healthy if
    // it was constructed with a supported binary, which is checked in the constructor.
    return { state: 'healthy' };
  }
}

interface ParsedCliOutput {
  readonly status: CodeTaskStatus;
  readonly changes: readonly CodeChange[];
  readonly costMinor: number | null;
  readonly detail: string | null;
}

/**
 * Parse the CLI's JSON envelope.
 *
 * Tolerant of missing fields but strict about shape: an unparseable body yields `unknown` rather
 * than a guess, because a coding task that "probably worked" is worse than one whose state is
 * honestly unknown.
 */
export function parseCliOutput(stdout: string): ParsedCliOutput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { status: 'unknown', changes: [], costMinor: null, detail: 'cli output was not JSON' };
  }
  if (parsed === null || typeof parsed !== 'object') {
    return {
      status: 'unknown',
      changes: [],
      costMinor: null,
      detail: 'cli output was not an object',
    };
  }

  const record = parsed as Record<string, unknown>;
  const rawStatus = record['status'];
  const status: CodeTaskStatus =
    rawStatus === 'succeeded' || rawStatus === 'failed' || rawStatus === 'unknown'
      ? rawStatus
      : 'unknown';

  const changes: CodeChange[] = [];
  const rawChanges = record['changes'];
  if (Array.isArray(rawChanges)) {
    for (const item of rawChanges) {
      if (item === null || typeof item !== 'object') continue;
      const change = item as Record<string, unknown>;
      const path = change['path'];
      const kind = change['kind'];
      if (typeof path !== 'string' || path.includes('..')) continue;
      if (kind !== 'added' && kind !== 'modified' && kind !== 'deleted') continue;
      changes.push({
        path,
        kind,
        diff: typeof change['diff'] === 'string' ? change['diff'].slice(0, 64 * 1024) : '',
        ...(typeof change['contentHash'] === 'string'
          ? { contentHash: change['contentHash'] }
          : {}),
      });
    }
  }

  const cost = record['cost_minor'];
  return {
    status,
    changes,
    costMinor:
      typeof cost === 'number' && Number.isFinite(cost) ? Math.max(0, Math.round(cost)) : null,
    detail: typeof record['detail'] === 'string' ? record['detail'].slice(0, 500) : null,
  };
}
