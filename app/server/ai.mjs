import fs from 'node:fs';
import path from 'node:path';
import { resolvePaths, DEFAULT_PRICES, APP_VERSION, OFFICIAL_PRICES } from './config.mjs';
import {
  AppError, isBeijingPeak, localMonthKey, trimTo,
} from './util.mjs';
import {
  loadSettings, readApiKey, appendUsage, getMonthUsage,
} from './settings.mjs';
import { suggestedTenthsFromNumber, factorToHundredths, stateLabel, STATES } from './weights.mjs';

const PROMPT_FILES = {
  weight: 'weight_suggest.md',
  feedback: 'feedback_adjust.md',
  monthly: 'monthly_summary.md',
};

const promptCache = new Map();
function readPrompt(name, root) {
  const key = `${root}::${name}`;
  if (!promptCache.has(key)) {
    const file = path.join(resolvePaths(root).promptsDir, PROMPT_FILES[name]);
    promptCache.set(key, fs.readFileSync(file, 'utf8'));
  }
  return promptCache.get(key);
}

export function costStatus(root, { now = new Date(), settings = null } = {}) {
  const s = settings || loadSettings(root);
  const month = localMonthKey(now);
  const usage = getMonthUsage(root, month);
  const limitCny = Number(s.ai.monthly_limit_cny) || 0;
  return {
    month,
    spentCny: usage.spentCny,
    limitCny,
    reached: usage.spentCny >= limitCny,
    calls: usage.calls,
  };
}

export function assertCostAllowed(root, settings, { confirmOverLimit = false, now = new Date() } = {}) {
  const status = costStatus(root, { now, settings });
  if (status.reached && !confirmOverLimit) {
    throw new AppError(
      'COST_LIMIT',
      `本月 AI 估算费用已达提醒线（提醒线 ¥${status.limitCny.toFixed(2)}，当前约 ¥${status.spentCny.toFixed(2)}）。继续调用会多花钱。`,
      409,
      status,
    );
  }
  return status;
}

function estimateTokensFromText(text) {
  // Conservative upper-ish character-based estimate for missing usage fields (Chinese ~1 char/token).
  return Math.max(1, String(text || '').length);
}

function messageText(messages) {
  return messages.map((m) => String(m.content || '')).join('\n');
}

function normalizeUsage(data, messages, content, settings, now) {
  const u = data?.usage || null;
  let hit;
  let miss;
  let out;
  let estimated = false;
  let period = isBeijingPeak(now) ? 'peak' : 'offpeak';
  if (u && Number.isFinite(Number(u.prompt_tokens)) && Number.isFinite(Number(u.completion_tokens))) {
    hit = Number.isFinite(Number(u.prompt_cache_hit_tokens)) ? Number(u.prompt_cache_hit_tokens) : Number(u.prompt_tokens_details?.cached_tokens) || 0;
    miss = Number.isFinite(Number(u.prompt_cache_miss_tokens))
      ? Number(u.prompt_cache_miss_tokens)
      : Math.max(0, Number(u.prompt_tokens) - hit);
    out = Number(u.completion_tokens);
    if (!Number.isFinite(hit)) hit = 0;
    if (!Number.isFinite(miss)) miss = 0;
  } else {
    estimated = true;
    period = 'peak';
    hit = 0;
    miss = estimateTokensFromText(messageText(messages));
    out = Number.isFinite(Number(u?.completion_tokens)) ? Number(u.completion_tokens) : estimateTokensFromText(content);
  }
  hit = Math.max(0, Math.round(hit));
  miss = Math.max(0, Math.round(miss));
  out = Math.max(0, Math.round(out));
  const prices = settings.ai.prices?.[period] || settings.ai.prices?.peak || DEFAULT_PRICES.peak;
  const cost = (hit * Number(prices.cache_hit) + miss * Number(prices.cache_miss) + out * Number(prices.output)) / 1e6;
  return {
    peak: period === 'peak',
    estimated,
    cache_hit_tokens: hit,
    cache_miss_tokens: miss,
    output_tokens: out,
    total_tokens: hit + miss + out,
    prices: {
      cache_hit: Number(prices.cache_hit),
      cache_miss: Number(prices.cache_miss),
      output: Number(prices.output),
    },
    estimated_cny: Math.round((Number.isFinite(cost) ? cost : 0) * 1e8) / 1e8,
  };
}

function recordUsage(root, { kind, subjectId, settings, now, data, messages, content }) {
  const usage = normalizeUsage(data, messages, content, settings, now);
  const entry = {
    ts: now.toISOString(),
    month: localMonthKey(now),
    kind,
    subject_id: subjectId || null,
    model: settings.ai.model,
    peak: usage.peak,
    estimated: usage.estimated,
    cache_hit_tokens: usage.cache_hit_tokens,
    cache_miss_tokens: usage.cache_miss_tokens,
    output_tokens: usage.output_tokens,
    total_tokens: usage.total_tokens,
    prices: usage.prices,
    estimated_cny: usage.estimated_cny,
    request_id: data?.id || null,
    app_version: APP_VERSION,
  };
  try { appendUsage(root, entry); } catch { /* usage is an estimate; never lose the user's actual action because of ledger write */ }
  return entry;
}

