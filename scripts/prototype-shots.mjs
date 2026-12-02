/* global fetch */
/**
 * Browser acceptance shots for the 2.5D homepage prototype.
 *
 * Usage:
 *   WH_PROTOTYPE_BASE=https://... WH_ADMIN_USER=... WH_ADMIN_PASSWORD=... node scripts/prototype-shots.mjs
 *
 * The credentials come from the environment and are never written to disk or the report. The
 * script logs in through the real API, installs the session cookie, then captures the real
 * projection page — no mocked projection is used.
 */
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright';

const BASE = process.env.WH_PROTOTYPE_BASE;
const USER = process.env.WH_ADMIN_USER;
const PASSWORD = process.env.WH_ADMIN_PASSWORD;
const OUT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'evidence');

if (typeof BASE !== 'string' || typeof USER !== 'string' || typeof PASSWORD !== 'string') {
  throw new Error('WH_PROTOTYPE_BASE, WH_ADMIN_USER and WH_ADMIN_PASSWORD are required');
}

const login = await fetch(`${BASE}/api/v1/auth/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ username: USER, password: PASSWORD }),
});
if (!login.ok) throw new Error(`login failed: ${login.status}`);

const setCookie = login.headers.get('set-cookie') ?? '';
const session = /wh_session=([^;]+)/.exec(setCookie)?.[1];
if (session === undefined) throw new Error('login response did not set wh_session');

await mkdir(OUT, { recursive: true });

const browser = await chromium.launch({
  channel: 'chrome',
  headless: true,
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});

const errors = [];

async function shoot(name, width, height, interact) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    reducedMotion: 'no-preference',
  });
  await context.addCookies([
    { name: 'wh_session', value: session, domain: new URL(BASE).hostname, path: '/' },
  ]);
  const page = await context.newPage();
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`${name}: ${message.text()}`);
  });
  page.on('pageerror', (error) => errors.push(`${name}: ${error.message}`));

  await page.goto(`${BASE}/prototype.html`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(2200);

  const canvas = await page.locator('canvas').count();
  const fallback = await page.locator('.scene-fallback').count();
  const regions = await page
    .locator('.scene-readout')
    .innerText()
    .catch(() => '');
  if (interact !== undefined) {
    await interact(page);
    await page.waitForTimeout(700);
  }

  const file = resolve(OUT, `wwos-home-prototype-${name}.png`);
  await page.screenshot({ path: file, fullPage: false });
  console.log(
    `${name}: canvas=${canvas} fallback=${fallback} readout=${JSON.stringify(regions.trim())} file=${file}`,
  );
  await context.close();
}

await shoot('1440', 1440, 900);
await shoot('1440-dock', 1440, 900, async (page) => {
  // The canvas is hit-tested by Pixi, not the DOM. This point is the first character's body in
  // the 1440 layout; if a projection change moves it, fall back to the approvals dock so the
  // shot still demonstrates the real inspector.
  await page.mouse.click(720, 380);
  await page.waitForTimeout(450);
  const title = await page
    .locator('.dock-title h2')
    .innerText()
    .catch(() => '');
  if (title.length === 0) {
    const approvals = page.getByRole('button', { name: /审批/ }).first();
    if (await approvals.count()) await approvals.click();
  }
  console.log(`dock title: ${title || '(approvals fallback)'}`);
});
await shoot('1440-task', 1440, 900, async (page) => {
  await page.mouse.click(720, 380);
  await page.waitForTimeout(450);
  const taskLink = page.locator('.strip-link').first();
  if (await taskLink.count()) {
    await taskLink.click();
    await page.waitForTimeout(700);
  }
  console.log(
    `task dock: ${await page
      .locator('.dock-title h2')
      .innerText()
      .catch(() => '')}`,
  );
});
await shoot('1024', 1024, 768);
await shoot('390', 390, 844);

// Prove the camera controls move the actual camera, not just an animation frame.
{
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addCookies([
    { name: 'wh_session', value: session, domain: new URL(BASE).hostname, path: '/' },
  ]);
  const page = await context.newPage();
  await page.goto(`${BASE}/prototype.html`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1800);

  const host = page.locator('.scene-canvas');
  const zoomBefore = await host.getAttribute('data-zoom');
  await page.mouse.move(720, 460);
  await page.mouse.wheel(0, -600);
  await page.waitForTimeout(250);
  const zoomAfter = await host.getAttribute('data-zoom');

  const cameraBefore = await host.getAttribute('data-camera');
  await page.mouse.move(640, 460);
  await page.mouse.down();
  await page.mouse.move(760, 520, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(250);
  const cameraAfter = await host.getAttribute('data-camera');

  const zoomChanged = Number(zoomAfter) > Number(zoomBefore);
  const panChanged = cameraAfter !== cameraBefore;
  console.log(
    `interaction: zoom ${zoomBefore} -> ${zoomAfter} (${zoomChanged ? 'ok' : 'FAIL'}), camera ${cameraBefore} -> ${cameraAfter} (${panChanged ? 'ok' : 'FAIL'})`,
  );
  if (!zoomChanged || !panChanged) process.exitCode = 1;
  await context.close();
}

await browser.close();
if (errors.length > 0) {
  console.error('browser errors:');
  for (const error of errors) console.error(`- ${error}`);
  process.exitCode = 1;
} else {
  console.log('browser console: clean');
}
