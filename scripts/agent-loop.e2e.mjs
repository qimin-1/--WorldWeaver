#!/usr/bin/env node
/**
 * The first real closed loop, end to end through the product's own API (WH-SPEC-001 §8.3, §8.5,
 * §12.3, §13).
 *
 * Sends one message to an agent, then follows what the runtime does with it until the work is
 * finished, and checks each link of the chain against the API rather than against the agent's
 * own account:
 *
 *   message accepted → the agent answers → a task exists → the task settles (succeeded when the
 *   verification passes, failed when a check does not) → the timeline shows a region entered and
 *   a capability call → an independent verification recorded its checks → the agent is idle again.
 *
 * A failed verification is a complete loop too: the check refused to mark unverified work done.
 * What this script insists on is that the outcome and the records agree with each other.
 *
 * Usage (the credentials come from the environment and are never written to output):
 *   WH_BASE_URL=http://127.0.0.1:8095 WH_USER=... WH_PASS=... node scripts/agent-loop.e2e.mjs
 *
 * Optional: WH_LOOP_ROLE (default `general_manager`), WH_LOOP_MESSAGE, WH_LOOP_TIMEOUT_MS.
 */
/* global fetch -- Node's built-in; the script talks to the centre over HTTP. */

import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

const BASE_URL = (process.env.WH_BASE_URL ?? 'http://127.0.0.1:8095').replace(/\/$/, '');
const USERNAME = process.env.WH_USER ?? '';
const PASSWORD = process.env.WH_PASS ?? '';
const ROLE = process.env.WH_LOOP_ROLE ?? 'general_manager';
const MESSAGE =
  process.env.WH_LOOP_MESSAGE ??
  '看一下目标主机现在的服务器负载（CPU、内存、磁盘），读完把结果告诉我。';
const TIMEOUT_MS = Number(process.env.WH_LOOP_TIMEOUT_MS ?? 240_000);
const POLL_MS = 2_000;

if (USERNAME.length === 0 || PASSWORD.length === 0) {
  process.stderr.write('WH_USER and WH_PASS are required\n');
  process.exit(2);
}

const json = { 'content-type': 'application/json' };
let cookie = '';