function mapHttpError(status, data) {
  if (status === 401) return new AppError('AI_INVALID_KEY', 'API 密钥无效或已被删除，请到设置里检查密钥。', 502);
  if (status === 402) return new AppError('AI_INSUFFICIENT_BALANCE', 'DeepSeek 账户余额不足，请充值后再试。', 502);
  if (status === 429) return new AppError('AI_RATE_LIMIT', '模型服务限流或请求过于频繁，请稍后再试。', 502);
  if (status >= 500) return new AppError('AI_UPSTREAM', '模型服务暂时不可用，请稍后再试。', 502);
  const msg = typeof data?.error?.message === 'string' ? trimTo(data.error.message, 200) : '';
  return new AppError('AI_HTTP_ERROR', `模型接口返回错误${status ? `（${status}）` : ''}${msg ? `：${msg}` : '，请稍后再试。'}`, 502);
}

async function chatCompletion(root, settings, key, {
  kind, subjectId = null, messages, jsonMode = false, maxTokens = 800, now = new Date(),
}) {
  const url = `${settings.ai.base_url.replace(/\/+$/, '')}/chat/completions`;
  const isDeepSeek = /(^|\.)deepseek\.com$/i.test(new URL(settings.ai.base_url).hostname) || /^deepseek-/i.test(settings.ai.model);
  const body = {
    model: settings.ai.model,
    messages,
    max_tokens: maxTokens,
    temperature: 0.2,
    stream: false,
  };
  if (isDeepSeek) body.thinking = { type: 'disabled' };
  if (jsonMode) body.response_format = { type: 'json_object' };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${key}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
      redirect: 'error',
    });
  } catch (err) {
    clearTimeout(timer);
    if (err?.name === 'AbortError') throw new AppError('AI_TIMEOUT', '模型请求超时，请检查网络或稍后再试。', 502);
    throw new AppError('AI_NETWORK', '网络不通或无法连接模型服务，请检查网络后重试。', 502);
  }
  clearTimeout(timer);

  let data = null;
  try { data = await res.json(); } catch { /* handled below */ }
  let content = null;
  try { content = data?.choices?.[0]?.message?.content; } catch { content = null; }
  let usageEntry = null;
  if (data && (data.usage || res.ok)) {
    usageEntry = recordUsage(root, { kind, subjectId, settings, now, data, messages, content });
  }
  if (!res.ok) {
    const appErr = mapHttpError(res.status, data);
    appErr.details = { status: res.status, kind, usage: usageEntry };
    throw appErr;
  }
  if (typeof content !== 'string' || !content.trim()) {
    const err = new AppError('AI_EMPTY_RESPONSE', '模型没有返回可用内容，请稍后再试。', 502);
    err.details = { usage: usageEntry };
    throw err;
  }
  return { content, data, usage: usageEntry };
}

async function jsonTask(root, settings, key, options, validate) {
  let lastValidationError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const res = await chatCompletion(root, settings, key, options);
    let parsed;
    try {
      parsed = JSON.parse(res.content);
    } catch (err) {
      lastValidationError = new Error('返回内容不是合法 JSON');
      if (attempt === 0) continue;
      break;
    }
    try {
      const value = validate(parsed);
      return { value, usage: res.usage, attempts: attempt + 1 };
    } catch (err) {
      lastValidationError = err;
      if (attempt === 0) continue;
      break;
    }
  }
  throw new AppError('AI_BAD_FORMAT', 'AI 返回的格式不符合要求，重试后仍未成功。你可以稍后再试，或继续使用手动/默认方式。', 502);
}

function requireKey(root) {
  const key = readApiKey(root);
  if (!key) throw new AppError('AI_NOT_CONFIGURED', '还没有配置模型 API 密钥，请先到「设置 → 模型与 API」填写。', 400);
  return key;
}

export async function suggestWeight(root, settings, errorReason, { confirmOverLimit = false, subjectId = null, now = new Date() } = {}) {
  const key = requireKey(root);
  assertCostAllowed(root, settings, { confirmOverLimit, now });
  const messages = [
    { role: 'system', content: readPrompt('weight', root) },
    { role: 'user', content: `错题原因（只有文字）：\n${errorReason}` },
  ];
  const { value, usage, attempts } = await jsonTask(root, settings, key, {
    kind: 'weight_suggest', subjectId, messages, jsonMode: true, maxTokens: 300, now,
  }, (obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('不是 JSON 对象');
    const w = Number(obj.weight);
    if (!Number.isFinite(w)) throw new Error('weight 不是数字');
    const reason = typeof obj.reason === 'string' ? trimTo(obj.reason, 120) : '';
    if (!reason) throw new Error('缺少 reason');
    return { weightTenths: suggestedTenthsFromNumber(w), reason };
  });
  return { weightTenths: value.weightTenths, reason: value.reason, usage, attempts };
}

