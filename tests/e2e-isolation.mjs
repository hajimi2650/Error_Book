/**
 * Browser regression for the per-subject adjustable isolation period.
 * DEV/TEST ONLY. Run against a freshly seeded synthetic server, e.g.:
 *   node scripts/seed-preview.mjs tests/.tmp-isolation-e2e --force
 *   $env:APP_ROOT = (Resolve-Path 'tests/.tmp-isolation-e2e').Path
 *   $env:PORT = '47828'; node app/server/main.mjs
 *   $env:TEST_URL = 'http://127.0.0.1:47828/'; node tests/e2e-isolation.mjs
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { launchEdge } from './cdp.mjs';

const baseUrl = process.env.TEST_URL || 'http://127.0.0.1:47828/';
const browser = await launchEdge({ url: baseUrl, profileDir: path.resolve('tests/.edge-isolation'), port: 9362, width: 1920, height: 1080 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, urlPath) {
  return browser.evaluate(`(async () => {
    const token = document.querySelector('meta[name="local-token"]').content;
    const res = await fetch(${JSON.stringify(urlPath)}, { method: ${JSON.stringify(method)}, headers: { 'X-Local-Token': token } });
    const text = await res.text();
    let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: res.status, data };
  })()`);
}
const subjectSettings = async () => {
  const boot = await api('GET', '/api/bootstrap');
  return boot.data.subjects.find((s) => s.id === sid);
};
async function clearToasts() {
  await browser.evaluate("document.querySelectorAll('.toast').forEach((t) => t.remove()); true");
  await sleep(60);
}
async function waitToast(text) {
  await browser.waitFor(`[...document.querySelectorAll('.toast .toast-text')].some((t) => t.textContent.includes(${JSON.stringify(text)}))`, { label: `toast: ${text}`, timeout: 12000 });
}
async function openSettings() {
  await browser.click('.nav-item[data-href="#/settings"]');
  await browser.waitFor("document.querySelector('#settings-isolation-days')", { label: 'settings isolation row', timeout: 15000 });
  await browser.waitFor("document.querySelector('#settings-save-isolation')", { label: 'settings isolation button' });
}
async function saveIsolation(value) {
  await clearToasts();
  await browser.setValue('#settings-isolation-days', String(value));
  await browser.click('#settings-save-isolation');
  await waitToast('隔离期已保存，新的规则立即生效。');
  for (let i = 0; i < 50; i += 1) {
    if ((await subjectSettings()).isolationDays === value) break;
    await sleep(150);
  }
  assert.equal((await subjectSettings()).isolationDays, value, `server should save isolation_days=${value}`);
  await browser.waitFor(`document.querySelector('#settings-isolation-days')?.value === ${JSON.stringify(String(value))}`, { label: `isolation input shows ${value}` });
  console.log(`  saved isolation=${value}`);
}
async function openBank() {
  await browser.click('.nav-item[data-href="#/bank"]');
  await browser.waitFor("document.querySelectorAll('#bank-list .question-card').length >= 6", { label: 'bank cards', timeout: 15000 });
  await browser.waitFor("!document.querySelector('.bank-loading')", { label: 'bank loaded' });
}
function dateDiff(fromKey, toKey) {
  const a = new Date(`${fromKey}T00:00:00Z`).getTime();
  const b = new Date(`${toKey}T00:00:00Z`).getTime();
  return Math.round((b - a) / 86400000);
}

let sid = '';
try {
  await browser.waitFor("document.querySelector('.today-view') && document.querySelector('#sidebar')?.textContent.includes('演示科目')", { label: 'seeded boot', timeout: 20000 });
  await browser.waitFor("document.querySelector('.today-question-layout')", { label: 'current question', timeout: 15000 });
  sid = (await api('GET', '/api/bootstrap')).data.lastSubjectId;
  const boot = await api('GET', '/api/bootstrap');
  const initialSubject = boot.data.subjects.find((s) => s.id === sid);
  assert.equal(initialSubject.isolationDays, 3, 'seeded subject defaults to 3 days');
  const initialToday = await api('GET', `/api/subjects/${sid}/today`);
  const initialDraw = initialToday.data.current.draw.id;
  const initialQuestion = initialToday.data.current.question.id;
  const initialSource = initialToday.data.current.question.source;
  const initialLastCompleted = initialToday.data.current.question.lastCompletedDate;
  console.log('initial current question:', initialQuestion, 'draw:', initialDraw);

  /* ---------- settings row and validation ---------- */
  console.log('settings row: copy, value and validation');
  await openSettings();
  const row = await browser.evaluate(`(() => {
    const rows = [...document.querySelectorAll('.setting-row')];
    const r = rows.find((x) => x.querySelector('.setting-row-title')?.textContent.trim() === '隔离期');
    return r ? { title: r.querySelector('.setting-row-title').textContent.trim(), sub: r.querySelector('.setting-row-sub').textContent.trim(), addon: r.querySelector('.input-addon')?.textContent.trim(), button: r.querySelector('#settings-save-isolation')?.textContent.trim(), value: r.querySelector('#settings-isolation-days')?.value } : null;
  })()`);
  console.log('  isolation row:', JSON.stringify(row));
  assert.ok(row, 'there is an isolation setting row');
  assert.equal(row.title, '隔离期');
  assert.match(row.sub, /完成后隔离 N 天，第 N\+1 天起可再抽/);
  assert.match(row.sub, /默认 3 天（周一完成，最早周五）/);
  assert.match(row.sub, /设为 0 则次日可再抽/);
  assert.match(row.sub, /可设 0～30 天，保存后立即生效/);
  assert.equal(row.addon, '天');
  assert.equal(row.button, '保存');
  assert.equal(row.value, '3');
  const saveButtons = await browser.evaluate(`(() => ['settings-save-name', 'settings-save-target', 'settings-save-isolation'].map((id) => {
    const el = document.getElementById(id);
    if (!el) return { id, missing: true };
    const r = el.getBoundingClientRect();
    return { id, text: el.textContent.trim(), aria: el.getAttribute('aria-label'), width: Math.round(r.width * 10) / 10, right: Math.round(r.right * 10) / 10 };
  }))()`);
  console.log('  save buttons:', JSON.stringify(saveButtons));
  for (const b of saveButtons) {
    assert.equal(b.text, '保存', `${b.id} should show only 保存`);
    assert.ok(b.aria && b.aria.startsWith('保存'), `${b.id} keeps a descriptive accessible label`);
  }
  assert.ok(saveButtons.every((b) => Math.abs(b.width - saveButtons[0].width) <= 0.5), 'all row save buttons have equal width');
  assert.ok(saveButtons.every((b) => Math.abs(b.right - saveButtons[0].right) <= 1), 'all row save buttons line up at the right edge');
  assert.equal(await browser.evaluate("document.querySelector('#settings-save-target')?.closest('.setting-row')?.querySelector('.setting-row-sub')?.textContent.includes('隔离规则不变')"), false);
  assert.equal(await browser.evaluate("document.querySelector('#settings-save-target')?.closest('.setting-row')?.nextElementSibling?.querySelector('.setting-row-title')?.textContent.trim()"), '隔离期', 'isolation row sits directly below daily target');

  await clearToasts();
  await browser.setValue('#settings-isolation-days', '31');
  await browser.click('#settings-save-isolation');
  await waitToast('隔离期必须是 0～30 的整数。');
  assert.equal((await subjectSettings()).isolationDays, 3, 'invalid 31 must not be saved');
  await clearToasts();
  await browser.setValue('#settings-isolation-days', '');
  await browser.click('#settings-save-isolation');
  await waitToast('隔离期必须是 0～30 的整数。');
  assert.equal((await subjectSettings()).isolationDays, 3, 'empty input must not be saved');

  /* ---------- repeated UI changes keep the pending draw ---------- */
  console.log('repeated settings changes');
  for (const value of [0, 30, 3, 7, 0, 3]) {
    await saveIsolation(value);
    const today = await api('GET', `/api/subjects/${sid}/today`);
    assert.equal(today.data.current?.draw?.id, initialDraw, `pending draw must survive setting ${value}`);
    assert.equal(today.data.current?.question?.id, initialQuestion);
  }
  await browser.click('.nav-item[data-href="#/today"]');
  await browser.waitFor("document.querySelector('.today-question-layout')", { label: 'same question after settings changes', timeout: 15000 });
  assert.match(await browser.evaluate("document.querySelector('.question-source')?.textContent || ''"), new RegExp(initialSource.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').slice(0, 12)));

  /* ---------- complete it and check same-day status at N=30 and N=0 ---------- */
  console.log('complete current question, then check bank status');
  await browser.click('[data-action="done"]');
  await browser.waitFor("document.querySelector('#fb-submit')", { label: 'feedback modal', timeout: 15000 });
  await browser.click('#fb-later');
  await browser.waitFor("!document.querySelector('.modal-layer')", { label: 'feedback skipped' });
  await browser.waitFor("Number(document.querySelector('.progress-pill strong')?.textContent) === 1", { label: 'progress 1', timeout: 15000 });
  const completedToday = await api('GET', `/api/subjects/${sid}/questions/${initialQuestion}`);
  const todayKey = initialToday.data.date;
  assert.equal(completedToday.data.question.lastCompletedDate, todayKey, 'the completed question is marked for today');
  assert.ok(dateDiff(completedToday.data.question.lastCompletedDate, initialToday.data.date) === 0);

  await openSettings();
  await saveIsolation(30);
  await openBank();
  await browser.waitFor(`document.querySelector('.question-card[data-question-id="${initialQuestion}"] .status-pill')`, { label: 'completed card in bank', timeout: 15000 });
  const status30 = await browser.evaluate(`document.querySelector('.question-card[data-question-id="${initialQuestion}"] .status-pill')?.textContent.trim()`);
  assert.equal(status30, '隔离中', 'completed today must be isolated at N=30');
  console.log('  N=30 status:', status30);

  await openSettings();
  await saveIsolation(0);
  await openBank();
  const status0 = await browser.evaluate(`document.querySelector('.question-card[data-question-id="${initialQuestion}"] .status-pill')?.textContent.trim()`);
  assert.equal(status0, '隔离中', 'N=0 still excludes the completion day itself');
  console.log('  N=0 status (same day):', status0);
  console.log('  previous last completion date:', initialLastCompleted);

  // Restore the seeded subject to the default before finishing.
  await openSettings();
  await saveIsolation(3);

  assert.deepEqual(browser.errors, []);
  console.log('ISOLATION E2E OK');
} catch (err) {
  console.error('ISOLATION E2E FAILED:', err.stack || err.message);
  console.log('console errors:', JSON.stringify(browser.errors));
  try { await browser.screenshot(path.resolve('tests/shots/isolation-e2e-failed.png')); } catch { /* ignore */ }
  process.exitCode = 1;
} finally { await browser.close(); }
