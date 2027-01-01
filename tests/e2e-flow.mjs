import path from 'node:path';
import { launchEdge } from './cdp.mjs';

const baseUrl = process.env.TEST_URL || 'http://127.0.0.1:47822/';
const browser = await launchEdge({ url: baseUrl, profileDir: path.resolve('tests/.edge-e2e'), port: 9333 });
try {
  await browser.waitFor("document.querySelector('#sidebar')?.textContent.includes('设置')", { label: 'boot' });
  await browser.waitFor("document.querySelector('.today-center-title')", { label: 'welcome' });
  console.log('title1:', await browser.evaluate("document.querySelector('.today-center-title')?.textContent"));
  await browser.screenshot(path.resolve('tests/shots/01-empty.png'));

  await browser.click('[data-new-subject]');
  await browser.waitFor("document.querySelector('#new-subject-name')");
  await browser.setValue('#new-subject-name', '演示科目（预览用）');
  const tree = '- 高等数学\n  - 一元函数微分学\n    - 导数定义\n    - 复合函数求导\n  - 极限\n    - 重要极限\n- 线性代数\n  - 矩阵\n    - 矩阵的逆\n';
  await browser.setValue('#new-subject-tree', tree);
  await browser.click('#new-subject-preview');
  await browser.waitFor("document.querySelector('#new-subject-create') && !document.querySelector('#new-subject-create').disabled", { label: 'tree preview' });
  await browser.screenshot(path.resolve('tests/shots/02-create-subject.png'));
  await browser.click('#new-subject-create');
  await browser.waitFor("document.querySelector('.subject-item.active')", { label: 'subject created' });
  await browser.waitFor("document.querySelector('.today-center-title')?.textContent.includes('暂时没有')", { label: 'today empty' });
  console.log('subject:', await browser.evaluate("document.querySelector('.subject-item.active')?.innerText"));

  await browser.click('.upload-cta');
  await browser.waitFor("document.querySelector('#upload-dropzone')", { label: 'upload page' });
  await browser.setFile('#upload-files', path.resolve('tests/fixtures/demo-01.png'), 'image/png');
  await browser.waitFor("document.querySelector('.preview-item')", { label: 'image preview' });
  await browser.setValue('#upload-source', '【演示】张宇1000题 数二 P32 第5题');
  await browser.setValue('#upload-reason', '完全没思路，概念不清，求导公式也记错了。');
  await browser.click('#upload-main-pick');
  await browser.waitFor("document.querySelector('.picker-tree')");
  await browser.clickText('.picker-row', '导数定义');
  await browser.waitFor("!document.querySelector('.picker-tree')");
  await browser.waitFor("document.querySelector('#upload-categories')?.textContent.includes('导数定义')");
  await browser.click('#upload-aux-pick');
  await browser.waitFor("document.querySelector('.picker-tree')");
  await browser.clickText('.picker-row', '重要极限');
  await browser.click('[data-picker-done]');
  await browser.waitFor("!document.querySelector('.picker-tree')");
  await browser.evaluate("(() => { const e = document.querySelector('#upload-weight'); e.value = '6.2'; e.dispatchEvent(new Event('input', { bubbles: true })); return true; })()");
  await browser.screenshot(path.resolve('tests/shots/03-upload-filled.png'));
  await browser.click('#upload-save');
  await browser.waitFor("document.querySelector('.toast')?.textContent.includes('错题已保存')", { label: 'upload saved' });
  await browser.screenshot(path.resolve('tests/shots/04-upload-saved.png'));
  console.log('toast after save:', await browser.evaluate("document.querySelector('.toast')?.textContent"));

  await browser.click('.nav-item[data-href="#/bank"]');
  await browser.waitFor("document.querySelector('.question-card')", { label: 'bank card' });
  await browser.waitFor("document.querySelector('.question-card')?.textContent.includes('导数定义')");
  await browser.screenshot(path.resolve('tests/shots/05-bank.png'));
  await browser.click('.question-card');
  await browser.waitFor("document.querySelector('#detail-source')", { label: 'detail modal' });
  await browser.screenshot(path.resolve('tests/shots/06-detail.png'));
  console.log('detail title:', await browser.evaluate("document.querySelector('.modal-title')?.textContent"));
  console.log('bank card:', await browser.evaluate("document.querySelector('.question-card .question-card-source')?.textContent"));
  console.log('ERRORS:', JSON.stringify(browser.errors, null, 2));
} catch (err) {
  console.error('E2E FAILED:', err.message);
  console.log('ERRORS:', JSON.stringify(browser.errors, null, 2));
  try { await browser.screenshot(path.resolve('tests/shots/e2e-failed.png')); } catch { /* ignore */ }
  process.exitCode = 1;
} finally { await browser.close(); }
