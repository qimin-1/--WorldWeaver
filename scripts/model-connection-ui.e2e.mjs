#!/usr/bin/env node
/**
 * Deployed proof for the model API connection (§9, §23.1).
 *
 * Runs against an isolated temporary tenant. The operator path is exercised through the real
 * console: save a provider, probe it, then send an agent message that is answered by the connected
 * provider. The script never prints or stores the synthetic key.
 */

import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const baseUrl = process.env.BASE_URL;
const username = process.env.E2E_USERNAME;
const password = process.env.E2E_PASSWORD;
if (!baseUrl || !username || !password) throw new Error('BASE_URL/E2E credentials required');

const providerSlug = process.env.E2E_PROVIDER_SLUG ?? 'mock-openai-e2e';
const providerName = process.env.E2E_PROVIDER_NAME ?? 'E2E 模型接入';
const providerBaseUrl = process.env.E2E_PROVIDER_BASE_URL ?? 'http://127.0.0.1:18099/v1';
const providerModel = process.env.E2E_PROVIDER_MODEL ?? 'mock-model';
const syntheticKey = process.env.E2E_PROVIDER_KEY ?? ['e2e', 'synthetic', 'key'].join('-');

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

function field(labelText) {
  return page.locator('.field', { hasText: labelText }).locator('input');
}

try {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.locator('input[autocomplete="username"]').fill(username);
  await page.locator('input[autocomplete="current-password"]').fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByRole('button', { name: '更多功能' }).waitFor({ timeout: 20_000 });

  await page.getByRole('button', { name: '更多功能' }).click();
  await page.getByRole('menuitem', { name: '列表视角' }).click();
  await page.getByRole('heading', { name: '世界对象' }).waitFor({ timeout: 10_000 });

  await page.getByRole('button', { name: '接入', exact: true }).click();
  await page.getByRole('heading', { name: '模型接入' }).waitFor({ timeout: 10_000 });
  await page
    .getByText('正在读取…', { exact: true })
    .waitFor({ state: 'detached', timeout: 10_000 });

  await field('名称').fill(providerName);
  await field('标识').fill(providerSlug);
  await field('Base URL').fill(providerBaseUrl);
  await field('模型').fill(providerModel);
  await field('API Key').fill(syntheticKey);
  await page.getByRole('button', { name: '保存接入' }).click();
  await page.getByText(`已接入 ${providerName}`, { exact: true }).waitFor({ timeout: 15_000 });

  const row = page.locator('.row', { hasText: providerName });
  await row.waitFor({ timeout: 10_000 });
  await row.getByRole('button', { name: '测试', exact: true }).click();
  await page.getByText(`${providerName}：正常`, { exact: true }).waitFor({ timeout: 15_000 });
  await row.locator('.chip.ok').waitFor({ timeout: 10_000 });
  await page.getByText(`${providerSlug} / ${providerModel}`, { exact: true }).waitFor({
    timeout: 10_000,
  });
  await page.screenshot({ path: 'docs/evidence/model-connection-e2e-1280x800.png' });

  const providers = await page.evaluate(async () => {
    const response = await globalThis.fetch('/api/v1/models/providers', {
      credentials: 'same-origin',
    });
    return response.json();
  });
  assert.ok(
    providers.providers.some((provider) => provider.slug === providerSlug),
    'provider must be listed',
  );
  assert.equal(
    JSON.stringify(providers).includes(syntheticKey),
    false,
    'provider response must not contain the API key',
  );

  await page.getByRole('button', { name: '关闭详情' }).click();
  await page.locator('.row.agent', { hasText: '接入验证智能体' }).click();
  await page.getByRole('heading', { name: '接入验证智能体', exact: true }).waitFor({
    timeout: 10_000,
  });
  await page.locator('textarea#msg').fill('现在的状态如何？');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await page.getByText('reply from connected provider', { exact: true }).waitFor({
    timeout: 20_000,
  });
  await page.screenshot({ path: 'docs/evidence/model-connection-chat-1280x800.png' });

  const messages = await page.evaluate(async (agentId) => {
    const response = await globalThis.fetch(`/api/v1/agents/${agentId}`, {
      credentials: 'same-origin',
    });
    return response.json();
  }, process.env.E2E_AGENT_ID);
  assert.ok(
    messages.messages.some(
      (message) =>
        message.kind === 'assistant' && message.body.text === 'reply from connected provider',
    ),
    'assistant reply must be stored',
  );

  assert.deepEqual(consoleErrors, []);
  console.log(
    JSON.stringify({
      ok: true,
      provider: providerSlug,
      health: 'healthy',
      reply: 'reply from connected provider',
      consoleErrors,
    }),
  );
} finally {
  await browser.close();
}
