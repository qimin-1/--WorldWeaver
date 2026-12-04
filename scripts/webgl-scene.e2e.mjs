#!/usr/bin/env node
/* global document, getComputedStyle, createImageBitmap, fetch, Image -- browser assertions. */
/** Strict-CSP WebGL scene regression: real canvas, visible pixels and working object selection. */

import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { chromium } from 'playwright';

const baseUrl = process.env.BASE_URL;
const username = process.env.E2E_USERNAME;
const password = process.env.E2E_PASSWORD;
if (!baseUrl || !username || !password) throw new Error('BASE_URL/E2E credentials required');

const browser = await chromium.launch({
  channel: process.env.E2E_CHANNEL ?? 'chrome',
  headless: true,
});
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
page.on('console', (message) => {
  if (message.type() === 'error') errors.push(message.text());
});

if (process.env.DEBUG_DIST) {
  const dist = process.env.DEBUG_DIST;
  const candidates = readdirSync(dist)
    .filter((name) => /^prototype-.*\.js$/.test(name))
    .map((name) => ({ name, size: statSync(join(dist, name)).size }))
    .sort((first, second) => second.size - first.size);
  if (candidates.length === 0) throw new Error('DEBUG_DIST has no prototype bundle');
  await page.route('**/assets/*', async (route) => {
    const requested = basename(new URL(route.request().url()).pathname);
    let file = join(dist, requested);
    if (!existsSync(file) && requested.startsWith('prototype-') && requested.endsWith('.js')) {
      file = join(dist, candidates[0].name);
    }
    if (!existsSync(file)) return route.continue();
    return route.fulfill({
      body: readFileSync(file),
      contentType: requested.endsWith('.css') ? 'text/css' : 'application/javascript',
    });
  });
}

try {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.locator('input[autocomplete="username"]').fill(username);
  await page.locator('input[autocomplete="current-password"]').fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  const canvas = page.locator('.scene-canvas canvas');
  await canvas.waitFor({ state: 'visible', timeout: 30_000 });
  await page.waitForTimeout(1200);
  assert.equal(
    await page.locator('.scene-fallback').count(),
    0,
    'WebGL fallback must not be shown',
  );
  const projection = await page.evaluate(async () => {
    const response = await fetch('/api/v1/world/projection', { credentials: 'same-origin' });
    return response.json();
  });
  assert.ok(projection.world.regions.length > 0, 'projection must contain real regions');
  assert.ok(projection.world.agents.length > 0, 'projection must contain real agents');
  const geometry = await canvas.evaluate((node) => ({
    width: node.width,
    height: node.height,
    rect: node.getBoundingClientRect().toJSON(),
    style: getComputedStyle(node).display,
  }));
  assert.ok(geometry.width > 500 && geometry.rect.width > 500, 'canvas must be genuinely visible');

  const screenshot = await page.screenshot({ path: 'docs/evidence/webgl-scene-1280x800.png' });
  const pixels = await page.evaluate(async (base64) => {
    const image = new Image();
    image.src = `data:image/png;base64,${base64}`;
    await image.decode();
    const bitmap = await createImageBitmap(image);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('pixel canvas unavailable');
    context.drawImage(bitmap, 0, 0);
    const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let minimum = 255;
    let maximum = 0;
    let sum = 0;
    const colors = new Set();
    for (let index = 0; index < data.length; index += 16) {
      const luminance = (data[index] + data[index + 1] + data[index + 2]) / 3;
      minimum = Math.min(minimum, luminance);
      maximum = Math.max(maximum, luminance);
      sum += luminance;
      colors.add(`${data[index] >> 4}:${data[index + 1] >> 4}:${data[index + 2] >> 4}`);
    }
    return {
      minimum,
      maximum,
      range: maximum - minimum,
      average: sum / (data.length / 16),
      colorBuckets: colors.size,
    };
  }, screenshot.toString('base64'));
  assert.ok(
    pixels.range > 30 && pixels.colorBuckets > 10,
    `canvas is not visually rendered: ${JSON.stringify(pixels)}`,
  );

  await page.getByRole('button', { name: '更多功能' }).click();
  await page.getByRole('menuitem', { name: '列表视角' }).click();
  const firstAgent = page.locator('.list .row.agent').first();
  await firstAgent.click();
  await page.locator('.dock').waitFor({ state: 'visible' });
  assert.match(await page.locator('.dock').innerText(), /AGENT INSTANCE/);
  await page.screenshot({ path: 'docs/evidence/webgl-agent-1280x800.png' });
  assert.deepEqual(errors, [], `browser errors: ${errors.join('\n')}`);
  console.log(
    JSON.stringify(
      {
        ok: true,
        regions: projection.world.regions.length,
        agents: projection.world.agents.length,
        geometry,
        pixels,
        errors,
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
}
