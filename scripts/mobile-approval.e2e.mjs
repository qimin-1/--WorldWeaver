#!/usr/bin/env node
/* global document, fetch, window -- the page.evaluate callbacks run inside Chromium. */
/**
 * Mobile approval end-to-end check (WH-SPEC-001 §29.3, §44 UI-07).
 *
 * Runs a real Chromium (system Chrome/Edge channel, no bundled browser download) at a 390×844
 * touch viewport against a running centre:
 *
 *   1. sign in through the form;
 *   2. open the approval centre by tapping the counter chip;
 *   3. verify the preview is visible and the panel does not overflow the viewport;
 *   4. verify every button in the panel is a usable touch target (≥ 36×36 CSS px);
 *   5. tap "Approve exactly this" and wait until the server no longer lists that approval.
 *
 * If the world has no approval waiting, the script asks the API to prepare a simulated high-risk
 * action first — the same route the safety lab uses — so the check is self-contained.
 *
 * Usage:
 *   BASE_URL=http://127.0.0.1:8080 E2E_USERNAME=operator E2E_PASSWORD=... node scripts/mobile-approval.e2e.mjs
 * Optional: E2E_CHANNEL=chrome|msedge (default chrome), E2E_SCREENSHOT=<path>.
 */

import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

import { chromium } from 'playwright';

const BASE_URL = process.env['BASE_URL'];
const USERNAME = process.env['E2E_USERNAME'];
const PASSWORD = process.env['E2E_PASSWORD'];
const CHANNEL = process.env['E2E_CHANNEL'] ?? 'chrome';
const SCREENSHOT = process.env['E2E_SCREENSHOT'] ?? 'docs/evidence/mobile-approval-390x844.png';

if (!BASE_URL || !USERNAME || !PASSWORD) {
  process.stderr.write('BASE_URL, E2E_USERNAME and E2E_PASSWORD are required\n');
  process.exit(2);
}

const browser = await chromium.launch({ channel: CHANNEL, headless: true });
const context = await browser.newContext({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 1,
  isMobile: true,
  hasTouch: true,
});
const page = await context.newPage();

try {
  await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });

  // --- sign in -------------------------------------------------------------
  const username = page.locator('input[autocomplete="username"]');
  await username.waitFor({ state: 'visible', timeout: 15_000 });
  await username.fill(USERNAME);
  await page.locator('input[autocomplete="current-password"]').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).tap();

  const approvalsChip = page.getByRole('button', { name: /approvals/i });
  await approvalsChip.waitFor({ state: 'visible', timeout: 15_000 });

  // --- make sure something is waiting -------------------------------------
  const listApprovals = () =>
    page.evaluate(async () => {
      const response = await fetch('/api/v1/approvals', { credentials: 'same-origin' });
      if (response.status !== 200) return { status: response.status, approvals: [] };
      return { status: 200, approvals: (await response.json()).approvals };
    });

  let pending = await listApprovals();
  assert.equal(pending.status, 200, 'approvals API must answer for a signed-in user');

  if (pending.approvals.length === 0) {
    const prepared = await page.evaluate(async () => {
      const response = await fetch('/api/v1/simulations/high-risk/prepare', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          capability: 'server.service.restart.v1',
          parameters: { service: 'synthetic-mobile-check' },
          preview: { service: 'synthetic-mobile-check', note: 'created by the mobile e2e check' },
        }),
      });
      return response.status;
    });
    assert.equal(prepared, 200, 'preparing a simulated action must succeed');
    pending = await listApprovals();
  }

  assert.ok(pending.approvals.length > 0, 'an approval must be waiting before the panel is opened');
  const target = pending.approvals[0];

  // --- open the panel by touch -------------------------------------------
  await approvalsChip.tap();
  await page.getByRole('heading', { name: 'Approvals' }).waitFor({ state: 'visible' });
  // The panel fetches on mount; wait for the row rather than reading the first render.
  await page.locator('.panel-body article.approval').first().waitFor({ state: 'visible' });

  const panel = page.locator('.panel-body');
  const panelText = await panel.innerText();
  assert.match(panelText, new RegExp(target.capability.replaceAll('.', '\\.')));
  assert.ok(panelText.includes('proposal'), 'the proposal hash must be shown before deciding');

  // No horizontal overflow at 390 px: a phone user must not have to pan to reach the buttons.
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(
    overflow.scrollWidth <= overflow.innerWidth + 1,
    `page overflows horizontally: ${overflow.scrollWidth} > ${overflow.innerWidth}`,
  );

  // Touch targets: every visible button inside the panel is at least 36×36 CSS px.
  const smallTargets = await page.evaluate(() => {
    const results = [];
    for (const button of document.querySelectorAll('.panel-body button')) {
      const rect = button.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (rect.width < 36 || rect.height < 36) {
        results.push({ label: (button.textContent ?? '').trim().slice(0, 40), ...rect.toJSON() });
      }
    }
    return results;
  });
  assert.deepEqual(smallTargets, [], `touch targets below 36px: ${JSON.stringify(smallTargets)}`);

  await mkdir(dirname(SCREENSHOT), { recursive: true });
  await page.screenshot({ path: SCREENSHOT, fullPage: false });

  // --- approve by touch ---------------------------------------------------
  await page.getByRole('button', { name: 'Approve exactly this' }).first().tap();

  await page.waitForFunction(
    async (approvalId) => {
      const response = await fetch('/api/v1/approvals', { credentials: 'same-origin' });
      if (response.status !== 200) return false;
      const body = await response.json();
      return !body.approvals.some((approval) => approval.approval_id === approvalId);
    },
    target.approval_id,
    { timeout: 15_000 },
  );

  // The UI reflects it too: the approved article is gone (either an empty state or fewer rows).
  await page.waitForFunction(
    (remaining) => {
      const articles = document.querySelectorAll('.panel-body article.approval').length;
      return articles < remaining;
    },
    pending.approvals.length,
    { timeout: 15_000 },
  );

  const after = await listApprovals();
  assert.ok(
    !after.approvals.some((approval) => approval.approval_id === target.approval_id),
    'the approved approval must not be listed afterwards',
  );

  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        viewport: '390x844',
        channel: CHANNEL,
        approved: target.approval_id,
        capability: target.capability,
        remaining: after.approvals.length,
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
