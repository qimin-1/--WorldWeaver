/**
 * The coding capability contract (WH-SPEC-001 §36.4, §49.10, §35.7).
 *
 * This file is the whole point of the Region Bundle idea, so it contains no provider name at all.
 * Pi, DSH and OpenCode are interchangeable behind `CodeTaskProvider`; the task protocol, the
 * events, the verification and the UI do not change when the provider does.
 *
 * A coding task is asynchronous by nature: it runs for minutes, may need to be cancelled, and can
 * lose its connection. So the contract is built around an operation handle rather than a single
 * call, and it separates three things the spec insists on distinguishing:
 *
 *   - the provider's own state (`queued`/`running`/`succeeded`) — E1 evidence;
 *   - the artifacts it produced (a diff, a test report) — evidence that can be verified;
 *   - whether the WORK is correct, which is a separate verification step (§13).
 */

import { isAbsolute, relative, resolve, sep } from 'node:path';

import { ProtocolError } from '@world-harness/protocol';

/** What a caller asks for. Provider-neutral by construction. */
export interface CodeTaskRequest {
  /** Opaque task id from the world; also the idempotency basis. */
  readonly taskId: string;
  /** Plain-language goal. The provider decides how to interpret it. */
  readonly goal: string;
  /** Repository and branch the provider may touch. */
  readonly repository: string;
  readonly branch: string;
  /** Absolute path inside the allowed workspace root. Validated by the provider. */
  readonly workspacePath: string;
  /** Files the provider must not modify, relative to the workspace. */
  readonly protectedPaths?: readonly string[];
  /** Test command the provider is expected to run, when the task specifies one. */
  readonly testCommand?: string;
  /** Hard wall-clock ceiling; the provider must stop at this point. */
  readonly deadlineMs?: number;
  /** Maximum model spend in minor units, when the provider meters it. */
  readonly maxCostMinor?: number;
}

export type CodeTaskStatus =
  'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';

/** A file change the provider made or proposes. */
export interface CodeChange {
  readonly path: string;
  readonly kind: 'added' | 'modified' | 'deleted';
  /** Unified diff, bounded by the provider. */
  readonly diff: string;
  /** Content hash of the resulting file, so a verifier can compare. */
  readonly contentHash?: string;
}

export interface CodeTaskState {
  readonly operationId: string;
  readonly status: CodeTaskStatus;
  /** Human-readable progress line; never the model's private reasoning. */
  readonly progress: string | null;
  readonly changes: readonly CodeChange[];
  /** Command output the provider ran (tests, build), bounded. */
  readonly commandOutput?: readonly {
    readonly command: string;
    readonly exitCode: number;
    readonly tail: string;
  }[];
  /** Model spend reported by the provider, in minor units. */
  readonly costMinor: number | null;
  /** Why it failed or is unknown. */
  readonly detail?: string;
  readonly startedAt: string;
  readonly finishedAt: string | null;
}

/**
 * The provider port.
 *
 * `start` returns as soon as the provider has accepted the work; `status` is polled; `cancel` asks
 * politely and then the caller reconciles. This shape is what lets a provider crash without losing
 * the task: the handle survives, and `status` reports `unknown` rather than a lie.
 */
export interface CodeTaskProvider {
  /** Stable slug for the usage ledger and the UI. Not a vendor branch anywhere else. */
  readonly slug: string;
  /** Provider version, for the region version record. */
  readonly version: string;

  /** Accept a task. Must be idempotent for the same `taskId`. */
  start(request: CodeTaskRequest): Promise<{ readonly operationId: string }>;

  /** Current state. Must never claim success it cannot evidence. */
  status(operationId: string): Promise<CodeTaskState>;

  /** Request cancellation; the caller must then confirm via `status`. */
  cancel(operationId: string): Promise<void>;