/** One authenticated API call. `what` names the call in an error, never a credential. */
async function call(what, method, route, body) {
  const response = await fetch(`${BASE_URL}${route}`, {
    method,
    headers: { ...json, ...(cookie.length === 0 ? {} : { cookie }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${what} answered ${response.status}: ${text.slice(0, 200)}`);
  }
  return text.length === 0 ? {} : JSON.parse(text);
}

const login = await fetch(`${BASE_URL}/api/v1/auth/login`, {
  method: 'POST',
  headers: json,
  body: JSON.stringify({ username: USERNAME, password: PASSWORD }),
});
if (!login.ok) throw new Error(`the login answered ${login.status}`);
cookie = login.headers
  .getSetCookie()
  .map((part) => part.split(';')[0])
  .join('; ');
assert.ok(cookie.length > 0, 'the login must issue a session');

const agents = (await call('agent list', 'GET', '/api/v1/agents')).agents;
const manager = agents.find((agent) => agent.role === ROLE);
assert.ok(manager !== undefined, `no agent with role ${ROLE} exists`);

// --- 1. the message is accepted, not answered inline ------------------------
const sentAt = Date.now();
const accepted = await call('message', 'POST', `/api/v1/agents/${manager.id}/messages`, {
  message: MESSAGE,
});
assert.equal(
  accepted.status,
  'accepted',
  'with the runtime on, a message is queued, not answered inline',
);
console.log(`message accepted (${accepted.kind}), waiting for the runtime`);

// --- 2. follow the reply and the task until both are settled ----------------
let reply = null;
const tasks = new Map();
const deadline = sentAt + TIMEOUT_MS;
while (Date.now() < deadline) {
  const detail = await call('agent detail', 'GET', `/api/v1/agents/${manager.id}`);
  reply =
    detail.messages.find(
      (message) => message.kind === 'assistant' && Date.parse(message.created_at) >= sentAt - 1000,
    ) ?? null;

  const page = await call('task list', 'GET', '/api/v1/tasks?limit=20');
  for (const task of page.tasks) {
    if (Date.parse(task.created_at) >= sentAt - 1000) tasks.set(task.id, task);
  }

  const settled =
    reply !== null &&
    tasks.size > 0 &&
    [...tasks.values()].every((task) => task.finished_at !== null || task.status === 'blocked');
  if (settled) break;
  await sleep(POLL_MS);
}

assert.ok(reply !== null, 'the agent must answer the message');
assert.ok(tasks.size > 0, 'the agent must turn the request into a task');
const elapsed = ((Date.now() - sentAt) / 1000).toFixed(1);

// --- 3. check the chain link by link ----------------------------------------
const report = {
  ok: true,
  elapsed_seconds: Number(elapsed),
  agent: manager.display_name,
  message: MESSAGE,
  reply: reply.body.text,
  reply_route: `${reply.body.provider_slug} / ${reply.body.model}`,
  tasks: [],
};

for (const [index, task] of [...tasks.values()].entries()) {
  assert.ok(
    task.status === 'succeeded' || task.status === 'failed',
    `task "${task.title}" must settle, it is ${task.status}`,
  );
  const succeeded = task.status === 'succeeded';
  const { attempts, timeline } = await call('task detail', 'GET', `/api/v1/tasks/${task.id}`);

  const types = timeline.map((event) => event.type);
  const expectEvent = (type) =>
    assert.ok(
      types.includes(type),
      `the task timeline must record ${type}; it has ${types.join(', ')}`,
    );

  expectEvent('task.dispatched');
  expectEvent('task.started');
  expectEvent('region.entered');
  expectEvent('tool.finished');
  expectEvent('verification.started');
  if (succeeded) {
    expectEvent('verification.completed');
  } else {
    // A verification that did not pass records `verification.failed`; one that could not reach a
    // verdict records `verification.completed` with conclusion `inconclusive`. Either is a
    // finished verification, and the conclusion is checked below.
    assert.ok(
      types.includes('verification.failed') || types.includes('verification.completed'),
      `the task timeline must record the verification outcome; it has ${types.join(', ')}`,
    );
  }
  expectEvent(succeeded ? 'task.completed' : 'task.failed');

  const entered = timeline.find((event) => event.type === 'region.entered');
  const called = timeline.filter((event) => event.type === 'tool.finished');
  assert.ok(task.finished_at !== null, 'a settled task is finished');

  const { verifications } = await call(
    'verifications',
    'GET',
    `/api/v1/verifications?task_id=${task.id}`,
  );
  const verification = verifications[0];
  assert.ok(verification !== undefined, 'a settled task must have a verification on record');
  assert.equal(verification.verifier_principal_id, 'verifier:centre');
  assert.ok(
    succeeded ? verification.conclusion === 'passed' : verification.conclusion !== 'passed',
    `the task status and the verification conclusion must agree: task ${task.status}, conclusion ${verification.conclusion}`,
  );
  const checks = verification.checks.map((check) => ({
    name: check.name,
    passed: check.passed,
    actual: check.actual,
  }));
  // These four hold on the records, whatever the answer says; a failed task fails on the judge,
  // and the judge's check carries the sentence that explains it.
  for (const name of ['answer_present', 'tool_used', 'operations_on_record']) {
    assert.ok(
      checks.some((check) => check.name === name && check.passed),
      `the verification must contain a passing ${name} check; it has ${JSON.stringify(checks)}`,
    );
  }
  if (!succeeded) {
    const failed = checks.filter((check) => !check.passed);
    assert.ok(
      failed.some((check) => check.name === 'answer_grounded' || check.name === 'criteria_met'),
      `a failed task must fail on a judge check; it has ${JSON.stringify(checks)}`,
    );
  }

  report.tasks.push({
    index,
    id: task.id,
    title: task.title,
    status: task.status,
    attempt_id: attempts[0]?.id ?? null,
    // What the presence session granted; the region itself is on the session, not in the event.
    capabilities_granted: entered?.data?.allowed_capabilities ?? [],
    capability_calls: called.map((event) => event.data?.capability ?? event.data),
    timeline: types,
    verification: {
      id: verification.verification_id,
      conclusion: verification.conclusion,
      failure_reason: verification.failure_reason,
      verifier: verification.verifier_principal_id,
      checks,
      evidence: verification.evidence.map((item) => ({ grade: item.grade, source: item.source })),
    },
  });
}

// --- 4. the agent is free again ----------------------------------------------
const after = await call('agent after', 'GET', `/api/v1/agents/${manager.id}`);
assert.equal(after.agent.current_task_id, null, 'the agent must not be left holding a task');
assert.equal(after.agent.status, 'idle', 'the agent must be idle again');

console.log(JSON.stringify(report, null, 2));
process.exit(0);
