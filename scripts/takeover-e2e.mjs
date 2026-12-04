#!/usr/bin/env node
/** Full deployed-console wiring check against a disposable test world. */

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
page.on('dialog', (dialog) => void dialog.accept());

async function clickStep(name) {
  const button = page.getByRole('button', { name, exact: true });
  await button.waitFor({ state: 'visible', timeout: 15_000 });
  await button.click();
}

try {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.locator('input[autocomplete="username"]').fill(username);
  await page.locator('input[autocomplete="current-password"]').fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByRole('button', { name: '更多功能' }).waitFor();

  // Agent pause/resume uses the real control API and projection.
  await page.getByRole('button', { name: '更多功能' }).click();
  await page.getByRole('menuitem', { name: '列表视角' }).click();
  await page.locator('.list .row.agent').first().click();
  try {
    await clickStep('暂停智能体');
  } catch (error) {
    console.error('agent panel at pause failure:', await page.locator('.dock').innerText());
    console.error(
      'identity:',
      await page.evaluate(
        async () => (await (await globalThis.fetch('/api/v1/auth/me')).json()).user,
      ),
    );
    console.error(
      'scripts:',
      await page.locator('script[src]').evaluateAll((nodes) => nodes.map((node) => node.src)),
    );
    console.error('agent buttons:', await page.locator('.dock button').allTextContents());
    console.error(
      'pause geometry:',
      await page.getByRole('button', { name: '暂停智能体', exact: true }).evaluate((node) => {
        const view = node.ownerDocument.defaultView;
        if (view === null) throw new Error('button has no browser window');
        const style = view.getComputedStyle(node);
        return {
          text: node.textContent,
          display: style.display,
          visibility: style.visibility,
          rect: node.getBoundingClientRect().toJSON(),
          parentDisplay: view.getComputedStyle(node.parentElement).display,
        };
      }),
    );
    await page.screenshot({ path: 'docs/evidence/takeover-pause-failure.png' });
    throw error;
  }
  await page.getByRole('button', { name: '恢复智能体', exact: true }).waitFor({ timeout: 15_000 });
  await clickStep('恢复智能体');
  await page.getByRole('button', { name: '暂停智能体', exact: true }).waitFor({ timeout: 15_000 });

  // Seed task cancellation: no production effects in this disposable test world.
  const taskLink = page.locator('.strip-link').first();
  if (await taskLink.count()) {
    await taskLink.click();
    const cancel = page.getByRole('button', { name: '取消任务', exact: true });
    if (await cancel.count()) {
      await cancel.click();
      await page
        .getByText(/已取消|取消中|已请求取消/)
        .first()
        .waitFor({ timeout: 15_000 });
    }
  }
  await page.getByRole('button', { name: '关闭详情' }).click();

  // Creator reload/state flow, ending with an actual region row in the projection.
  await page.getByRole('button', { name: '更多功能' }).click();
  await page.getByRole('menuitem', { name: '创建区域' }).click();
  await clickStep('新建演示蓝图');
  await clickStep('批准蓝图');
  await clickStep('生成包');
  await clickStep('运行沙箱');
  await clickStep('推进到灰度');
  await clickStep('激活');
  await page.getByText('已激活。', { exact: true }).waitFor({ timeout: 15_000 });

  const activeRegion = await page.evaluate(async () => {
    const response = await globalThis.fetch('/api/v1/world/projection', {
      credentials: 'same-origin',
    });
    const view = await response.json();
    return view.world.regions.find((region) => region.slug.startsWith('demo-feed-'));
  });
  assert.ok(activeRegion, 'activated region must appear in the world projection');
  assert.equal(activeRegion.state, 'active');

  // Reload proves package/report recovery from the server, not component memory.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: '更多功能' }).click();
  await page.getByRole('menuitem', { name: '创建区域' }).click();
  await page.getByText(/流水线 · demo-feed-/).waitFor({ timeout: 15_000 });
  await clickStep('退役');
  await page.getByText('已按退出计划退役。', { exact: true }).waitFor({ timeout: 15_000 });

  await page.screenshot({ path: 'docs/evidence/takeover-full-flow-1280x800.png' });
  assert.deepEqual(consoleErrors, [], `console errors: ${consoleErrors.join('\n')}`);
  console.log(
    JSON.stringify({ ok: true, activeRegion: activeRegion.slug, consoleErrors }, null, 2),
  );
} finally {
  await context.close();
  await browser.close();
}
