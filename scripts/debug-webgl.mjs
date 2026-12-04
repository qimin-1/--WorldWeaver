#!/usr/bin/env node
/* global Buffer -- Node.js Buffer used by the network diagnostic route. */
/* global window, document, getComputedStyle, HTMLCanvasElement, CanvasRenderingContext2D, navigator -- page callbacks run in the browser. */
/** Capture the actual browser graphics path without changing production code. */
import { chromium } from 'playwright';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

const baseUrl = process.env.BASE_URL;
const username = process.env.E2E_USERNAME;
const password = process.env.E2E_PASSWORD;
if (!baseUrl || !username || !password) throw new Error('E2E configuration required');
const args = process.argv.includes('--swiftshader') ? ['--enable-unsafe-swiftshader'] : [];
const browser = await chromium.launch({ channel: 'chrome', headless: true, args });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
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
    if (!existsSync(file) && requested.startsWith('prototype-') && requested.endsWith('.js'))
      file = join(dist, candidates[0].name);
    if (!existsSync(file)) return route.continue();
    let body = readFileSync(file);
    if (process.env.INSTRUMENT_FILL === '1' && requested.endsWith('.js')) {
      const source = body.toString('utf8');
      const needle = 'function hr(e,t,s,i=0,n=0,r=0){';
      if (source.includes(needle)) {
        body = Buffer.from(
          source.replace(
            needle,
            `${needle}console.log("WH_FILL_OBJECT",e,"sameWhite",e.texture===zt.WHITE,"resource",e.texture?.source?.resource);`,
          ),
        );
      }
    }
    return route.fulfill({
      body,
      contentType: requested.endsWith('.css') ? 'text/css' : 'application/javascript',
    });
  });
} else if (process.env.DEBUG_BUNDLE) {
  await page.route('**/assets/prototype-*.js', (route) =>
    route.fulfill({ path: process.env.DEBUG_BUNDLE, contentType: 'application/javascript' }),
  );
} else if (process.env.INSTRUMENT_ORIGINAL === '1') {
  await page.route('**/assets/prototype-*.js', async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    const needle = 'catch{h=null,i.value=!0;return';
    if (!body.includes(needle)) throw new Error('original canvas catch not found');
    await route.fulfill({
      response,
      body: body.replace(
        needle,
        'catch(e){console.error("WH_CANVAS_ORIGINAL",e),h=null,i.value=!0;return',
      ),
    });
  });
}
await page.addInitScript(() => {
  const contexts = [];
  const original = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, ...args) {
    const context = original.call(this, type, ...args);
    contexts.push({ type, supported: context !== null });
    return context;
  };
  window.__graphicsContexts = contexts;
  window.__patternFailures = [];
  const createPattern = CanvasRenderingContext2D.prototype.createPattern;
  CanvasRenderingContext2D.prototype.createPattern = function (image, ...args) {
    if (!image) {
      window.__patternFailures.push({
        value: String(image),
        type: typeof image,
        stack: new Error().stack,
      });
    }
    return createPattern.call(this, image, ...args);
  };
});
const errors = [];
const logs = [];
page.on('pageerror', (error) => errors.push(error.stack ?? error.message));
page.on('console', (message) => {
  if (message.text().startsWith('WH_')) logs.push(message.text());
  if (message.type() === 'error')
    errors.push(`${message.text()} @ ${JSON.stringify(message.location())}`);
});
try {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.locator('input[autocomplete="username"]').fill(username);
  await page.locator('input[autocomplete="current-password"]').fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByRole('button', { name: '更多功能' }).waitFor({ timeout: 20_000 });
  await page.waitForTimeout(2000);
  const result = await page.evaluate(() => ({
    contexts: window.__graphicsContexts,
    canvases: [...document.querySelectorAll('canvas')].map((canvas) => ({
      width: canvas.width,
      height: canvas.height,
      visible: canvas.getBoundingClientRect().toJSON(),
    })),
    patternFailures: window.__patternFailures,
    bodyText: document.body.innerText.slice(0, 1000),
    topElement: document.elementFromPoint(640, 30)?.outerHTML.slice(0, 400) ?? null,
    root: (() => {
      const element = document.querySelector('.proto-root');
      if (!element) return null;
      const style = getComputedStyle(element);
      return {
        display: style.display,
        background: style.background,
        color: style.color,
        rect: element.getBoundingClientRect().toJSON(),
      };
    })(),
    fallback: document.querySelector('.scene-fallback')?.textContent ?? null,
    userAgent: navigator.userAgent,
  }));
  console.log(JSON.stringify({ args, ...result, errors, logs }, null, 2));
  await page.screenshot({
    path: args.length ? 'docs/evidence/webgl-swiftshader.png' : 'docs/evidence/webgl-default.png',
  });
} finally {
  await browser.close();
}
