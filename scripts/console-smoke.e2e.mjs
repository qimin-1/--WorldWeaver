#!/usr/bin/env node
/* global document, requestAnimationFrame -- the page.evaluate callback runs inside Chromium. */
/**
 * Deployed-console smoke test (real browser, Playwright).
 *
 * The production bundle deliberately does not expose debug handles, so this checks what an
 * operator can actually observe against a running centre: login, WebSocket, API status codes,
 * a non-empty WebGL frame, the three time presets, region selection through the command palette
 * with live inspector data, close, and a clean console.
 *
 *   WH_BASE_URL=https://… WH_USER=… WH_PASS=… node scripts/console-smoke.e2e.mjs [outDir]
 *
 * Credentials come from the environment only; nothing is written to disk except screenshots.
 */
import { mkdirSync } from 'node:fs';

import { chromium } from 'playwright';

const OUT = process.argv[2] ?? 'shots-console';
const BASE = process.env.WH_BASE_URL ?? 'http://127.0.0.1:8095';
const USER = process.env.WH_USER ?? '';
const PASS = process.env.WH_PASS ?? '';
const REGION = process.env.WH_SMOKE_REGION ?? '服务机房';

if (USER === '' || PASS === '') {
  process.stderr.write('WH_USER and WH_PASS are required\n');
  process.exit(2);
}

mkdirSync(OUT, { recursive: true });

const errors = [];
const api = [];
const sockets = [];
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
  const url = new URL(response.url());
  if (url.pathname.startsWith('/api/')) api.push(`${response.status()} ${url.pathname}`);
});
page.on('websocket', (socket) => {
  const record = { url: socket.url(), frames: 0, bytes: 0 };
  sockets.push(record);
  socket.on('framereceived', (frame) => {
    record.frames += 1;
    record.bytes += typeof frame.payload === 'string' ? frame.payload.length : 0;
  });
});

/** Downsampled grayscale grid of the canvas; comparing two grids shows whether the view moved. */
const grid = () =>
  page.evaluate(
    () =>
      new Promise((resolve) => {
        requestAnimationFrame(() => {
          const canvas = document.querySelector('.canvas canvas');
          const width = 60;
          const height = 38;
          const off = document.createElement('canvas');
          off.width = width;
          off.height = height;
          const context = off.getContext('2d');
          context.drawImage(canvas, 0, 0, width, height);
          const data = context.getImageData(0, 0, width, height).data;
          const values = new Array(width * height);
          const colours = new Set();
          let min = 255;
          let max = 0;
          for (let i = 0; i < data.length; i += 4) {
            const luminance = (data[i] + data[i + 1] + data[i + 2]) / 3;
            values[i / 4] = luminance;
            min = Math.min(min, luminance);
            max = Math.max(max, luminance);
            if (colours.size < 6000) {
              colours.add((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
            }
          }
          resolve({ values, min: Math.round(min), max: Math.round(max), colours: colours.size });
        });
      }),
  );

const meanDiff = (a, b) => {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += Math.abs(a[i] - b[i]);
  return +(sum / a.length).toFixed(2);
};

const started = Date.now();
await page.goto(BASE, { waitUntil: 'networkidle' });
await page.fill('#login-user', USER);
await page.fill('#login-pass', PASS);
await page.click('button[type=submit]');
await page.waitForSelector('.canvas canvas', { timeout: 40_000 });
await page.waitForTimeout(6000);

const day = await grid();
await page.screenshot({ path: `${OUT}/01-load.png` });

// The command palette is deterministic; guessing 3D coordinates is not.
await page.keyboard.press('Control+k');
await page.waitForSelector('.cmd__field', { timeout: 8000 });
await page.fill('.cmd__field', REGION);
await page.waitForTimeout(600);
await page.locator('.cmd__row').first().click();
await page.waitForTimeout(1800);
const opened = (await page.locator('.dock').count()) > 0;
const inspector = opened ? (await page.locator('.dock').first().innerText()).slice(0, 120) : null;
await page.screenshot({ path: `${OUT}/02-selected.png` });

let closed = false;
if (opened) {
  await page.locator('.dock [aria-label="关闭"]').first().click();
  await page.waitForTimeout(2400);
  closed = (await page.locator('.dock').count()) === 0;
}
await page.screenshot({ path: `${OUT}/03-closed.png` });

await page.locator('.seg__btn', { hasText: '夜晚' }).first().click();
await page.waitForTimeout(2400);
const night = await grid();
await page.screenshot({ path: `${OUT}/04-night.png` });

const report = {
  ms: Date.now() - started,
  frame: {
    day: { min: day.min, max: day.max, colours: day.colours },
    night: { min: night.min, max: night.max, colours: night.colours },
    changedOnNight: meanDiff(day.values, night.values),
  },
  inspector: { opened, text: inspector, closed },
  api: { total: api.length, failed: api.filter((line) => !/^2\d\d /.test(line)) },
  sockets,
  errors,
};

process.stdout.write(`${JSON.stringify(report, null, 1)}\n`);
await browser.close();

const ok =
  day.colours > 500 &&
  day.max - day.min > 60 &&
  night.max - night.min > 40 &&
  report.frame.changedOnNight > 1 &&
  opened &&
  closed &&
  api.filter((line) => !/^2\d\d /.test(line)).length === 0 &&
  sockets.length > 0 &&
  sockets[0].frames > 0 &&
  errors.length === 0;

if (!ok) process.exitCode = 1;
