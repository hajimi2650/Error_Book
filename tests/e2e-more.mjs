import fs from 'node:fs';
import path from 'node:path';
import { launchEdge } from './cdp.mjs';

const root = path.resolve('tests/.tmp-browser');
const baseUrl = process.env.TEST_URL || 'http://127.0.0.1:47822/';
const browser = await launchEdge({ url: baseUrl, profileDir: path.resolve('tests/.edge-more'), port: 9335 });
const shot = (name) => browser.screenshot(path.resolve('tests/shots', name));
const waitNoModal = () => browser.waitFor("!document.querySelector('.modal-layer')", { label: 'no modal' });
const waitOneModal = () => browser.waitFor("document.querySelectorAll('.modal-layer').length === 1", { label: 'one modal' });

try {
  await browser.waitFor("document.querySelector('#sidebar')?.textContent.includes('演示科目')", { label: 'boot' });
  await browser.click('.nav-item[data-href="#/bank"]');
  await browser.waitFor("document.querySelector('.question-card')", { label: 'bank card' });
  await browser.click('.question-card');
  await browser.waitFor("document.querySelector('#detail-source')", { label: 'detail modal' });

  // Edit source + weight, save, then undo latest weight.
  await browser.setValue('#detail-source', '【演示】张宇1000题 数二 P32 第5题（已编辑）');
  await browser.evaluate("(() => { const e = document.querySelector('#detail-weight'); e.value = '7.4'; e.dispatchEvent(new Event('input', { bubbles: true })); return true; })()");
  await browser.click('#detail-save');
  await browser.waitFor("document.querySelector('.toast')?.textContent.includes('修改已保存')", { label: 'save toast' });
  await browser.waitFor("document.querySelector('#detail-source')?.value.includes('已编辑')", { label: 'saved source' });
  await browser.waitFor("document.querySelector('#detail-weight')?.closest('.weight-slider-wrap')?.querySelector('.weight-slider-value')?.textContent === '7.4'", { label: 'saved weight' });
  await browser.click('#detail-undo');
  await browser.waitFor("document.querySelector('[data-ok]')", { label: 'undo confirm' });
  await shot('30-undo-confirm.png');
  await browser.click('[data-ok]');
  await waitOneModal();
  await browser.waitFor("document.querySelector('#detail-weight')?.closest('.weight-slider-wrap')?.querySelector('.weight-slider-value')?.textContent === '6.2'", { label: 'undone weight' });
  console.log('after undo latest reason:', await browser.evaluate("document.querySelector('.detail-fields .hint:last-of-type')?.textContent"));
  // Add a second image via the edit controls.
  await browser.setFile('#detail-add-images', path.resolve('tests/fixtures/demo-02.png'), 'image/png');
  await browser.waitFor("document.querySelectorAll('.detail-thumb-wrap').length === 2", { label: 'second image', timeout: 20000 });
  await shot('31-detail-edited.png');
  console.log('detail thumbs:', await browser.evaluate("document.querySelectorAll('.detail-thumb-wrap').length"));
  await browser.click('.modal-close');
  await waitNoModal();
  await browser.waitFor("document.querySelector('.question-card')", { label: 'bank after detail' });

  // Export a complete package (contains the edited question and its 2 images).
  await browser.click('.nav-item[data-href="#/more"]');
  await browser.waitFor("document.querySelector('#export-package')", { label: 'more' });
  await browser.click('#export-package');
  await browser.waitFor("document.querySelector('#export-result')?.textContent.includes('完整数据包已生成')", { label: 'exported', timeout: 20000 });
  const exportDir = path.join(root, 'exports');
  const files = fs.readdirSync(exportDir).filter((f) => f.endsWith('.zip')).map((f) => ({ f, m: fs.statSync(path.join(exportDir, f)).mtimeMs })).sort((a, b) => b.m - a.m);
  const exportedFile = files[0].f;
  console.log('exported:', exportedFile);
  await shot('32-more-after-export.png');

  // Delete the question via the detail modal, confirm, then see the bank empty.
  await browser.click('.nav-item[data-href="#/bank"]');
  await browser.waitFor("document.querySelector('.question-card')");
  await browser.click('.question-card');
  await browser.waitFor("document.querySelector('#detail-delete')");
  await browser.click('#detail-delete');
  await browser.waitFor("document.querySelector('[data-ok]')", { label: 'delete confirm' });
  await shot('33-delete-confirm.png');
  await browser.click('[data-ok]');
  await waitNoModal();
  await browser.waitFor("document.body.textContent.includes('错题库还是空的')", { label: 'bank empty', timeout: 20000 });

  // Import the exported package through the UI: preview, acknowledge, replace.
  await browser.click('.nav-item[data-href="#/more"]');
  await browser.waitFor("document.querySelector('#import-package')", { label: 'more after delete' });
  const importInput = await browser.evaluate("!!document.querySelector('#import-file')");
  console.log('import input exists:', importInput);
  await browser.setFile('#import-file', path.join(exportDir, exportedFile), 'application/zip');
  await browser.waitFor("document.querySelector('.modal-title')?.textContent.includes('导入完整数据包')", { label: 'import preview', timeout: 30000 });
  await browser.waitFor("document.querySelector('#import-ack')", { label: 'import preview body' });
  await shot('34-import-preview.png');
  console.log('import preview text:', await browser.evaluate("document.querySelector('.inline-note')?.textContent.replace(/\\s+/g,' ').trim().slice(0,140)"));
  await browser.click('#import-ack');
  await browser.waitFor("!document.querySelector('#import-confirm').disabled", { label: 'import ack' });
  await browser.click('#import-confirm');
  await browser.waitFor("location.hash.includes('#/today')", { label: 'imported today', timeout: 30000 });
  await browser.waitFor("document.querySelector('.today-view')", { label: 'today after import' });
  await browser.click('.nav-item[data-href="#/bank"]');
  await browser.waitFor("document.querySelector('.question-card')", { label: 'question restored', timeout: 20000 });
  const restored = await browser.evaluate("document.querySelector('.question-card')?.innerText.replace(/\\s+/g,' ').trim().slice(0,160)");
  console.log('restored card:', restored);
  console.log('restored has edited source:', restored.includes('已编辑'));
  await shot('35-bank-after-import.png');

  // Settings: save a dummy key through the password field, verify masked display, delete it.
  await browser.click('.nav-item[data-href="#/settings"]');
  await browser.waitFor("document.querySelector('#api-key-input')", { label: 'settings key field' });
  await shot('36-settings-top.png');
  await browser.setValue('#api-key-input', 'sk-ui-dummy-0123456789abcdef');
  await browser.click('#api-key-eye');
  await browser.waitFor("document.querySelector('#api-key-input')?.type === 'text'", { label: 'key shown' });
  await browser.click('#api-key-save');
  await browser.waitFor("document.querySelector('#api-key-edit')", { label: 'key saved', timeout: 20000 });
  const hint = await browser.evaluate("document.querySelector('.key-hint code')?.textContent");
  console.log('masked key hint:', hint);
  const hasFull = await browser.evaluate("document.body.innerText.includes('sk-ui-dummy-0123456789abcdef')");
  console.log('full key visible in DOM after save:', hasFull);
  await browser.click('#api-key-delete');
  await browser.waitFor("document.querySelector('[data-ok]')", { label: 'delete key confirm' });
  await browser.click('[data-ok]');
  await browser.waitFor("document.querySelector('#api-key-input')", { label: 'key deleted', timeout: 20000 });
  await shot('37-settings-after-key-delete.png');

  console.log('ERRORS:', JSON.stringify(browser.errors, null, 2));
} catch (err) {
  console.error('MORE E2E FAILED:', err.message);
  console.log('ERRORS:', JSON.stringify(browser.errors, null, 2));
  try { await shot('more-failed.png'); } catch { /* ignore */ }
  process.exitCode = 1;
} finally { await browser.close(); }
