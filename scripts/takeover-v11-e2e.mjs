#!/usr/bin/env node
/** Public v1.1.0 discovery + replica browser acceptance against a synthetic owner identity. */

import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const baseUrl = process.env.BASE_URL;
const username = process.env.E2E_USERNAME;
const password = process.env.E2E_PASSWORD;
const queryName = process.env.E2E_DISCOVERY_NAME;
if (!baseUrl || !username || !password || !queryName) throw new Error('E2E configuration required');
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await context.newPage();
const consoleErrors = [];
page.on('console', (message) => {
  if (message.type() === 'error') consoleErrors.push(message.text());
});
page.on('dialog', (dialog) => void dialog.accept());

async function click(name) {
  const button = page.getByRole('button', { name, exact: true });
  await button.waitFor({ state: 'visible', timeout: 20_000 });
  await button.click();
}

try {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.locator('input[autocomplete="username"]').fill(username);
  await page.locator('input[autocomplete="current-password"]').fill(password);
  await click('登录');
  await click('工作');
  await page.getByRole('textbox', { name: '查询名称' }).fill(queryName);
  await page
    .getByRole('textbox', { name: '能力需求' })
    .fill('earendil works pi coding agent RPC SDK TypeScript isolated workspace');
  await click('搜索并评估');
  await page.getByText(/搜索 .* 个去重候选/).waitFor({ timeout: 120_000 });
  const proposal = page.locator('article').filter({ hasText: 'earendil-works/pi' }).first();
  await proposal.waitFor();
  await proposal.scrollIntoViewIfNeeded();
  const proposalText = await proposal.innerText();
  const discoveryScore = Number(proposalText.match(/得分 (\d+)/)?.[1]);
  assert.ok(Number.isInteger(discoveryScore) && discoveryScore > 0 && discoveryScore <= 100);
  assert.equal(await proposal.locator('.dims li').count(), 13);
  assert.match(proposalText, /fb0fe823/);
  await page.screenshot({ path: 'docs/evidence/discovery-real-pi-1280x800.png' });

  await proposal.getByRole('button', { name: '进入复刻评估', exact: true }).click();
  await click('安全审查');
  await click('隔离生成');
  await click('双向契约');
  await click('独立核验');
  await click('用户批准');
  await click('10% 灰度');
  await click('回滚');
  await page.locator('.message.ok').filter({ hasText: '已回滚。' }).waitFor({ timeout: 15_000 });
  await page.screenshot({ path: 'docs/evidence/replica-rollback-1280x800.png' });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: 'docs/evidence/replica-mobile-390x844.png' });
  assert.deepEqual(consoleErrors, []);
  console.log(
    JSON.stringify({ ok: true, discoveryScore, replica: 'rolled_back', consoleErrors }, null, 2),
  );
} catch (error) {
  console.error('v1.1 dock:', await page.locator('.dock').innerText());
  console.error('v1.1 console errors:', consoleErrors);
  await page.screenshot({ path: 'docs/evidence/v11-flow-failure.png' });
  throw error;
} finally {
  await context.close();
  await browser.close();
}