export async function adjustFeedback(root, settings, items, { confirmOverLimit = false, subjectId = null, now = new Date() } = {}) {
  const key = readApiKey(root);
  if (!key) return { status: 'not_configured', factors: null, message: '还没有配置模型 API 密钥，本次按四档基础乘数更新权重。' };
  assertCostAllowed(root, settings, { confirmOverLimit, now });
  const messages = [
    { role: 'system', content: readPrompt('feedback', root) },
    {
      role: 'user',
      content: JSON.stringify({
        items: items.map((it) => ({
          id: it.id,
          state: it.state,
          state_label: stateLabel(it.state),
          note: it.note || '',
        })),
      }, null, 2),
    },
  ];
  try {
    const { value, usage, attempts } = await jsonTask(root, settings, key, {
      kind: 'feedback', subjectId, messages, jsonMode: true, maxTokens: 1200, now,
    }, (obj) => {
      if (!obj || !Array.isArray(obj.items)) throw new Error('缺少 items 数组');
      const expected = new Map(items.map((i) => [i.id, i]));
      if (obj.items.length !== expected.size) throw new Error('返回的题目数量不一致');
      const map = new Map();
      for (const it of obj.items) {
        if (!it || typeof it.id !== 'string' || !expected.has(it.id) || map.has(it.id)) throw new Error('题目 id 重复、缺失或不认识');
        const factorHundredths = factorToHundredths(it.factor);
        if (factorHundredths === null) throw new Error('factor 超出 0.95～1.05');
        const source = expected.get(it.id);
        const reason = typeof it.reason === 'string' ? trimTo(it.reason, 120) : '';
        // Without optional text, code enforces exactly 1.00 regardless of the model's number.
        map.set(it.id, { factorHundredths: source.note ? factorHundredths : 100, reason: source.note ? reason : '' });
      }
      return map;
    });
    return { status: 'ok', factors: value, usage, attempts };
  } catch (err) {
    if (err?.code === 'COST_LIMIT' || err?.code === 'AI_NOT_CONFIGURED') throw err;
    return { status: 'fallback', factors: null, message: err?.message || 'AI 调用失败，本次按四档基础乘数更新权重。' };
  }
}

export async function callMonthlySummary(root, settings, snapshot, { confirmOverLimit = false, subjectId = null, now = new Date() } = {}) {
  const key = readApiKey(root);
  if (!key) return { status: 'not_configured', summary: null, error: '还没有配置模型 API 密钥。' };
  assertCostAllowed(root, settings, { confirmOverLimit, now });
  const messages = [
    { role: 'system', content: readPrompt('monthly', root) },
    { role: 'user', content: `下面是代码计算好的月报统计 JSON（只作为写总结的依据）：\n${JSON.stringify(snapshot, null, 2)}` },
  ];
  try {
    const res = await chatCompletion(root, settings, key, {
      kind: 'monthly_summary', subjectId, messages, jsonMode: false, maxTokens: 1600, now,
    });
    let text = res.content.trim();
    if (text.length > 6000) text = text.slice(0, 6000);
    if (!text) return { status: 'failed', summary: null, error: '模型返回了空内容。' };
    return { status: 'ok', summary: text, usage: res.usage };
  } catch (err) {
    if (err?.code === 'COST_LIMIT') throw err;
    return { status: 'failed', summary: null, error: err?.message || 'AI 调用失败。' };
  }
}

export async function testConnection(root, settings, keyOverride = null) {
  const key = (typeof keyOverride === 'string' && keyOverride.trim()) ? keyOverride.trim() : readApiKey(root);
  if (!key) throw new AppError('AI_NOT_CONFIGURED', '还没有填写 API 密钥，请先输入或保存密钥。', 400);
  const url = `${settings.ai.base_url.replace(/\/+$/, '')}/models`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  let res;
  try {
    res = await fetch(url, {
      headers: { Authorization: `Bearer ${key}` },
      signal: controller.signal,
      redirect: 'error',
    });
  } catch (err) {
    clearTimeout(timer);
    if (err?.name === 'AbortError') throw new AppError('AI_TIMEOUT', '连接测试超时，请检查网络。', 502);
    throw new AppError('AI_NETWORK', '网络不通或无法连接模型服务，请检查网络。', 502);
  }
  clearTimeout(timer);
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  if (!res.ok) {
    if (res.status === 401) throw new AppError('AI_INVALID_KEY', 'API 密钥无效，请检查是否复制完整。', 400);
    throw mapHttpError(res.status, data);
  }
  const models = Array.isArray(data?.data) ? data.data.map((m) => m?.id).filter(Boolean) : [];
  return { ok: true, models, modelAvailable: !models.length ? null : models.includes(settings.ai.model) };
}

export function officialPrices() {
  return structuredClone(OFFICIAL_PRICES);
}

export function clientStateLabels() {
  return Object.fromEntries(Object.entries(STATES).map(([k, v]) => [k, { label: v.label, description: v.description, multiplierLabel: v.multiplierLabel }]));
}
