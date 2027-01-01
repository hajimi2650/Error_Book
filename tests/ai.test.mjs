import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createSubject } from '../app/server/subjects.mjs';
import { loadSettings, saveApiKey, getMonthUsage, readApiKey } from '../app/server/settings.mjs';
import { suggestWeight, adjustFeedback, callMonthlySummary, testConnection, costStatus } from '../app/server/ai.mjs';
import { localMonthKey } from '../app/server/util.mjs';

const BASE = path.resolve('tests', '.tmp-ai-tests');
const TREE = '- 高数\n  - 导数';
const NOW = new Date('2027-01-04T02:00:00.000Z'); // Monday 10:00 Beijing = peak
let seq = 0;
function setup({ key = true } = {}) {
  fs.mkdirSync(BASE, { recursive: true });
  const root = path.join(BASE, `ai-${process.pid}-${Date.now()}-${++seq}`);
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  const subject = createSubject(root, { name: 'AI 测试', treeText: TREE });
  if (key) saveApiKey(root, 'sk-test-1234567890abcd');
  return { root, subject };
}
function cleanup(root) { fs.rmSync(root, { recursive: true, force: true }); }
function installFetch(handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (!u.includes('/chat/completions') && !u.endsWith('/models')) throw new Error(`unexpected fetch ${u}`);
    calls.push({ url: u, method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body ? JSON.parse(opts.body) : null });
    return handler(u, opts, calls.length - 1);
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}
function okResponse(content, usage = { prompt_tokens: 100, completion_tokens: 30, prompt_cache_hit_tokens: 20, prompt_cache_miss_tokens: 80 }) {
  return new Response(JSON.stringify({ id: 'mock-request', choices: [{ message: { content } }], usage }), { status: 200, headers: { 'content-type': 'application/json' } });
}
function aiError(status, message = 'error') {
  return new Response(JSON.stringify({ error: { message } }), { status, headers: { 'content-type': 'application/json' } });
}

