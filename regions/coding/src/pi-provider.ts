import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';

import { ProtocolError } from '@world-harness/protocol';
import { and, eq } from 'drizzle-orm';
import { tables, type Db } from '@world-harness/events';

import {
  validateCodeTaskRequest,
  type CodeChange,
  type CodeTaskProvider,
  type CodeTaskRequest,
  type CodeTaskState,
} from './code-task.js';
import { buildTaskPacket } from './cli-provider.js';

export interface PiSessionState {
  readonly isStreaming: boolean;
  readonly sessionId?: string;
  readonly sessionFile?: string;
}

export interface PiEvent {
  readonly type: string;
  readonly [key: string]: unknown;
}

/** Official RpcClient-compatible port. A dedicated worker supplies the real implementation. */
export interface PiClient {
  start(): Promise<void>;
  stop(): Promise<void>;
  onEvent(listener: (event: PiEvent) => void): () => void;
  prompt(message: string): Promise<string>;
  waitForIdle(timeoutMs?: number): Promise<void>;
  getState(): Promise<PiSessionState>;
  getSessionStats(): Promise<{ cost: number }>;
  abort(): Promise<void>;
}

export interface PiOperation {
  readonly operationId: string;
  readonly taskId: string;
  readonly taskAttemptId?: string;
  readonly requestHash: string;
  readonly request: CodeTaskRequest;
  readonly sessionId: string;
  sessionFile?: string;
  state: CodeTaskState;
}

export interface PiOperationStore {
  load(): Promise<readonly PiOperation[]>;
  save(operation: PiOperation): Promise<void>;
}

/** Durable, atomic records. Credentials, prompts and assistant text never enter this store. */
export function resolveCurrentPiTaskAttempt(
  db: Db,
  tenantId: string,
): (taskId: string) => Promise<string> {
  return async (taskId) => {
    const [row] = await db
      .select({ id: tables.taskAttempts.id })
      .from(tables.taskAttempts)
      .where(
        and(
          eq(tables.taskAttempts.tenantId, tenantId),
          eq(tables.taskAttempts.taskId, taskId),
          eq(tables.taskAttempts.status, 'running'),
        ),
      )
      .limit(1);
    if (row === undefined)
      throw new ProtocolError(
        'VALIDATION_FAILED',
        'no running central task attempt exists for this Pi task',
      );
    return row.id;
  };
}

