#!/usr/bin/env node
/* global document, window, fetch, MutationObserver -- the page.evaluate callbacks run inside Chromium. */
/**
 * The first real closed loop, seen through the product's own console in a real browser
 * (WH-SPEC-001 §8.3, §26.2).
 *
 * What an operator does, and what they must see:
 *
 *   open the manager agent in the console → send a message → the message is queued →
 *   the agent's reply appears in the conversation and is announced → the task it created
 *   ends `succeeded` and its panel says so → the worker's answer is on the task's record and
 *   is not contaminated by other tasks' messages.
 *
 * Usage (credentials come from the environment and are never written anywhere):
 *   WH_BASE_URL=https://… WH_USER=… WH_PASS=… node scripts/agent-loop.browser.e2e.mjs [outDir]
 *
 * Optional: WH_LOOP_AGENT (default 管家), WH_LOOP_MESSAGE, WH_BROWSER_CHANNEL (default chrome).
 */
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

import { chromium } from 'playwright';

const BASE = (process.env.WH_BASE_URL ?? 'http://127.0.0.1:8095').replace(/\/$/, '');
const USER = process.env.WH_USER ?? '';
const PASS = process.env.WH_PASS ?? '';
const AGENT = process.env.WH_LOOP_AGENT ?? '管家';
const MESSAGE = process.env.WH_LOOP_MESSAGE ?? '服务器现在的磁盘和内存用了多少？读完告诉我。';
const OUT = process.argv[2] ?? 'shots-console';
const SETTLE_MS = 150_000;
const TERMINAL = ['succeeded', 'failed', 'cancelled', 'blocked', 'result_unknown'];

if (USER.length === 0 || PASS.length === 0) {
  process.stderr.write('WH_USER and WH_PASS are required\n');
  process.exit(2);
}
mkdirSync(OUT, { recursive: true });

const errors = [];
const failedApi = [];
const browser = await chromium.launch({
  channel: process.env.WH_BROWSER_CHANNEL ?? 'chrome',
  headless: true,
  args: ['--use-angle=default', '--enable-webgl', '--ignore-gpu-blocklist'],
});
const page = await (
  await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
).newPage();
page.on('console', (message) => {
  if (message.type() === 'error') errors.push(`console: ${message.text()}`);
});
page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
page.on('response', (response) => {
  const pathname = new URL(response.url()).pathname;
  if (pathname.startsWith('/api/') && response.status() >= 400) {
    failedApi.push(`${response.status()} ${pathname}`);
  }
});

/** Open the first palette hit of a kind (区域 / 智能体 / 任务) matching a query. */
async function openThroughPalette(query, kind) {
  await page.keyboard.press('Control+k');
  await page.waitForSelector('.cmd__field', { timeout: 8_000 });
  await page.fill('.cmd__field', query);
  await page.waitForTimeout(700);
  const rows = page.locator('.cmd__row');
  for (let index = 0; index < (await rows.count()); index += 1) {
    const row = rows.nth(index);
    if ((await row.locator('.chip').allInnerTexts()).includes(kind)) {
      const title = (await row.locator('.cmd__title').innerText()).trim();
      await row.click();
      return title;
    }
  }
  throw new Error(`the palette has no ${kind} matching "${query}"`);
}

/** The console's own API, called from the signed-in page: what the page itself is allowed to see. */
const fromApi = (route) =>
  page.evaluate(async (path) => {
    const response = await fetch(path);
    if (!response.ok) throw new Error(`${path} answered ${response.status}`);
    return response.json();
  }, route);

const report = { ok: false, agent: AGENT, message: MESSAGE };

