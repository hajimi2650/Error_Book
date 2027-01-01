import path from 'node:path';
import { launchEdge } from './cdp.mjs';

const baseUrl = process.env.TEST_URL || 'http://127.0.0.1:47823/';
const browser = await launchEdge({ url: baseUrl, profileDir: path.resolve('tests/.edge-seeded'), port: 9334 });
const shot = (name) => browser.screenshot(path.resolve('tests/shots', name));
const waitNoModal = () => browser.waitFor("!document.querySelector('.modal-layer')", { label: 'no modal' });
const progress = () => browser.evaluate("Number(document.querySelector('.progress-pill strong')?.textContent || -1)");

try {
  await browser.waitFor("document.querySelector('.today-view') && document.querySelector('#sidebar')?.textContent.includes('演示科目')", { label: 'seeded boot' });
  await browser.waitFor("document.querySelector('.image-stage')", { label: 'current question' });
  await browser.waitFor("document.querySelector('.offer-card')", { label: 'last-month report prompt' });
  console.log('initial progress', await progress(), 'offer:', await browser.evaluate("document.querySelector('.offer-card-title')?.textContent"));
  console.log('pending pill:', await browser.evaluate("document.querySelector('.pending-pill')?.textContent.trim()"));
  await shot('10-today-seeded.png');

  // info modal
  await browser.click('[data-action="info"]');
  await browser.waitFor("document.querySelector('.modal-title')?.textContent === '题目信息'");
  await shot('11-info-modal.png');
  await browser.click('[data-close-info]');
  await waitNoModal();

  // lightbox open/close via Esc
  await browser.click('.image-stage');
  await browser.waitFor("document.querySelector('.lightbox-layer')", { label: 'lightbox' });
  await shot('12-lightbox.png');
  await browser.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await browser.waitFor("!document.querySelector('.lightbox-layer')", { label: 'lightbox closed' });

  // 1st completion: feedback now
  await browser.click('[data-action="done"]');
  await browser.waitFor("document.querySelector('#fb-submit')", { label: 'feedback modal' });
  await browser.waitFor("document.querySelector('.modal-title')?.textContent.includes('这道题做得怎么样')");
  await shot('13-feedback-modal.png');
  await browser.click('input[name="fb-state"][value="hint"]');
  await browser.setValue('#fb-note', '卡在复合函数求导的内层导数。');
  await browser.click('#fb-submit');
  await waitNoModal();
  await browser.waitFor("Number(document.querySelector('.progress-pill strong')?.textContent) === 1", { label: 'progress 1' });
  await browser.waitFor("document.querySelector('.image-stage')", { label: 'next question' });
  await shot('14-today-next.png');

  // 2nd completion: skip feedback, then use review batch
  await browser.click('[data-action="done"]');
  await browser.waitFor("document.querySelector('#fb-later')", { label: 'feedback modal 2' });
  await browser.click('#fb-later');
  await waitNoModal();
  await browser.waitFor("Number(document.querySelector('.progress-pill strong')?.textContent) === 2", { label: 'progress 2' });
  await browser.waitFor("document.querySelector('.pending-pill')?.textContent.includes('2')", { label: 'pending count 2' });
  await browser.click('.pending-pill');
  await browser.waitFor("document.querySelector('[data-review-submit]')", { label: 'review modal' });
  await browser.waitFor("document.querySelector('.modal-title')?.textContent === '今日复盘'");
  await shot('15-review-modal.png');
  const itemCount = await browser.evaluate("document.querySelectorAll('[data-review-index]').length");
  console.log('review pending items:', itemCount);
  for (let i = 0; i < itemCount; i += 1) {
    await browser.click(`[data-review-index="${i}"] input[type="radio"][value="ok"]`);
    await browser.setValue(`[data-review-index="${i}"] [data-review-note]`, i === 0 ? '上次这题回忆一下，还是不太稳。' : '');
  }
  await browser.click('[data-review-submit]');
  await waitNoModal();
  await browser.waitFor("!document.querySelector('.pending-pill')", { label: 'pending cleared' });
  await browser.waitFor("document.querySelector('.image-stage')", { label: 'next question after review' });

  // Finish remaining 3 to reach target 5.
  for (let target = 3; target <= 5; target += 1) {
    await browser.click('[data-action="done"]');
    await browser.waitFor("document.querySelector('#fb-submit')", { label: `feedback modal ${target}` });
    await browser.click('input[name="fb-state"][value="ok"]');
    await browser.click('#fb-submit');
    await waitNoModal();
    await browser.waitFor(`Number(document.querySelector('.progress-pill strong')?.textContent) === ${target}`, { label: `progress ${target}` });
    if (target < 5) await browser.waitFor("document.querySelector('.image-stage')", { label: `next question ${target}` });
  }
  await browser.waitFor("document.querySelector('.today-center-title')?.textContent === '今天的目标完成了'", { label: 'target complete' });
  await shot('16-today-complete.png');
  console.log('done title:', await browser.evaluate("document.querySelector('.today-center-title')?.textContent"));

  // Extra question.
  await browser.click('[data-action="extra"]');
  await browser.waitFor("document.querySelector('[data-action=\"done\"]')", { label: 'extra question' });
  console.log('progress during extra:', await progress(), 'extra tag:',
    await browser.evaluate("Boolean(document.querySelector('.extra-tag'))"));
  await browser.click('[data-action="done"]');
  await browser.waitFor("document.querySelector('#fb-submit')", { label: 'feedback modal extra' });
  await browser.click('input[name="fb-state"][value="easy"]');
  await browser.click('#fb-submit');
  await waitNoModal();
  await browser.waitFor("Number(document.querySelector('.progress-pill strong')?.textContent) === 6", { label: 'progress 6' });
  await browser.waitFor("document.querySelector('.today-center-title')?.textContent === '今天的目标完成了'");
  await shot('17-today-after-extra.png');
  console.log('after extra text:', await browser.evaluate("document.querySelector('.today-center-text')?.textContent"));

  // Today review after completion.
  await browser.click('[data-action="pending"]');
  await browser.waitFor("document.querySelector('[data-review-close]')", { label: 'today review' });
  await browser.waitFor("document.querySelector('.modal-title')?.textContent === '今日复盘'");
  await shot('18-today-review-submitted.png');
  await browser.click('[data-review-close]');
  await waitNoModal();
  await browser.evaluate("new Promise((resolve) => setTimeout(() => resolve(true), 700))");

  // Report prompt subtle entry -> expand -> generate.
  await browser.waitFor("document.querySelector('[data-action=\"show-offer\"]')", { label: 'report subtle entry' });
  await browser.click('[data-action="show-offer"]');
  await browser.waitFor("document.querySelector('[data-action=\"generate-offer\"]')", { label: 'report offer expanded' });
  await shot('19-today-report-offer.png');
  await browser.click('[data-action="generate-offer"]');
  await browser.waitFor("location.hash.includes('#/report/2026-12')", { label: 'report route', timeout: 25000 });
  await browser.waitFor("document.querySelector('.report-page h1')?.textContent.includes('2026年12月')", { label: 'report rendered', timeout: 25000 });
  await browser.waitFor("document.querySelectorAll('.dot').length > 20", { label: 'dots rendered' });
  await browser.waitFor("document.querySelector('#monthly-trend-chart .monthly-chart-scroll svg')", { label: 'monthly mastery chart rendered' });
  await shot('20-report-top.png');
  await browser.evaluate("document.querySelector('#main').scrollTop = 520; true");
  await shot('21-report-middle.png');
  await browser.evaluate("document.querySelector('#main').scrollTop = 1200; true");
  await shot('22-report-bottom.png');
  console.log('report ai status:', await browser.evaluate("document.querySelector('.ai-status')?.textContent || document.querySelector('.ai-content')?.textContent?.slice(0, 40)"));

  // More: health + export.
  await browser.click('.nav-item[data-href="#/more"]');
  await browser.waitFor("document.querySelector('#run-health')", { label: 'more page' });
  await browser.waitFor("document.querySelector('.report-row')", { label: 'past report row' });
  await shot('23-more-top.png');
  await browser.click('#run-health');
  await browser.waitFor("document.querySelector('#health-result')?.textContent.includes('没有发现错误')", { label: 'health result', timeout: 20000 });
  await browser.click('#export-package');
  await browser.waitFor("document.querySelector('#export-result')?.textContent.includes('完整数据包已生成')", { label: 'export result', timeout: 20000 });
  await browser.evaluate("document.querySelector('#main').scrollTop = 600; true");
  await shot('24-more-health-export.png');
  console.log('export result:', await browser.evaluate("document.querySelector('#export-result')?.textContent.trim().slice(0, 120)"));

  // Settings + light theme.
  await browser.click('.nav-item[data-href="#/settings"]');
  await browser.waitFor("document.querySelector('#settings-exit')", { label: 'settings' });
  await shot('25-settings-dark.png');
  await browser.evaluate("document.querySelector('#main').scrollTop = 650; true");
  await shot('25b-settings-api.png');
  await browser.evaluate("document.querySelector('#main').scrollTop = 0; true");
  await browser.click('[data-theme-choice="light"]');
  await browser.waitFor("document.documentElement.dataset.theme === 'light'", { label: 'light theme' });
  await shot('26-settings-light.png');
  await browser.click('.nav-item[data-href="#/today"]');
  await browser.waitFor("document.querySelector('.today-view')", { label: 'today light' });
  await shot('27-today-light.png');
  await browser.click('.nav-item[data-href="#/settings"]');
  await browser.waitFor("document.querySelector('#settings-exit')");
  await browser.click('[data-theme-choice="dark"]');
  await browser.waitFor("document.documentElement.dataset.theme === 'dark'");

  console.log('ERRORS:', JSON.stringify(browser.errors, null, 2));
} catch (err) {
  console.error('SEEDED E2E FAILED:', err.message);
  console.log('ERRORS:', JSON.stringify(browser.errors, null, 2));
  try { await shot('seeded-failed.png'); } catch { /* ignore */ }
  process.exitCode = 1;
} finally { await browser.close(); }
