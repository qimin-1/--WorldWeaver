#!/usr/bin/env node
/** Deployed console check: region directory and model API entry point. */

import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const baseUrl = process.env.BASE_URL;
const username = process.env.E2E_USERNAME;
const password = process.env.E2E_PASSWORD;
if (!baseUrl || !username || !password) throw new Error('BASE_URL/E2E credentials required');

const browser = await chromium.launch({
  channel: process.env.E2E_CHANNEL ?? 'chrome',
  headless: true,
});
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await context.newPage();
const consoleErrors = [];
page.on('console', (message) => {
  if (message.type() === 'error') consoleErrors.push(message.text());
});

try {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.locator('input[autocomplete="username"]').fill(username);
  await page.locator('input[autocomplete="current-password"]').fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByRole('button', { name: '更多功能' }).waitFor({ timeout: 15_000 });
  await page.waitForFunction(
    () => globalThis.document.querySelector('.stats')?.textContent?.includes('17') ?? false,
    undefined,
    { timeout: 15_000 },
  );

  await page.getByRole('button', { name: '接入', exact: true }).click();
  await page.getByRole('heading', { name: '模型接入' }).waitFor({ timeout: 15_000 });
  for (const label of ['名称', '标识', 'Base URL', '模型', 'API Key', '最高敏感度']) {
    await page.getByText(label, { exact: true }).waitFor({ timeout: 5_000 });
  }
  await page
    .getByText('正在读取…', { exact: true })
    .waitFor({ state: 'detached', timeout: 15_000 });
  await page.screenshot({ path: 'docs/evidence/connections-panel-1280x800.png' });

  await page.getByRole('button', { name: '关闭详情' }).click();
  await page.getByRole('button', { name: '更多功能' }).click();
  await page.getByRole('menuitem', { name: '创建区域' }).click();
  await page.getByRole('heading', { name: '区域目录' }).waitFor({ timeout: 15_000 });
  await page.getByText('17 当前 · 4 保留', { exact: true }).waitFor({ timeout: 15_000 });
  assert.equal(await page.locator('.template-card').count(), 17);
  assert.equal(await page.locator('.template-card .chip.ok').count(), 17);
  await page.screenshot({ path: 'docs/evidence/region-directory-1280x800.png' });

  const projection = await page.evaluate(async () => {
    const response = await globalThis.fetch('/api/v1/world/projection', {
      credentials: 'same-origin',
    });
    return response.json();
  });
  assert.equal(projection.world.regions.length, 17);
  assert.ok(
    projection.world.regions.every((region) => region.state === 'active'),
    'every current region must be active',
  );

  assert.deepEqual(consoleErrors, []);
  console.log(
    JSON.stringify({
      ok: true,
      regions: projection.world.regions.length,
      templates: 17,
      consoleErrors,
    }),
  );
} finally {
  await browser.close();
}
