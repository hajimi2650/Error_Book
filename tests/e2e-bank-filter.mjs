import path from 'node:path';
import { launchEdge } from './cdp.mjs';

// Regression for the bank category dropdown. Uses real CDP mouse events (not
// Element.click()) because stale document mousedown listeners used to close the
// newly opened menu before its second option could receive a real click.
const baseUrl = process.env.TEST_URL || 'http://127.0.0.1:47823/';
const startUrl = new URL(baseUrl);
if (!startUrl.hash) startUrl.hash = '#/bank';
const browser = await launchEdge({ url: startUrl.toString(), profileDir: path.resolve('tests/.edge-filter-realclick'), port: 9342 });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function centerOf(expression, label) {
  const rect = await browser.evaluate(`(() => { const el = ${expression}; if (!el) return null; el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  if (!rect) throw new Error(`element not found: ${label}`);
  return rect;
}
async function realMouseClick(rect) {
  await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y });
  await browser.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', buttons: 1, clickCount: 1 });
  await browser.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', buttons: 0, clickCount: 1 });
}
async function openFilter() {
  const rect = await centerOf("document.querySelector('#bank-filter')", 'filter button');
  await realMouseClick(rect);
  await browser.waitFor("document.querySelector('.dropdown-menu')", { label: 'filter menu open' });
  await wait(80); // let the menu's outside-click listeners install before the next synthetic click
}
async function clickOption(label) {
  const rect = await centerOf(`[...document.querySelectorAll('.dropdown-menu .dropdown-item')].find(e => e.textContent.trim() === ${JSON.stringify(label)})`, `option ${label}`);
  await realMouseClick(rect);
  await browser.waitFor("!document.querySelector('.dropdown-menu')", { label: 'filter menu closed' });
  await browser.waitFor(`document.querySelector('#bank-filter-label')?.textContent === ${JSON.stringify(label)}`, { label: `filter label ${label}` });
  await browser.waitFor("document.querySelector('#bank-summary')?.textContent.includes('共 ') && !document.querySelector('.bank-loading')", { label: 'list reloaded' });
}
async function selectFilter(label) {
  await openFilter();
  await clickOption(label);
  return browser.evaluate("({ label: document.querySelector('#bank-filter-label')?.textContent, summary: document.querySelector('#bank-summary')?.textContent, cards: document.querySelectorAll('#bank-list .question-card').length, menus: document.querySelectorAll('.dropdown-menu').length })");
}

try {
  await browser.waitFor("document.querySelector('#sidebar')?.textContent.includes('演示科目')", { label: 'boot' });
  await browser.click('.nav-item[data-href=\"#/bank\"]');
  await browser.waitFor("document.querySelector('.question-card')", { label: 'bank list' });
  console.log('initial:', await browser.evaluate("({ label: document.querySelector('#bank-filter-label')?.textContent, summary: document.querySelector('#bank-summary')?.textContent })"));

  const sequence = ['高等数学 / 极限', '高等数学 / 极限 / 重要极限', '全部主分类', '线性代数 / 矩阵', '高等数学 / 一元函数微分学 / 复合函数求导', '全部主分类'];
  for (const label of sequence) {
    const result = await selectFilter(label);
    console.log('selected:', result.label, '|', result.summary, '| cards:', result.cards, '| open menus:', result.menus);
    if (result.label !== label) throw new Error(`Filter did not switch to ${label}`);
  }

  // Open and close without selecting by clicking the blank page area, then select normally again.
  await openFilter();
  await realMouseClick({ x: 1000, y: 850 });
  await browser.waitFor("!document.querySelector('.dropdown-menu')", { label: 'outside click closed menu' });
  const afterOutside = await selectFilter('高等数学 / 极限');
  console.log('after outside click + select:', afterOutside.label, '|', afterOutside.summary, '| cards:', afterOutside.cards);
  console.log('ERRORS:', JSON.stringify(browser.errors, null, 2));
} catch (err) {
  console.error('FILTER REAL-CLICK TEST FAILED:', err.stack || err.message);
  console.log('ERRORS:', JSON.stringify(browser.errors, null, 2));
  try { await browser.screenshot(path.resolve('tests', 'filter-realclick-failed.png')); } catch { /* ignore */ }
  process.exitCode = 1;
} finally {
  await browser.close();
}
