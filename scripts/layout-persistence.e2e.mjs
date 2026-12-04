#!/usr/bin/env node
/* global fetch, document -- browser assertions */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { chromium } from 'playwright';

const baseUrl = process.env.BASE_URL;
const username = process.env.E2E_USERNAME;
const password = process.env.E2E_PASSWORD;
if (!baseUrl || !username || !password) throw new Error('E2E configuration required');
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
page.on('console', (message) => {
  if (message.type() === 'error') errors.push(message.text());
});
const layoutResponses = [];
page.on('response', (response) => {
  if (response.url().includes('/api/v1/world/layout'))
    layoutResponses.push({ status: response.status(), method: response.request().method() });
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

async function loginAndWait() {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.locator('input[autocomplete="username"]').fill(username);
  await page.locator('input[autocomplete="current-password"]').fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.locator('.scene-canvas canvas').waitFor({ state: 'visible', timeout: 30_000 });
  await page.waitForFunction(
    () => document.querySelector('.scene-canvas')?.dataset.regionPositions !== undefined,
  );
}

try {
  await loginAndWait();
  const projection = await page.evaluate(async () => {
    const response = await fetch('/api/v1/world/projection', { credentials: 'same-origin' });
    return response.json();
  });
  const region = projection.world.regions[0];
  assert.ok(region, 'at least one real projection region is required');
  await page.waitForFunction(
    (regionId) =>
      Object.hasOwn(
        JSON.parse(document.querySelector('.scene-canvas')?.dataset.regionPositions ?? '{}'),
        regionId,
      ),
    region.region_id,
    { timeout: 15_000 },
  );
  const initial = await page.locator('.scene-canvas').evaluate((node) => ({
    positions: JSON.parse(node.dataset.regionPositions ?? '{}'),
    camera: node.dataset.camera?.split(',').map(Number) ?? [0, 0],
    scale: Number(node.dataset.cameraScale),
    rect: node.getBoundingClientRect().toJSON(),
  }));
  const position = initial.positions[region.region_id];
  assert.ok(position, 'selected region has a real layout position');
  const start = {
    x: initial.rect.x + position.x * initial.scale + initial.camera[0],
    y: initial.rect.y + position.y * initial.scale + initial.camera[1],
  };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 70, start.y + 35, { steps: 8 });
  const savedWait = page.waitForResponse(
    (response) =>
      response.url().includes('/api/v1/world/layout') && response.request().method() === 'PUT',
    { timeout: 15_000 },
  );
  await page.mouse.up();
  const savedResponse = await savedWait;
  assert.equal(savedResponse.status(), 200);
  const saved = (await savedResponse.json()).layout;
  assert.ok(saved.layout_version >= 1);
  assert.notDeepEqual(
    {
      x: saved.regions.find((item) => item.region_id === region.region_id)?.x,
      y: saved.regions.find((item) => item.region_id === region.region_id)?.y,
    },
    { x: position.x, y: position.y },
    'dragging the building must change only its visual coordinates',
  );

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('.scene-canvas canvas').waitFor({ state: 'visible', timeout: 30_000 });
  await page
    .waitForFunction(
      (version) =>
        Number(document.querySelector('.scene-canvas')?.dataset.layoutVersion) === version,
      saved.layout_version,
    )
    .catch(async (error) => {
      console.error('reload layout diagnostics', {
        dataset: await page.locator('.scene-canvas').evaluate((node) => ({ ...node.dataset })),
        savedVersion: saved.layout_version,
        layoutResponses,
        raw: await page.evaluate(async () =>
          (await fetch('/api/v1/world/layout', { credentials: 'same-origin' })).json(),
        ),
      });
      throw error;
    });
  const restored = await page.evaluate(async (regionId) => {
    const response = await fetch('/api/v1/world/layout', { credentials: 'same-origin' });
    const body = await response.json();
    return body.layout.regions.find((item) => item.region_id === regionId);
  }, region.region_id);
  assert.deepEqual(
    restored,
    saved.regions.find((item) => item.region_id === region.region_id),
  );
  assert.equal(await page.locator('.scene-fallback').count(), 0);
  await page.screenshot({ path: 'docs/evidence/layout-persistence-1280x800.png' });
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify(
      { ok: true, layout_version: saved.layout_version, restored, consoleErrors: errors },
      null,
      2,
    ),
  );
} catch (error) {
  console.error('layout diagnostics', {
    errors,
    dataset: await page.locator('.scene-canvas').evaluate((node) => ({ ...node.dataset })),
    projection: await page.evaluate(async () =>
      (
        await (await fetch('/api/v1/world/projection', { credentials: 'same-origin' })).json()
      ).world.regions.map((region) => region.region_id),
    ),
    fallback: await page.locator('.scene-fallback').allTextContents(),
  });
  await page.screenshot({ path: 'docs/evidence/layout-persistence-failure.png' });
  throw error;
} finally {
  await browser.close();
}