  /** Cheap liveness probe; must not consume model quota. */
  health(): Promise<{
    readonly state: 'healthy' | 'degraded' | 'unhealthy';
    readonly detail?: string;
  }>;
}

// ---------------------------------------------------------------------------
// Validation shared by every provider
// ---------------------------------------------------------------------------

/** Repository coordinates: `owner/name`, no protocol, no credentials. */
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/** Branch names: a conservative subset of git's rules. */
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

/**
 * Validate a request before any provider sees it.
 *
 * The workspace check is the important one: `workspacePath` must be ABSOLUTE and must not contain
 * `..`, because a provider that happily `cd`s into an arbitrary directory would give a coding agent
 * the run of the host. The provider additionally enforces its own root; this is defence in depth.
 */
export function validateCodeTaskRequest(request: CodeTaskRequest, allowedRoot: string): void {
  if (request.taskId.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'taskId is required');
  }
  if (request.goal.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'goal is required');
  }
  if (!REPO_RE.test(request.repository)) {
    throw new ProtocolError('VALIDATION_FAILED', 'repository must look like owner/name', {
      details: { received: request.repository.slice(0, 128) },
    });
  }
  if (!BRANCH_RE.test(request.branch)) {
    throw new ProtocolError('VALIDATION_FAILED', 'branch name is not acceptable', {
      details: { received: request.branch.slice(0, 128) },
    });
  }
  if (!isAbsolute(request.workspacePath)) {
    throw new ProtocolError('VALIDATION_FAILED', 'workspacePath must be absolute');
  }
  if (request.workspacePath.split('/').includes('..')) {
    throw new ProtocolError('VALIDATION_FAILED', 'workspacePath must not contain ..');
  }
  const workspaceRelative = relative(resolve(allowedRoot), resolve(request.workspacePath));
  if (
    workspaceRelative === '..' ||
    workspaceRelative.startsWith(`..${sep}`) ||
    isAbsolute(workspaceRelative)
  ) {
    throw new ProtocolError(
      'PERMISSION_DENIED',
      'workspacePath is outside the workspace root this region may touch',
      { details: { allowed_root: allowedRoot } },
    );
  }
  if (
    request.protectedPaths !== undefined &&
    request.protectedPaths.some((path) => isAbsolute(path) || /(^|[\\/])\.\.([\\/]|$)/.test(path))
  ) {
    throw new ProtocolError('VALIDATION_FAILED', 'protectedPaths must not contain ..');
  }
  if (request.deadlineMs !== undefined && request.deadlineMs <= Date.now()) {
    throw new ProtocolError('VALIDATION_FAILED', 'deadline has already passed');
  }
}

