import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { describeCodeProviderContract } from './contract.js';
import type { CodeTaskRequest } from './code-task.js';
import {
  FilePiOperationStore,
  PiCodeProvider,
  sessionIdFor,
  type PiClient,
  type PiEvent,
  type PiSessionState,
} from './pi-provider.js';
import { JsonlFrameParser, piRpcArgs } from './pi-rpc.js';

class FakePiClient implements PiClient {
  private readonly listeners = new Set<(event: PiEvent) => void>();
  started = false;
  stopped = false;
  aborted = false;
  prompts = 0;
  streaming = false;

  constructor(
    private readonly cwd: string,
    private readonly autoSettle = true,
  ) {}

  async start(): Promise<void> {
    this.started = true;
  }

  async stop(): Promise<void> {
    this.stopped = true;
  }

  onEvent(listener: (event: PiEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async prompt(): Promise<string> {
    this.prompts += 1;
    this.streaming = true;
    if (!this.autoSettle) return 'started';
    writeFileSync(join(this.cwd, 'health.ts'), 'export const healthy = true;\n');
    for (const event of [
      { type: 'agent_start' },
      { type: 'tool_execution_start', toolName: 'write' },
      { type: 'agent_settled', aborted: false },
    ]) {
      for (const listener of this.listeners) await listener(event);
    }
    this.streaming = false;
    return 'started';
  }

  async waitForIdle(): Promise<void> {
    this.streaming = false;
  }

  async getState(): Promise<PiSessionState> {
    return {
      isStreaming: this.streaming,
      sessionId: 'session-1',
      sessionFile: '/tmp/session.jsonl',
    };
  }

  async getSessionStats(): Promise<{ cost: number }> {
    return { cost: 0.125 };
  }

  async abort(): Promise<void> {
    this.aborted = true;
    for (const listener of this.listeners) {
      // Some upstream versions can report settled without the aborted flag; cancellation intent
      // must still win over the concurrent evidence callback.
      await listener({ type: 'agent_settled', aborted: false });
    }
    this.streaming = false;
  }
}

function request(root: string, id: string): CodeTaskRequest {
  const workspacePath = join(root, id);
  mkdirSync(workspacePath, { recursive: true });
  return {
    taskId: id,
    goal: 'create a health module',
    repository: 'acme/service',
    branch: 'feat/health',
    workspacePath,
    testCommand: 'node --test',
  };
}

describeCodeProviderContract('PiCodeProvider (RPC client double)', () => {
  const root = mkdtempSync(join(tmpdir(), 'wh-pi-contract-'));
  const provider = new PiCodeProvider({
    allowedRoot: root,
    store: new FilePiOperationStore(join(root, 'operations.json')),
    expectedVersion: '1.7.0',
    createClient: ({ cwd }) => new FakePiClient(cwd),
  });
  return {
    provider,
    makeRequest: (overrides = {}) => ({
      ...request(root, `task-${Math.random().toString(36).slice(2, 10)}`),
      ...overrides,
    }),
    settle: async (operationId) => {
      for (let index = 0; index < 20; index += 1) {
        const state = await provider.status(operationId);
        if (state.finishedAt !== null) return;
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    },
  };
});

describe('Pi RPC provider evidence and recovery', () => {
  it('persists real file hashes, usage and session metadata without assistant text', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wh-pi-evidence-'));
    const store = new FilePiOperationStore(join(root, 'operations.json'));
    const provider = new PiCodeProvider({
      allowedRoot: root,
      store,
      expectedVersion: '1.7.0',
      createClient: ({ cwd }) => new FakePiClient(cwd),
    });
    const req = request(root, 'evidence');
    const { operationId } = await provider.start(req);
    await provider.start(req);
    for (
      let index = 0;
      index < 20 && (await provider.status(operationId)).finishedAt === null;
      index += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const state = await provider.status(operationId);
    expect(state.status).toBe('succeeded');
    expect(state.changes[0]?.path).toBe('health.ts');
    expect(state.costMinor).toBe(13);
    expect(readFileSync(join(req.workspacePath, 'health.ts'), 'utf8')).toContain('healthy');
    const persisted = readFileSync(join(root, 'operations.json'), 'utf8');
    expect(persisted).toContain('session.jsonl');
    expect(persisted).not.toContain('create a health module');

    const restarted = new PiCodeProvider({
      allowedRoot: root,
      store,
      expectedVersion: '1.7.0',
      createClient: ({ cwd }) => new FakePiClient(cwd),
    });
    expect((await restarted.status(operationId)).status).toBe('succeeded');
  });

  it('redacts legacy task goals from every record when the file store is rewritten', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wh-pi-redaction-'));
    const req = request(root, 'legacy');
    const operation = {
      operationId: 'pi-legacy',
      taskId: 'legacy',
      requestHash: 'locked',
      request: req,
      sessionId: sessionIdFor('legacy'),
      state: {
        operationId: 'pi-legacy',
        status: 'running' as const,
        progress: null,
        changes: [],
        costMinor: null,
        startedAt: new Date().toISOString(),
        finishedAt: null,
      },
    };
    writeFileSync(join(root, 'operations.json'), JSON.stringify([operation]));
    const store = new FilePiOperationStore(join(root, 'operations.json'));
    await store.save({
      ...operation,
      operationId: 'pi-next',
      taskId: 'next',
      request: { ...req, taskId: 'next', goal: 'another sensitive goal' },
    });
    const persisted = readFileSync(join(root, 'operations.json'), 'utf8');
    expect(persisted).not.toContain('create a health module');
    expect(persisted).not.toContain('another sensitive goal');
  });

  it('marks an interrupted running operation unknown instead of submitting it again', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wh-pi-recovery-'));
    const store = new FilePiOperationStore(join(root, 'operations.json'));
    const req = request(root, 'interrupted');
    await store.save({
      operationId: 'pi-interrupted',
      taskId: 'interrupted',
      requestHash: 'locked',
      request: req,
      sessionId: sessionIdFor('interrupted'),
      state: {
        operationId: 'pi-interrupted',
        status: 'running',
        progress: null,
        changes: [],
        costMinor: null,
        startedAt: new Date().toISOString(),
        finishedAt: null,
      },
    });
    let prompts = 0;
    const provider = new PiCodeProvider({
      allowedRoot: root,
      store,
      expectedVersion: '1.7.0',
      createClient: ({ cwd }) => {
        const client = new FakePiClient(cwd);
        client.prompt = async () => {
          prompts += 1;
          return 'started';
        };
        return client;
      },
    });
    const recovered = await provider.recover();
    expect(recovered[0]?.status).toBe('unknown');
    expect(prompts).toBe(0);
  });

  it('does not let a settled callback overwrite a real cancellation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wh-pi-cancel-'));
    const clients: FakePiClient[] = [];
    const provider = new PiCodeProvider({
      allowedRoot: root,
      store: new FilePiOperationStore(join(root, 'operations.json')),
      expectedVersion: '1.7.0',
      createClient: ({ cwd }) => {
        const client = new FakePiClient(cwd, false);
        clients.push(client);
        return client;
      },
    });
    const { operationId } = await provider.start(request(root, 'cancel-race'));
    await provider.cancel(operationId);
    expect(clients[0]?.aborted).toBe(true);
    expect((await provider.status(operationId)).status).toBe('cancelled');
  });

  it('serialises concurrent operation-store writes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wh-pi-store-'));
    const store = new FilePiOperationStore(join(root, 'operations.json'));
    const first = request(root, 'first');
    const second = request(root, 'second');
    const base = {
      requestHash: 'x',
      sessionId: 's',
      state: {
        status: 'queued' as const,
        progress: null,
        changes: [],
        costMinor: null,
        startedAt: new Date().toISOString(),
        finishedAt: null,
      },
    };
    await Promise.all([
      store.save({
        ...base,
        operationId: 'one',
        taskId: 'one',
        request: first,
        state: { ...base.state, operationId: 'one' },
      }),
      store.save({
        ...base,
        operationId: 'two',
        taskId: 'two',
        request: second,
        state: { ...base.state, operationId: 'two' },
      }),
    ]);
    expect(await store.load()).toHaveLength(2);
  });
});

describe('Pi v1.7.0 protocol lock', () => {
  it('uses official RPC flags with no discovered resources or startup network', () => {
    const args = piRpcArgs({ sessionId: 'abc', sessionDir: '/sessions', agentDir: '/agent' });
    expect(args).toContain('--mode');
    expect(args).toContain('rpc');
    expect(args).toContain('--no-extensions');
    expect(args).toContain('--no-mcp');
    expect(args).toContain('--no-approve');
    expect(args).toContain('--offline');
    expect(args).not.toContain('task');
  });

  it('parses split JSONL records and preserves Unicode line separators in strings', () => {
    const parser = new JsonlFrameParser();
    const second = JSON.stringify({ type: 'message_update', text: 'a\u2028b' });
    assert.deepEqual(parser.push(`{"type":"agent_start"}\n${second.slice(0, 20)}`), [
      { type: 'agent_start' },
    ]);
    const records = parser.push(`${second.slice(20)}\n`);
    expect(records).toHaveLength(1);
    expect((records[0] as PiEvent)['text']).toBe('a\u2028b');
  });
});
