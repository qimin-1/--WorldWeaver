#!/usr/bin/env node
import { chromium } from 'playwright';

const baseUrl = process.env.BASE_URL;
const username = process.env.E2E_USERNAME;
const password = process.env.E2E_PASSWORD;
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext();
const page = await context.newPage();
await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
await page.locator('input[autocomplete="username"]').fill(username);
await page.locator('input[autocomplete="current-password"]').fill(password);
await page.getByRole('button', { name: '登录', exact: true }).click();
await page.getByRole('button', { name: '更多功能' }).click();
await page.getByRole('menuitem', { name: '列表视角' }).click();
await page.locator('.list .row.agent').first().click();
await page.locator('.dock').waitFor();
const button = page.locator('button').filter({ hasText: '暂停智能体' }).first();
await button.waitFor({ state: 'attached', timeout: 15_000 });
const result = await button.evaluate((node) => {
  const view = node.ownerDocument.defaultView;
  if (view === null) throw new Error('button has no browser window');
  const style = view.getComputedStyle(node);
  const parent = view.getComputedStyle(node.parentElement);
  return {
    text: node.textContent,
    style: {
      display: style.display,
      visibility: style.visibility,
      opacity: style.opacity,
      position: style.position,
      pointerEvents: style.pointerEvents,
    },
    parent: {
      display: parent.display,
      visibility: parent.visibility,
      opacity: parent.opacity,
      overflow: parent.overflow,
      width: parent.width,
      height: parent.height,
    },
    rect: node.getBoundingClientRect().toJSON(),
    parentRect: node.parentElement.getBoundingClientRect().toJSON(),
    dockRect: node.closest('.dock').getBoundingClientRect().toJSON(),
    ancestors: (() => {
      const rows = [];
      let current = node.parentElement;
      for (let index = 0; current && index < 8; index += 1) {
        const computed = view.getComputedStyle(current);
        rows.push({
          tag: current.tagName,
          className: current.className,
          display: computed.display,
          position: computed.position,
          contain: computed.contain,
          contentVisibility: computed.contentVisibility,
          transform: computed.transform,
          rect: current.getBoundingClientRect().toJSON(),
        });
        current = current.parentElement;
      }
      return rows;
    })(),
  };
});
console.log(JSON.stringify(result, null, 2));
await page.screenshot({ path: 'docs/evidence/debug-pause-button.png' });
await context.close();
await browser.close();