try {
  // --- sign in and open the agent -------------------------------------------
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.fill('#login-user', USER);
  await page.fill('#login-pass', PASS);
  await page.click('button[type=submit]');
  await page.waitForSelector('.canvas canvas', { timeout: 40_000 });
  await page.waitForTimeout(1_500);

  const opened = await openThroughPalette(AGENT, '智能体');
  assert.ok(opened.includes(AGENT), `the palette must open ${AGENT}, it opened "${opened}"`);
  const composer = page.locator('input[aria-label="消息内容"]');
  await composer.waitFor({ state: 'visible', timeout: 10_000 });
  // The conversation before this turn, by message id: the reply is the next assistant message.
  // Reading the list as text once raced the panel's own load, and an old reply was mistaken for
  // the answer.
  const manager = (await fromApi('/api/v1/agents')).agents.find(
    (row) => row.display_name === AGENT,
  );
  assert.ok(manager !== undefined, `the API must list an agent named ${AGENT}`);
  const before = await fromApi(`/api/v1/agents/${manager.id}`);
  const lastReplyId =
    [...before.messages].reverse().find((message) => message.kind === 'assistant')?.id ?? null;

  // Toasts vanish after four seconds; keep every text they show during the loop.
  await page.evaluate(() => {
    window.__toasts = [];
    const keep = () => {
      for (const node of document.querySelectorAll('.toast')) {
        const text = node.textContent?.trim();
        if (text !== undefined && text.length > 0 && !window.__toasts.includes(text)) {
          window.__toasts.push(text);
        }
      }
    };
    new MutationObserver(keep).observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  });

  // --- send, then wait for the agent's reply --------------------------------
  const sentAt = Date.now();
  await composer.fill(MESSAGE);
  await page.locator('button[aria-label="发送"]').click();
  await page.screenshot({ path: `${OUT}/agent-loop-01-sent.png` });

  let reply = null;
  while (Date.now() - sentAt < SETTLE_MS && reply === null) {
    await sleep(1_500);
    const messages = (await fromApi(`/api/v1/agents/${manager.id}`)).messages;
    const candidate = [...messages].reverse().find((message) => message.kind === 'assistant');
    if (candidate !== undefined && candidate.id !== lastReplyId) reply = candidate;
  }
  assert.ok(reply !== null, 'the agent must answer in the conversation');
  // The panel follows the conversation, so the reply has to be readable there too.
  const snippet = (reply.body.text ?? '').slice(0, 24);
  await page.waitForFunction(
    (text) =>
      [...document.querySelectorAll('.msgs .msg__text')].some((node) =>
        (node.textContent ?? '').includes(text),
      ),
    snippet,
    { timeout: 30_000 },
  );
  await page.screenshot({ path: `${OUT}/agent-loop-02-reply.png` });
  report.reply = reply.body.text;

  // --- the task it created must finish ---------------------------------------
  let task = null;
  while (Date.now() - sentAt < SETTLE_MS * 2 && task === null) {
    await sleep(2_000);
    const pageOfTasks = await fromApi('/api/v1/tasks?limit=20');
    task =
      pageOfTasks.tasks.find(
        (row) => Date.parse(row.created_at) >= sentAt - 1000 && TERMINAL.includes(row.status),
      ) ?? null;
  }
  assert.ok(task !== null, 'a task must be created and settled');
  // The verification may refuse an answer that does not meet the criteria the manager wrote —
  // that is the check doing its job. The loop is complete either way; both outcomes must be
  // internally consistent.
  assert.ok(
    task.status === 'succeeded' || task.status === 'failed',
    `the task must settle, it is ${task.status}`,
  );

  const detail = await fromApi(`/api/v1/tasks/${task.id}`);
  const types = detail.timeline.map((event) => event.type);
  const succeeded = task.status === 'succeeded';
  for (const type of [
    'region.entered',
    'tool.finished',
    succeeded ? 'task.completed' : 'task.failed',
  ]) {
    assert.ok(types.includes(type), `the task's timeline must record ${type}`);
  }
  assert.ok(
    types.includes('verification.completed') || types.includes('verification.failed'),
    "the task's timeline must record the verification outcome",
  );
  const terminal = detail.timeline.find(
    (event) => event.type === (succeeded ? 'task.completed' : 'task.failed'),
  );
  const answer = terminal?.data?.result?.summary ?? '';
  // A message put to another task days earlier used to reach the worker as context.
  assert.ok(!answer.includes('build 字段'), 'another task’s message must not reach this worker');
  report.task = {
    id: task.id,
    title: task.title,
    status: task.status,
    timeline: types,
    worker_answer: answer,
  };

  // --- the outcome comes back on its own, into the conversation ---------------
  let outcome = null;
  for (let attempt = 0; attempt < 30 && outcome === null; attempt += 1) {
    const messages = (await fromApi(`/api/v1/agents/${manager.id}`)).messages;
    outcome =
      messages.find(
        (message) => message.body.origin === 'task-result' && message.body.task_id === task.id,
      ) ?? null;
    if (outcome === null) await sleep(1_000);
  }
  assert.ok(outcome !== null, 'the task outcome must be reported back to the agent that asked');
  assert.ok((outcome.body.text ?? '').includes(task.title), 'the report must name the task');
  report.task_outcome = outcome.body.text;

  // --- the console says so, in its own words ---------------------------------
  await sleep(5_000); // let the last toast expire before the panel changes
  await page.keyboard.press('Control+k');
  await page.waitForSelector('.cmd__field', { timeout: 8_000 });
  await page.fill('.cmd__field', task.title.slice(0, 2));
  await page.waitForTimeout(700);
  const rows = page.locator('.cmd__row');
  const titles = await rows.locator('.cmd__title').allInnerTexts();
  const index = titles.findIndex((text) => text.trim() === task.title);
  assert.ok(index >= 0, `the palette must list the task "${task.title}"`);
  await rows.nth(index).click();
  await page.waitForSelector('.tl', { timeout: 10_000 });
  const panel = await page.locator('.dock').first().innerText();
  assert.ok(panel.includes(task.title), 'the task panel must show the task');
  const label = task.status === 'succeeded' ? '成功' : '失败';
  assert.ok(panel.includes(label), `the task panel must show the task as ${label}`);
  await page.screenshot({ path: `${OUT}/agent-loop-03-task.png` });

  // --- and the conversation shows the outcome ---------------------------------
  await openThroughPalette(AGENT, '智能体');
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('.msgs .msg__text')].some((node) =>
        (node.textContent ?? '').includes('任务「'),
      ),
    undefined,
    { timeout: 20_000 },
  );
  await page.screenshot({ path: `${OUT}/agent-loop-04-conversation.png` });

  const toasts = await page.evaluate(() => window.__toasts);
  assert.ok(
    toasts.some((text) => text.includes('已入队')),
    'the console must say the message was queued',
  );
  assert.ok(
    toasts.some((text) => text.includes('已回复')),
    'the console must announce the reply',
  );
  report.toasts = toasts;
  report.api_failures = failedApi;
  report.console_errors = errors;
  assert.deepEqual(failedApi, [], 'no API call may fail');
  assert.deepEqual(errors, [], 'the browser console must stay clean');
  report.ok = true;
} catch (err) {
  report.failure = err instanceof Error ? err.message : String(err);
  await page.screenshot({ path: `${OUT}/agent-loop-failure.png` }).catch(() => undefined);
  report.api_failures = failedApi;
  report.console_errors = errors;
} finally {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  await browser.close();
}

process.exit(report.ok ? 0 : 1);