test('weight suggestion uses JSON mode, disables thinking, clamps and records cost', async () => {
  const { root, subject } = setup();
  const restore = installFetch(() => okResponse(JSON.stringify({ weight: 6.34, reason: '概念不清' })));
  try {
    const settings = loadSettings(root);
    const res = await suggestWeight(root, settings, '完全没思路，概念不清', { subjectId: subject.id, now: NOW });
    assert.equal(res.weightTenths, 63);
    assert.equal(res.reason, '概念不清');
    const usage = getMonthUsage(root, localMonthKey(NOW));
    assert.equal(usage.calls, 1);
    assert.equal(usage.cacheHitTokens, 20);
    assert.equal(usage.cacheMissTokens, 80);
    assert.equal(usage.outputTokens, 30);
    // Peak flash: (20*0.04 + 80*2 + 30*8) / 1e6 = 0.0004008 CNY
    assert.ok(Math.abs(usage.spentCny - 0.000401) < 1e-9, `monthly sum is rounded to 6 decimals; got ${usage.spentCny}`);
    const entries = fs.readFileSync(path.join(root, 'data', 'usage.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].peak, true);
    assert.equal(entries[0].estimated, false);
    assert.equal(entries[0].request_id, 'mock-request');
    assert.equal(entries[0].estimated_cny, 0.0004008);
  } finally { restore.restore(); cleanup(root); }
});

test('suggestWeight request shape and price guard', async () => {
  const { root, subject } = setup();
  const mock = installFetch(() => okResponse(JSON.stringify({ weight: 15, reason: '应该被封顶' })));
  try {
    const settings = loadSettings(root);
    const res = await suggestWeight(root, settings, '完全没思路', { subjectId: subject.id, now: NOW });
    assert.equal(res.weightTenths, 100, 'out-of-range numeric suggestion is clamped to 10.0');
    const call = mock.calls[0];
    assert.match(call.url, /^https:\/\/api\.deepseek\.com\/chat\/completions$/);
    assert.equal(call.body.model, 'deepseek-flash');
    assert.equal(call.body.thinking.type, 'disabled');
    assert.equal(call.body.response_format.type, 'json_object');
    assert.ok(call.body.messages[0].content.includes('JSON'));
    assert.match(call.headers.Authorization, /^Bearer sk-test-/);
    const low = { ...settings, ai: { ...settings.ai, monthly_limit_cny: 0 } };
    const before = mock.calls.length;
    await assert.rejects(() => suggestWeight(root, low, 'x', { subjectId: subject.id, now: NOW }), (e) => e.code === 'COST_LIMIT' && e.status === 409);
    assert.equal(mock.calls.length, before, 'no API call is made when the cost reminder blocks it');
    const confirmed = await suggestWeight(root, low, 'x', { subjectId: subject.id, now: NOW, confirmOverLimit: true });
    assert.equal(confirmed.weightTenths, 100);
    assert.equal(mock.calls.length, before + 1);
  } finally { mock.restore(); cleanup(root); }
});

test('feedback adjustment validates factors, forces 1.00 for empty notes, and retries once', async () => {
  const { root, subject } = setup();
  let calls = 0;
  const mock = installFetch(() => {
    calls += 1;
    if (calls === 1) return okResponse('not valid json');
    return okResponse(JSON.stringify({ items: [
      { id: 'c1', factor: 1.05, reason: '没有文字时不应该生效' },
      { id: 'c2', factor: 1.03, reason: '文字表明更不熟' },
    ] }));
  });
  try {
    const settings = loadSettings(root);
    const res = await adjustFeedback(root, settings, [
      { id: 'c1', state: 'ok', note: '' },
      { id: 'c2', state: 'ok', note: '其实还是不太会' },
    ], { subjectId: subject.id, now: NOW });
    assert.equal(res.status, 'ok');
    assert.equal(res.attempts, 2);
    assert.equal(res.factors.get('c1').factorHundredths, 100);
    assert.equal(res.factors.get('c2').factorHundredths, 103);
    assert.equal(mock.calls.length, 2);
    assert.equal(getMonthUsage(root, localMonthKey(NOW)).calls, 2, 'both attempts record returned usage');
    const call = mock.calls[1];
    assert.equal(call.body.response_format.type, 'json_object');
    assert.ok(!call.body.messages.some((m) => /张宇|李林|math|图片/.test(m.content)), 'only state ids, states and notes are sent');
  } finally { mock.restore(); cleanup(root); }
});

test('feedback falls back when AI fails twice, and missing key does not call the network', async () => {
  const { root, subject } = setup();
  const mock = installFetch(() => okResponse(JSON.stringify({ items: [{ id: 'c1', factor: 1.5, reason: 'too far' }] })));
  try {
    const settings = loadSettings(root);
    const res = await adjustFeedback(root, settings, [{ id: 'c1', state: 'ok', note: 'note' }], { subjectId: subject.id, now: NOW });
    assert.equal(res.status, 'fallback');
    assert.equal(res.factors, null);
    assert.equal(mock.calls.length, 2);
    assert.equal(getMonthUsage(root, localMonthKey(NOW)).calls, 2);
  } finally { mock.restore(); cleanup(root); }

  const noKey = setup({ key: false });
  const restore = installFetch(() => { throw new Error('network should not be called'); });
  try {
    assert.equal(readApiKey(noKey.root), null);
    const settings = loadSettings(noKey.root);
    const res = await adjustFeedback(noKey.root, settings, [{ id: 'c1', state: 'ok', note: '' }], { subjectId: noKey.subject.id, now: NOW });
    assert.equal(res.status, 'not_configured');
    await assert.rejects(() => suggestWeight(noKey.root, settings, 'test', { subjectId: noKey.subject.id, now: NOW }), (e) => e.code === 'AI_NOT_CONFIGURED');
  } finally { restore.restore(); cleanup(noKey.root); }
});

test('monthly summary and connection test', async () => {
  const { root, subject } = setup();
  let count = 0;
  const mock = installFetch((url) => {
    count += 1;
    if (String(url).endsWith('/models')) return new Response(JSON.stringify({ data: [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    return okResponse('## 本月总结\n不错\n## 下月建议\n- 保持');
  });
  try {
    const settings = loadSettings(root);
    const res = await callMonthlySummary(root, settings, { month: '2026-12', completion: { total: 3 } }, { subjectId: subject.id, now: NOW });
    assert.equal(res.status, 'ok');
    assert.match(res.summary, /本月总结/);
    assert.equal(mock.calls[0].body.response_format, undefined, 'monthly summary is plain Markdown, not JSON mode');
    const tc = await testConnection(root, settings);
    assert.equal(tc.ok, true);
    assert.equal(tc.modelAvailable, true);
    assert.equal(tc.models.length, 2);
    assert.equal(mock.calls[1].method, 'GET');
    assert.ok(!mock.calls[1].body, 'models endpoint sends no generation body');
    assert.ok(costStatus(root, { settings, now: NOW }).spentCny > 0);
    // 401 is mapped to a readable key error; 402 to insufficient balance.
    const original = globalThis.fetch;
    globalThis.fetch = async () => aiError(401, 'bad key');
    await assert.rejects(() => testConnection(root, settings), (e) => e.code === 'AI_INVALID_KEY');
    globalThis.fetch = async () => aiError(402, 'no balance');
    await assert.rejects(() => testConnection(root, settings), (e) => e.code === 'AI_INSUFFICIENT_BALANCE');
    globalThis.fetch = async () => aiError(401, 'bad key');
    await assert.rejects(() => suggestWeight(root, { ...settings, ai: { ...settings.ai, monthly_limit_cny: 10 } }, 'x', { subjectId: subject.id, now: NOW }), (e) => e.code === 'AI_INVALID_KEY');
    globalThis.fetch = original;
  } finally { mock.restore(); cleanup(root); }
});