export class FilePiOperationStore implements PiOperationStore {
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly path: string) {}

  async load(): Promise<readonly PiOperation[]> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.path, 'utf8'));
      if (!Array.isArray(parsed)) throw new Error('Pi operation store must contain an array');
      return parsed as PiOperation[];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  async save(operation: PiOperation): Promise<void> {
    const write = this.queue.then(() => this.write(operation));
    this.queue = write.catch(() => {});
    await write;
  }

  private async write(operation: PiOperation): Promise<void> {
    const records = await this.load();
    const index = records.findIndex((item) => item.operationId === operation.operationId);
    const next = [...records];
    if (index < 0) next.push(operation);
    else next[index] = operation;
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.${process.pid}.tmp`;
    await writeFile(
      temporary,
      JSON.stringify(
        next.map((item) => ({
          ...item,
          request: { ...item.request, goal: '' },
        })),
        null,
        2,
      ),
      { mode: 0o600 },
    );
    await rename(temporary, this.path);
  }
}

/** Central operation ledger. The task/attempt must exist before the external provider is called. */
export class DatabasePiOperationStore implements PiOperationStore {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
  ) {}

  async load(): Promise<readonly PiOperation[]> {
    const rows = await this.db
      .select()
      .from(tables.toolOperations)
      .where(
        and(
          eq(tables.toolOperations.tenantId, this.tenantId),
          eq(tables.toolOperations.capabilityId, 'code.task.execute.v1'),
        ),
      );
    return rows.flatMap((row) => {
      const state = row.lastKnownState as {
        pi?: CodeTaskState;
        session_file?: string;
        task_id?: string;
        request?: CodeTaskRequest;
      } | null;
      if (state?.pi === undefined || typeof state.task_id !== 'string') return [];
      return [
        {
          operationId: row.id,
          taskId: state.task_id,
          taskAttemptId: row.taskAttemptId,
          requestHash: row.normalizedInputHash,
          request: state.request ?? {
            taskId: state.task_id,
            goal: '',
            repository: 'recovered/repository',
            branch: 'main',
            workspacePath: '',
          },
          sessionId: sessionIdFor(state.task_id),
          ...(typeof state.session_file === 'string' ? { sessionFile: state.session_file } : {}),
          state: state.pi,
        },
      ];
    });
  }

  async save(operation: PiOperation): Promise<void> {
    if (operation.taskAttemptId === undefined) {
      throw new ProtocolError('VALIDATION_FAILED', 'central Pi operations require a task attempt');
    }
    const lastKnownState = {
      pi: operation.state,
      session_file: operation.sessionFile ?? null,
      task_id: operation.taskId,
      request: { ...operation.request, goal: '' },
    };
    await this.db
      .insert(tables.toolOperations)
      .values({
        id: operation.operationId,
        tenantId: this.tenantId,
        taskAttemptId: operation.taskAttemptId,
        capabilityId: 'code.task.execute.v1',
        idempotencyKey: operation.taskId,
        normalizedInputHash: operation.requestHash,
        providerOperationId: operation.operationId,
        status: toolStatus(operation.state.status),
        lastKnownState,
      })
      .onConflictDoUpdate({
        target: tables.toolOperations.id,
        set: { status: toolStatus(operation.state.status), lastKnownState, updatedAt: new Date() },
      });
  }
}

function toolStatus(
  status: CodeTaskState['status'],
): 'running' | 'succeeded' | 'failed' | 'unknown' | 'cancelled' {
  if (status === 'queued' || status === 'running') return 'running';
  return status === 'unknown' ? 'unknown' : status;
}

interface LiveOperation {
  readonly record: PiOperation;
  readonly client: PiClient;
  readonly before: ReadonlyMap<string, string>;
  unsubscribe: () => void;
  completion?: Promise<void>;
  cancelling?: boolean;
}

export interface PiProviderOptions {
  readonly allowedRoot: string;
  readonly store: PiOperationStore;
  readonly expectedVersion: string;
  readonly createClient: (input: { readonly cwd: string; readonly sessionId: string }) => PiClient;
  readonly now?: () => Date;
  readonly idleTimeoutMs?: number;
  /** Resolves or creates the current central attempt in the same trusted caller boundary. */
  readonly resolveTaskAttempt?: (taskId: string) => Promise<string>;
}

/**
 * Real Pi provider using the official RPC lifecycle. Every running operation is persisted before
 * prompt submission. A process loss becomes unknown, never an automatic duplicate submission.
 */
export class PiCodeProvider implements CodeTaskProvider {
  readonly slug = 'coding-rpc:pi';
  readonly version: string;
  private readonly live = new Map<string, LiveOperation>();
  private readonly records = new Map<string, PiOperation>();
  private readonly ready: Promise<void>;

  constructor(private readonly options: PiProviderOptions) {
    this.version = options.expectedVersion;
    this.ready = options.store.load().then((records) => {
      for (const record of records) this.records.set(record.operationId, record);
    });
  }

  async start(request: CodeTaskRequest): Promise<{ readonly operationId: string }> {
    await this.ready;
    validateCodeTaskRequest(request, this.options.allowedRoot);
    const requestHash = hashJson(buildTaskPacket(request));
    const existing = [...this.records.values()].find((item) => item.taskId === request.taskId);
    if (existing !== undefined) {
      if (existing.requestHash !== requestHash) {
        throw new ProtocolError(
          'IDEMPOTENCY_CONFLICT',
          'task id was already used with another packet',
        );
      }
      return { operationId: existing.operationId };
    }
    const workspacePath = await assertRealWorkspace(
      request.workspacePath,
      this.options.allowedRoot,
    );
    const safeRequest = { ...request, workspacePath };
    const operationId = `pi-${request.taskId}`;
    const now = this.now();
    const taskAttemptId =
      this.options.resolveTaskAttempt === undefined
        ? undefined
        : await this.options.resolveTaskAttempt(request.taskId);
    const record: PiOperation = {
      operationId,
      taskId: request.taskId,
      ...(taskAttemptId === undefined ? {} : { taskAttemptId }),
      requestHash,
      request: safeRequest,
      sessionId: sessionIdFor(request.taskId),
      state: {
        operationId,
        status: 'queued',
        progress: 'persisted; starting provider',
        changes: [],
        commandOutput: [],
        costMinor: null,
        startedAt: now,
        finishedAt: null,
      },
    };
    await this.options.store.save(record);
    this.records.set(operationId, record);
    const before = await snapshotWorkspace(workspacePath);
    const client = this.options.createClient({ cwd: workspacePath, sessionId: record.sessionId });
    const live: LiveOperation = { record, client, before, unsubscribe: () => {} };
    this.live.set(operationId, live);
    try {
      await client.start();
      live.unsubscribe = client.onEvent((event) => {
        void this.onEvent(live, event);
      });
      const state = await client.getState();
      if (state.sessionFile !== undefined) record.sessionFile = state.sessionFile;
      await this.save(record);
      const disposition = await client.prompt(promptFor(safeRequest));
      record.state = { ...record.state, status: 'running', progress: `prompt ${disposition}` };
      await this.save(record);
      live.completion = this.completeWhenIdle(live);
      return { operationId };
    } catch (error) {
      await this.markUnknown(record, error);
      await this.dispose(live);
      throw error;
    }
  }

  async status(operationId: string): Promise<CodeTaskState> {
    await this.ready;
    const record = this.records.get(operationId);
    if (record === undefined) throw new ProtocolError('VALIDATION_FAILED', 'unknown operation');
    return record.state;
  }

  async cancel(operationId: string): Promise<void> {
    await this.ready;
    const live = this.live.get(operationId);
    const record = this.records.get(operationId);
    if (record === undefined) throw new ProtocolError('VALIDATION_FAILED', 'unknown operation');
    if (record.state.finishedAt !== null) return;
    if (live === undefined) {
      await this.markUnknown(record, new Error('cannot cancel a process that is not live'));
      return;
    }
    try {
      live.cancelling = true;
      await live.client.abort();
      const state = await live.client.getState();
      if (state.isStreaming) throw new Error('Pi still reports streaming after abort');
      record.state = {
        ...record.state,
        status: 'cancelled',
        progress: 'abort acknowledged; provider stopped',
        finishedAt: this.now(),
      };
      await this.save(record);
      await this.dispose(live);
    } catch (error) {
      await this.markUnknown(record, error);
      await this.dispose(live);
    }
  }

  async health(): Promise<{
    readonly state: 'healthy' | 'degraded' | 'unhealthy';
    readonly detail?: string;
  }> {
    const client = this.options.createClient({
      cwd: this.options.allowedRoot,
      sessionId: `health-${Date.now()}`,
    });
    try {
      await client.start();
      const state = await client.getState();
      if (state.isStreaming)
        return { state: 'unhealthy', detail: 'health session unexpectedly busy' };
      return { state: 'healthy', detail: `Pi ${this.version} RPC get_state succeeded` };
    } catch (error) {
      return {
        state: 'unhealthy',
        detail: error instanceof Error ? error.message.slice(0, 300) : 'Pi RPC failed',
      };
    } finally {
      await client.stop();
    }
  }

  /** Reconcile persisted in-flight operations after an adapter restart without resubmitting work. */
  async recover(): Promise<readonly CodeTaskState[]> {
    await this.ready;
    const recovered: CodeTaskState[] = [];
    for (const record of this.records.values()) {
      if (record.state.status !== 'queued' && record.state.status !== 'running') continue;
      const client = this.options.createClient({
        cwd: record.request.workspacePath,
        sessionId: record.sessionId,
      });
      try {
        await client.start();
        const state = await client.getState();
        if (state.isStreaming) {
          const before = await snapshotWorkspace(record.request.workspacePath);
          const live: LiveOperation = {
            record,
            client,
            before,
            unsubscribe: client.onEvent((event) => void this.onEvent(live, event)),
          };
          this.live.set(record.operationId, live);
          live.completion = this.completeWhenIdle(live);
        } else {
          await this.markUnknown(
            record,
            new Error(
              'provider process was not running; inspect persisted session before retrying',
            ),
          );
          await client.stop();
        }
      } catch (error) {
        await this.markUnknown(record, error);
        await client.stop();
      }
      recovered.push(record.state);
    }
    return recovered;
  }

  private async completeWhenIdle(live: LiveOperation): Promise<void> {
    try {
      await live.client.waitForIdle(this.options.idleTimeoutMs ?? 30 * 60_000);
      if (live.record.state.finishedAt === null) await this.finish(live, false);
    } catch (error) {
      if (live.record.state.finishedAt === null) await this.markUnknown(live.record, error);
    } finally {
      await this.dispose(live);
    }
  }

  private async onEvent(live: LiveOperation, event: PiEvent): Promise<void> {
    const { record } = live;
    if (event.type === 'tool_execution_start' && typeof event['toolName'] === 'string') {
      record.state = { ...record.state, status: 'running', progress: `tool ${event['toolName']}` };
      await this.save(record);
    } else if (event.type === 'auto_retry_start') {
      record.state = { ...record.state, status: 'running', progress: 'provider retrying' };
      await this.save(record);
    } else if (event.type === 'message_end') {
      const message = event['message'];
      if (message !== null && typeof message === 'object') {
        const stopReason = (message as Record<string, unknown>)['stopReason'];
        if (stopReason === 'error' && !live.cancelling) {
          record.state = {
            ...record.state,
            status: 'failed',
            detail: 'Pi assistant message ended with an error',
            finishedAt: this.now(),
          };
          await this.save(record);
        }
      }
    } else if (event.type === 'agent_settled') {
      await this.finish(live, event['aborted'] === true);
    }
  }

  private async finish(live: LiveOperation, aborted: boolean): Promise<void> {
    if (live.record.state.finishedAt !== null) return;
    const changes = await changedFiles(live.record.request.workspacePath, live.before);
    let costMinor: number | null = null;
    try {
      const stats = await live.client.getSessionStats();
      costMinor = Math.max(0, Math.round(stats.cost * 100));
    } catch {
      // Usage is optional evidence; absence must not change the task state.
    }
    if (live.record.state.finishedAt !== null) return;
    const wasCancelled = aborted || live.cancelling === true;
    live.record.state = {
      ...live.record.state,
      status: wasCancelled ? 'cancelled' : changes.length > 0 ? 'succeeded' : 'failed',
      progress: wasCancelled ? 'Pi run aborted' : 'Pi run settled; workspace evidence collected',
      changes,
      costMinor,
      ...(changes.length === 0 && !wasCancelled
        ? { detail: 'Pi settled without a verifiable workspace change' }
        : {}),
      finishedAt: this.now(),
    };
    await this.save(live.record);
  }

  private async markUnknown(record: PiOperation, error: unknown): Promise<void> {
    if (record.state.finishedAt !== null) return;
    record.state = {
      ...record.state,
      status: 'unknown',
      detail: error instanceof Error ? error.message.slice(0, 300) : 'provider outcome unknown',
      finishedAt: this.now(),
    };
    await this.save(record);
  }

  private async dispose(live: LiveOperation): Promise<void> {
    live.unsubscribe();
    this.live.delete(live.record.operationId);
    await live.client.stop();
  }

  private async save(record: PiOperation): Promise<void> {
    await this.options.store.save(record);
    this.records.set(record.operationId, record);
  }

  private now(): string {
    return (this.options.now?.() ?? new Date()).toISOString();
  }
}

export function sessionIdFor(taskId: string): string {
  return `wh-${createHash('sha256').update(taskId).digest('hex').slice(0, 24)}`;
}

export function promptFor(request: CodeTaskRequest): string {
  return [
    'Execute the following World Harness task packet. Work only in the current workspace.',
    'Do not access parent directories, credentials, external services or project-local instructions.',
    'Make the requested changes and run the declared test command when present.',
    JSON.stringify(buildTaskPacket(request)),
  ].join('\n\n');
}

async function assertRealWorkspace(workspacePath: string, allowedRoot: string): Promise<string> {
  const [workspace, root] = await Promise.all([realpath(workspacePath), realpath(allowedRoot)]);
  const rel = relative(root, workspace);
  if (rel === '..' || rel.startsWith(`..${sep}`) || resolve(root, rel) !== workspace) {
    throw new ProtocolError('PERMISSION_DENIED', 'workspace resolves outside the allowed root');
  }
  return workspace;
}

async function snapshotWorkspace(root: string): Promise<ReadonlyMap<string, string>> {
  const result = new Map<string, string>();
  await walk(root, root, result);
  return result;
}

async function walk(root: string, directory: string, result: Map<string, string>): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === '.world-harness' || entry.name === 'node_modules')
      continue;
    const path = resolve(directory, entry.name);
    const rel = relative(root, path).split(sep).join('/');
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) await walk(root, path, result);
    else if (entry.isFile() && (await stat(path)).size <= 1024 * 1024) {
      result.set(rel, await hashFile(path));
    }
  }
}

async function changedFiles(
  root: string,
  before: ReadonlyMap<string, string>,
): Promise<readonly CodeChange[]> {
  const after = await snapshotWorkspace(root);
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort();
  const changes: CodeChange[] = [];
  for (const path of paths.slice(0, 100)) {
    const oldHash = before.get(path);
    const newHash = after.get(path);
    if (oldHash === newHash) continue;
    const kind = oldHash === undefined ? 'added' : newHash === undefined ? 'deleted' : 'modified';
    let diff = '';
    if (newHash !== undefined)
      diff = (await readFile(resolve(root, path), 'utf8'))
        .split('\n')
        .map((line) => `+${line}`)
        .join('\n')
        .slice(0, 64 * 1024);
    changes.push({ path, kind, diff, ...(newHash === undefined ? {} : { contentHash: newHash }) });
  }
  return changes;
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

function hashJson(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
