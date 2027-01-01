/**
 * Regression: theme buttons must stay usable after repeated switches.
 * DEV/TEST ONLY. Run against a seeded synthetic server, for example:
 *   node scripts/seed-preview.mjs tests/.tmp-theme-e2e-root --force
 *   $env:APP_ROOT = (Resolve-Path 'tests/.tmp-theme-e2e-root').Path
 *   $env:PORT = '47826'; node app/server/main.mjs
 *   $env:TEST_URL = 'http://127.0.0.1:47826/'; node tests/e2e-theme-toggle.mjs
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { launchEdge } from './cdp.mjs';

const baseUrl = process.env.TEST_URL || 'http://127.0.0.1:47826/';
const browser = await launchEdge({ url: baseUrl, profileDir: path.resolve('tests/.edge-theme-toggle'), port: 9360, width: 1440, height: 900 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const themeState = () => browser.evaluate(`(() => {
  const buttons = [...document.querySelectorAll('[data-theme-choice]')];
  return {
    theme: document.documentElement.dataset.theme || '',
    active: buttons.filter((b) => b.classList.contains('active')).map((b) => b.dataset.themeChoice).join(','),
    disabled: buttons.filter((b) => b.disabled).map((b) => b.dataset.themeChoice).join(','),
  };
})()`);

async function chooseTheme(theme) {
  await browser.waitFor(`Boolean(document.querySelector('[data-theme-choice="${theme}"]'))`, { label: `theme button ${theme}` });
  await browser.click(`[data-theme-choice="${theme}"]`);
  await browser.waitFor(`document.documentElement.dataset.theme === ${JSON.stringify(theme)}`, { label: `theme becomes ${theme}`, timeout: 8000 });
  await sleep(180);
  const state = await themeState();
  assert.equal(state.theme, theme);
  assert.equal(state.active, theme, 'only the chosen theme button should be active');
  console.log(`  switched to ${theme}:`, JSON.stringify(state));
  return state;
}

try {
  await browser.waitFor("document.querySelector('#sidebar') && document.querySelector('.today-view')", { label: 'seeded boot', timeout: 20000 });
  await browser.click('.nav-item[data-href="#/settings"]');
  await browser.waitFor("document.querySelectorAll('[data-theme-choice]').length === 2", { label: 'settings theme buttons', timeout: 15000 });
  const initial = await themeState();
  console.log('initial:', JSON.stringify(initial));
  if (initial.theme !== 'dark') await chooseTheme('dark');

  // Reproduce the reported order: dark -> light -> dark -> light.
  await chooseTheme('light');
  await chooseTheme('dark');
  await chooseTheme('light');
  await chooseTheme('dark');

  const final = await themeState();
  assert.equal(final.disabled, '', 'no theme button may stay disabled after switching');
  const profile = await browser.evaluate(`fetch('/api/bootstrap', { headers: { 'X-Local-Token': document.querySelector('meta[name="local-token"]').content } }).then((r) => r.json()).then((d) => d.settings.theme)`);
  assert.equal(profile, 'dark', 'the saved theme should match the final choice');
  assert.deepEqual(browser.errors, []);
  console.log('THEME E2E OK');
} catch (err) {
  console.error('THEME E2E FAILED:', err.stack || err.message);
  console.log('console errors:', JSON.stringify(browser.errors));
  try { await browser.screenshot(path.resolve('tests/shots/theme-e2e-failed.png')); } catch { /* ignore */ }
  process.exitCode = 1;
} finally { await browser.close(); }
