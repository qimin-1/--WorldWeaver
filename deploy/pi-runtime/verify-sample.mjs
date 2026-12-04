#!/usr/bin/env node
/* global process, console, setTimeout -- Node.js verification entry point. */
/** Real Pi v1.7.0 + deterministic loopback model + synthetic repository verification. */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Pool } from 'pg';

const runtimeDir = dirname(fileURLToPath(import.meta.url));
process.env.WH_PI_TEST_KEY ??= randomUUID();
const projectRoot = process.env.WH_PROJECT_ROOT ?? resolve(runtimeDir, '../..');
const {
  FilePiOperationStore,
  DatabasePiOperationStore,
  OfficialPiClient,
  PiCodeProvider,
  PI_BUNDLE,
  resolveCurrentPiTaskAttempt,
} = await import(join(projectRoot, 'regions', 'coding', 'dist', 'index.js'));
const { cleanTenant, createDb, tables } = await import(
  join(projectRoot, 'packages', 'events', 'dist', 'index.js')
);

const execFileAsync = promisify(execFile);
const cliPath = join(
  runtimeDir,
  'node_modules',
  '@earendil-works',
  'pi-coding-agent',
  'dist',
  'cli.js',
);
const root = await mkdtemp(join(tmpdir(), 'wh-pi-real-'));
const workspace = join(root, 'synthetic-repository');
const agentDir = join(root, 'agent');
const sessionDir = join(root, 'sessions');
await mkdir(workspace, { recursive: true });
await mkdir(agentDir, { recursive: true });
await writeFile(
  join(workspace, 'answer.test.mjs'),
  "import assert from 'node:assert/strict'; import { readFileSync } from 'node:fs'; import test from 'node:test'; test('Pi wrote the requested evidence', () => assert.equal(readFileSync(new URL('./answer.txt', import.meta.url), 'utf8'), 'pi-rpc-ok\\n'));\n",
);