/** True when a change touches a protected path — a verification failure, not just a warning. */
export function touchesProtected(
  changes: readonly CodeChange[],
  protectedPaths: readonly string[],
): readonly string[] {
  const blocked = new Set(protectedPaths);
  return changes
    .map((change) => change.path)
    .filter(
      (path) =>
        blocked.has(path) ||
        protectedPaths.some((prefix) =>
          path.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`),
        ),
    );
}

// ---------------------------------------------------------------------------
// Fake provider (§31.5, §35.7)
// ---------------------------------------------------------------------------

export type FakeScriptStep =
  | { readonly kind: 'progress'; readonly text: string }
  | { readonly kind: 'change'; readonly change: CodeChange }
  | {
      readonly kind: 'command';
      readonly command: string;
      readonly exitCode: number;
      readonly tail: string;
    }
  | {
      readonly kind: 'finish';
      readonly status: Extract<CodeTaskStatus, 'succeeded' | 'failed' | 'unknown'>;
      readonly detail?: string;
    }
  | { readonly kind: 'fail'; readonly message: string };

/**
 * A deterministic coding provider.
 *
 * Scripted so tests can express "the agent succeeds with a diff and a passing test" or "the agent
 * claims success but the test failed" — the second is the case that catches a system trusting E1
 * evidence (§13.2).
 */
export class FakeCodeProvider implements CodeTaskProvider {
  readonly slug = 'fake-coding';
  readonly version = '1.0.0';

  private readonly operations = new Map<
    string,
    { request: CodeTaskRequest; steps: FakeScriptStep[]; index: number; state: CodeTaskState }
  >();
  private script: FakeScriptStep[] = [];
  private healthState: 'healthy' | 'degraded' | 'unhealthy' = 'healthy';

  constructor(private readonly allowedRoot: string) {}

  /** Set the script for subsequently started tasks. */
  setScript(...steps: FakeScriptStep[]): this {
    this.script = steps;
    return this;
  }

  setHealth(state: 'healthy' | 'degraded' | 'unhealthy'): void {
    this.healthState = state;
  }

  async start(request: CodeTaskRequest): Promise<{ readonly operationId: string }> {
    validateCodeTaskRequest(request, this.allowedRoot);

    // Idempotent: the same task id returns the existing operation rather than starting again.
    for (const [operationId, entry] of this.operations) {
      if (entry.request.taskId === request.taskId) return { operationId };
    }

    const operationId = `op-${request.taskId}`;
    this.operations.set(operationId, {
      request,
      steps: [...this.script],
      index: 0,
      state: {
        operationId,
        status: 'queued',
        progress: null,
        changes: [],
        commandOutput: [],
        costMinor: 0,
        startedAt: new Date().toISOString(),
        finishedAt: null,
      },
    });
    return { operationId };
  }

  async status(operationId: string): Promise<CodeTaskState> {
    const entry = this.operations.get(operationId);
    if (entry === undefined) {
      throw new ProtocolError('VALIDATION_FAILED', 'unknown operation');
    }

    // Advance one step per poll, so a caller sees realistic progress and a test controls the pace.
    const step = entry.steps[entry.index];
    if (step !== undefined && entry.state.status !== 'cancelled') {
      entry.index += 1;
      entry.state = applyStep(entry.state, step);
    } else if (
      step === undefined &&
      (entry.state.status === 'queued' || entry.state.status === 'running')
    ) {
      // Script exhausted while still non-terminal: the provider "crashed" mid-task. Reporting
      // `unknown` is the honest answer and is what forces the caller to reconcile (§6.5).
      entry.state = {
        ...entry.state,
        status: 'unknown',
        detail: 'provider stopped without a result',
        finishedAt: entry.state.finishedAt ?? new Date().toISOString(),
      };
    }

    return entry.state;
  }

  async cancel(operationId: string): Promise<void> {
    const entry = this.operations.get(operationId);
    if (entry === undefined) return;
    entry.state = {
      ...entry.state,
      status: 'cancelled',
      finishedAt: new Date().toISOString(),
      detail: 'cancelled by request',
    };
  }

  async health(): Promise<{
    readonly state: 'healthy' | 'degraded' | 'unhealthy';
    readonly detail?: string;
  }> {
    return this.healthState === 'healthy'
      ? { state: 'healthy' }
      : { state: this.healthState, detail: 'scripted' };
  }
}

function applyStep(state: CodeTaskState, step: FakeScriptStep): CodeTaskState {
  switch (step.kind) {
    case 'progress':
      return { ...state, status: 'running', progress: step.text };
    case 'change':
      return { ...state, status: 'running', changes: [...state.changes, step.change] };
    case 'command':
      return {
        ...state,
        status: 'running',
        commandOutput: [
          ...(state.commandOutput ?? []),
          { command: step.command, exitCode: step.exitCode, tail: step.tail },
        ],
      };
    case 'finish':
      return {
        ...state,
        status: step.status,
        finishedAt: new Date().toISOString(),
        ...(step.detail === undefined ? {} : { detail: step.detail }),
      };
    case 'fail':
      return {
        ...state,
        status: 'failed',
        finishedAt: new Date().toISOString(),
        detail: step.message,
      };
  }
}
