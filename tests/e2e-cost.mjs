import path from 'node:path';
import { launchEdge } from './cdp.mjs';

const baseUrl = process.env.TEST_URL || 'http://127.0.0.1:47823/';
const browser = await launchEdge({ url: baseUrl, profileDir: path.resolve('tests/.edge-cost'), port: 9336 });
const shot = (name) => browser.screenshot(path.resolve('tests/shots', name));

try {
  await browser.waitFor("document.querySelector('.image-stage')", { label: 'today current' });
  await browser.click('.nav-item[data-href="#/settings"]');
  await browser.waitFor("document.querySelector('#api-key-input')", { label: 'settings' });
  await browser.setValue('#api-key-input', 'sk-costtest-0123456789abcdef');
  await browser.click('#api-key-save');
  await browser.waitFor("document.querySelector('#api-key-edit')", { label: 'key saved', timeout: 20000 });
  await browser.setValue('#ai-monthly-limit', '0');
  await browser.click('#ai-save');
  await browser.waitFor("document.querySelector('.toast')?.textContent.includes('模型与费用设置已保存')", { label: 'ai settings saved', timeout: 20000 });
  console.log('limit saved; hint:', await browser.evaluate("document.querySelector('.key-hint code')?.textContent"));

  await browser.click('.nav-item[data-href="#/today"]');
  await browser.waitFor("document.querySelector('.image-stage')", { label: 'today again' });
  await browser.click('[data-action="done"]');
  await browser.waitFor("document.querySelector('#fb-submit')", { label: 'feedback modal' });
  await browser.click('input[name="fb-state"][value="ok"]');
  await browser.click('#fb-submit');
  await browser.waitFor("[...document.querySelectorAll('.modal-title')].some(e => e.textContent === '本月 AI 费用提醒')", { label: 'cost dialog', timeout: 20000 });
  await shot('40-cost-dialog.png');
  console.log('cost dialog text:', await browser.evaluate("document.querySelectorAll('.modal-layer').length + ' | ' + [...document.querySelectorAll('.modal-title')].map(e => e.textContent).join(' > ')"));
  await browser.click('[data-choice="skip"]');
  await browser.waitFor("!document.querySelector('.modal-layer')", { label: 'feedback done', timeout: 20000 });
  await browser.waitFor("Number(document.querySelector('.progress-pill strong')?.textContent) === 1", { label: 'progress 1' });
  console.log('toast after skip:', await browser.evaluate("[...document.querySelectorAll('.toast')].map(e => e.textContent).slice(-1)[0]"));
  console.log('ERRORS:', JSON.stringify(browser.errors, null, 2));
} catch (err) {
  console.error('COST E2E FAILED:', err.message);
  console.log('ERRORS:', JSON.stringify(browser.errors, null, 2));
  try { await shot('cost-failed.png'); } catch { /* ignore */ }
  process.exitCode = 1;
} finally { await browser.close(); }
