#!/usr/bin/env node
/**
 * Agent inspect + chat end-to-end check (WH-SPEC-001 §26.2, §29.5; acceptance UI-03).
 *
 * Desktop Chromium against a running centre:
 *
 *   1. sign in and switch the map to list view;
 *   2. click the first agent row;
 *   3. assert the panel shows the identity, activity, location, task and step;
 *   4. type a message, send it, and assert the classification notice and the queued message.
 *
 * Usage:
 *   BASE_URL=http://127.0.0.1:8080 E2E_USERNAME=operator E2E_PASSWORD=... \
 *     node scripts/agent-chat.e2e.mjs
 */

import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

import { chromium } from 'playwright';

const BASE_URL = process.env['BASE_URL'];
const USERNAME = process.env['E2E_USERNAME'];
const PASSWORD = process.env['E2E_PASSWORD'];
const CHANNEL = process.env['E2E_CHANNEL'] ?? 'chrome';
const SCREENSHOT = process.env['E2E_SCREENSHOT'] ?? 'docs/evidence/agent-chat-1280x800.png';

if (!BASE_URL || !USERNAME || !PASSWORD) {
  process.stderr.write('BASE_URL, E2E_USERNAME and E2E_PASSWORD are required\n');
  process.exit(2);
}

const browser = await chromium.launch({ channel: CHANNEL, headless: true });
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await context.newPage();

try {
  await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
  await page.locator('input[autocomplete="username"]').waitFor({ state: 'visible' });
  await page.locator('input[autocomplete="username"]').fill(USERNAME);
  await page.locator('input[autocomplete="current-password"]').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();

  await page.getByRole('button', { name: /approvals/i }).waitFor({ state: 'visible' });

  // --- list view -----------------------------------------------------------
  await page.getByRole('button', { name: 'List view' }).click();
  const agentRows = page.locator('.list .row.agent');
  await agentRows.first().waitFor({ state: 'visible', timeout: 15_000 });
  const rowCount = await agentRows.count();
  assert.ok(rowCount > 0, 'the projection must contain at least one agent');

  const firstRow = agentRows.first();
  const rowText = (await firstRow.innerText()).split('\n')[0].trim();
  assert.ok(rowText.length > 0, 'each agent row must name the agent');

  // --- inspect -------------------------------------------------------------
  await firstRow.click();
  const panel = page.locator('.panel-body');
  await panel.waitFor({ state: 'visible' });

  const panelText = await panel.innerText();
  assert.ok(panelText.includes(rowText.split('·')[0].trim()), 'the panel must name the agent');
  const lower = panelText.toLowerCase();
  for (const label of ['location', 'task', 'step', 'last progress']) {
    assert.ok(lower.includes(label), `the panel must show ${label}`);
  }

  // --- chat ----------------------------------------------------------------
  const message = `status check ${Date.now()}`;
  const composer = page.locator('textarea#msg');
  await composer.fill(message);
  await page.getByRole('button', { name: 'Send', exact: true }).click();

  await page.getByText(/Message classified as/).waitFor({ state: 'visible', timeout: 15_000 });
  await page.locator('.messages .text', { hasText: message }).first().waitFor({ state: 'visible' });

  await mkdir(dirname(SCREENSHOT), { recursive: true });
  await page.screenshot({ path: SCREENSHOT, fullPage: false });

  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        viewport: '1280x800',
        channel: CHANNEL,
        agents: rowCount,
        inspected: rowText,
        message,
        screenshot: SCREENSHOT,
      },
      null,
      2,
    )}\n`,
  );
} finally {
  await context.close();
  await browser.close();
}