let holdRequests = false;
let modelRequests = 0;
const server = createServer((request, response) => {
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
    response.writeHead(404).end();
    return;
  }
  let body = '';
  request.on('data', (chunk) => {
    body += chunk;
  });
  request.on('end', () => {
    modelRequests += 1;
    const payload = JSON.parse(body);
    const hasToolResult = payload.messages.some((message) => message.role === 'tool');
    const writeResponse = () => {
      if (response.destroyed) return;
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const delta = hasToolResult
        ? { role: 'assistant', content: 'Created answer.txt.\n' }
        : {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                index: 0,
                id: 'call_write',
                type: 'function',
                function: {
                  name: 'write',
                  arguments: JSON.stringify({ path: 'answer.txt', content: 'pi-rpc-ok\n' }),
                },
              },
            ],
          };
      const chunk = {
        id: 'synthetic',
        object: 'chat.completion.chunk',
        created: 0,
        model: 'synthetic-deterministic',
        choices: [{ index: 0, delta, finish_reason: hasToolResult ? 'stop' : 'tool_calls' }],
      };
      response.write(`data: ${JSON.stringify(chunk)}\n\n`);
      response.end('data: [DONE]\n\n');
    };
    if (holdRequests) setTimeout(writeResponse, 30_000);
    else writeResponse();
  });
});
await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
const address = server.address();
assert.ok(address !== null && typeof address === 'object');
await writeFile(
  join(agentDir, 'models.json'),
  JSON.stringify({
    providers: {
      synthetic: {
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        api: 'openai-completions',
        apiKey: '$WH_PI_TEST_KEY',
        models: [
          {
            id: 'synthetic-deterministic',
            name: 'Synthetic deterministic test model',
            reasoning: false,
            input: ['text'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 32768,
            maxTokens: 4096,
          },
        ],
      },
    },
  }),
);

const connectionString = process.env.WH_TEST_DATABASE_URL;
const pool = connectionString === undefined ? null : new Pool({ connectionString, max: 2 });
const db = pool === null ? null : createDb(pool);
const tenantId = `pi-central-${randomUUID()}`;
let store;
let resolveTaskAttempt;
if (db !== null) {
  await db
    .insert(tables.tenants)
    .values({ id: tenantId, slug: tenantId, displayName: 'Pi central verification' });
  store = new DatabasePiOperationStore(db, tenantId);
  resolveTaskAttempt = resolveCurrentPiTaskAttempt(db, tenantId);
} else {
  store = new FilePiOperationStore(join(root, 'operations.json'));
}
const ensureAttempt = async (taskId) => {
  if (db === null) return;
  const attemptId = randomUUID();
  await db.insert(tables.taskAttempts).values({
    id: attemptId,
    tenantId,
    taskId,
    attemptNo: 1,
    status: 'running',
    startedAt: new Date(),
  });
};
const makeProvider = () =>
  new PiCodeProvider({
    allowedRoot: root,
    store,
    expectedVersion: '1.7.0',
    idleTimeoutMs: 30_000,
    ...(resolveTaskAttempt === undefined ? {} : { resolveTaskAttempt }),
    createClient: ({ cwd, sessionId }) =>
      new OfficialPiClient({
        cliPath,
        cwd,
        agentDir,
        sessionDir,
        sessionId,
        model: 'synthetic/synthetic-deterministic',
      }),
  });
const provider = makeProvider();
const health = await provider.health();
assert.equal(health.state, 'healthy', health.detail);

try {
  const task = {
    taskId: `real-${randomUUID()}`,
    goal: 'Create answer.txt containing exactly pi-rpc-ok and a newline, then run the declared test.',
    repository: 'synthetic/pi-rpc-sample',
    branch: 'main',
    workspacePath: workspace,
    testCommand: 'node --test answer.test.mjs',
    deadlineMs: Date.now() + 60_000,
  };
  await ensureAttempt(task.taskId);
  const { operationId } = await provider.start(task);
  let state;
  for (let index = 0; index < 300; index += 1) {
    state = await provider.status(operationId);
    if (state.finishedAt !== null) break;
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  assert.equal(state?.status, 'succeeded', state?.detail);
  assert.equal(await readFile(join(workspace, 'answer.txt'), 'utf8'), 'pi-rpc-ok\n');
  const test = await execFileAsync(
    process.execPath,
    ['--test', join(workspace, 'answer.test.mjs')],
    { cwd: workspace, timeout: 15_000 },
  );
  assert.match(test.stdout, /pass 1/);
  const restarted = makeProvider();
  assert.equal((await restarted.status(operationId)).status, 'succeeded');

  const cancelTask = {
    ...task,
    taskId: `cancel-${randomUUID()}`,
    goal: 'Wait for cancellation; do not access anything outside this workspace.',
  };
  holdRequests = true;
  await ensureAttempt(cancelTask.taskId);
  const cancelledOperation = await provider.start(cancelTask);
  await new Promise((resolveWait) => setTimeout(resolveWait, 150));
  await provider.cancel(cancelledOperation.operationId);
  const cancelled = await provider.status(cancelledOperation.operationId);
  assert.equal(cancelled.status, 'cancelled', cancelled.detail);

  if (db !== null) {
    const operations = await db.select().from(tables.toolOperations);
    assert.equal(operations.length, 2);
    assert.ok(operations.every((operation) => operation.taskAttemptId !== null));
    assert.ok(
      !JSON.stringify(operations.map((operation) => operation.lastKnownState)).includes(
        'Create answer.txt',
      ),
    );
  }

  const report = {
    ok: true,
    pi: {
      package: PI_BUNDLE.upstream.name,
      version: provider.version,
      revision: PI_BUNDLE.upstream.revision,
      license: PI_BUNDLE.upstream.license,
    },
    runtime: 'real Pi RPC child; deterministic loopback model; no external model request',
    health,
    operation_id: operationId,
    session_id: (await store.load()).find((item) => item.operationId === operationId)?.sessionId,
    changes: state.changes,
    independent_test: { command: 'node --test answer.test.mjs', exit_code: 0 },
    restart_recovery: 'terminal operation reloaded from disk; no resubmission',
    central_operation_store:
      db === null
        ? 'file fallback for local-only run'
        : 'tool_operations linked to running task_attempts',
    cancellation: { operation_id: cancelledOperation.operationId, status: cancelled.status },
    model_requests: modelRequests,
    workspace: root,
  };
  console.log(JSON.stringify(report, null, 2));
} finally {
  holdRequests = false;
  server.closeAllConnections();
  await new Promise((resolveClose) => server.close(resolveClose));
  if (db !== null) await cleanTenant(db, tenantId);
  if (pool !== null) await pool.end();
}
