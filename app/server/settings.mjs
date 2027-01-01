import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  resolvePaths, DEFAULT_SETTINGS, cloneDefaults, OFFICIAL_PRICES,
} from './config.mjs';
import {
  AppError, atomicWriteJsonSync, ensureDir, localMonthKey, localTimeKey, pathExists, readJsonFile,
} from './util.mjs';
import { createLogger } from './logging.mjs';

export function ensureRootLayout(root) {
  const paths = resolvePaths(root);
  for (const dir of [paths.dataDir, paths.subjectsDir, paths.backupsRoot, paths.exportsDir, paths.logsDir]) {
    ensureDir(dir);
  }
  return paths;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function validateBaseUrl(value) {
  const text = String(value ?? '').trim().replace(/\/+$/, '');
  let url;
  try { url = new URL(text); } catch { throw new AppError('AI_URL_INVALID', '模型 API 地址不是合法网址。'); }
  if (url.protocol !== 'https:') throw new AppError('AI_URL_INVALID', '模型 API 地址必须使用 HTTPS。');
  if (url.username || url.password) throw new AppError('AI_URL_INVALID', '模型 API 地址不能包含用户名或密码。');
  if (url.search || url.hash) throw new AppError('AI_URL_INVALID', '模型 API 地址不能包含查询参数或锚点。');
  return text;
}

function normalizePrices(raw, fallback = DEFAULT_SETTINGS.ai.prices) {
  const out = {};
  for (const period of ['peak', 'offpeak']) {
    out[period] = {};
    for (const field of ['cache_hit', 'cache_miss', 'output']) {
      const n = Number(raw?.[period]?.[field]);
      out[period][field] = Number.isFinite(n) && n >= 0 ? n : fallback[period][field];
    }
  }
  return out;
}

const MAX_COUNTDOWN_NAME = 30;

function isValidDateKey(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  if (y < 1000 || y > 9999) return false;
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function normalizeCountdown(raw) {
  if (!isPlainObject(raw)) return null;
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  const date = typeof raw.date === 'string' ? raw.date.trim() : '';
  if (!name || name.length > MAX_COUNTDOWN_NAME || /[\u0000-\u001f\u007f]/.test(name)) return null;
  if (!isValidDateKey(date)) return null;
  return { name, date };
}

export function normalizeSettings(raw) {
  const base = cloneDefaults();
  const src = isPlainObject(raw) ? raw : {};
  const out = base;
  if (src.theme === 'dark' || src.theme === 'light') out.theme = src.theme;
  if (typeof src.last_subject_id === 'string' || src.last_subject_id === null) out.last_subject_id = src.last_subject_id;
  if (Number.isInteger(src.backup_keep) && src.backup_keep >= 5 && src.backup_keep <= 200) out.backup_keep = src.backup_keep;
  if (typeof src.weight_hint_seen === 'boolean') out.weight_hint_seen = src.weight_hint_seen;
  out.countdown = normalizeCountdown(src.countdown);
  if (src.question_sort === 'recent_done' || src.question_sort === 'recent_upload') out.question_sort = src.question_sort;
  if (src.note_image_view === 'list' || src.note_image_view === 'grid') out.note_image_view = src.note_image_view;
  const ai = isPlainObject(src.ai) ? src.ai : {};
  try {
    if (ai.base_url) out.ai.base_url = validateBaseUrl(ai.base_url);
  } catch { /* keep default */ }
  if (typeof ai.model === 'string' && ai.model.trim()) out.ai.model = ai.model.trim().slice(0, 120);
  const limit = Number(ai.monthly_limit_cny);
  if (Number.isFinite(limit) && limit >= 0 && limit <= 1e9) out.ai.monthly_limit_cny = limit;
  out.ai.prices = normalizePrices(ai.prices, out.ai.prices);
  return out;
}

export function loadSettings(root) {
  const paths = resolvePaths(root);
  ensureRootLayout(root);
  let raw;
  try {
    if (pathExists(paths.settingsFile)) {
      raw = JSON.parse(fs.readFileSync(paths.settingsFile, 'utf8'));
    } else {
      raw = cloneDefaults();
      atomicWriteJsonSync(paths.settingsFile, raw);
    }
  } catch (err) {
    try {
      if (pathExists(paths.settingsFile)) {
        fs.copyFileSync(paths.settingsFile, path.join(paths.dataDir, `settings.corrupt-${localTimeKey()}.json`));
      }
    } catch { /* ignore */ }
    raw = cloneDefaults();
    atomicWriteJsonSync(paths.settingsFile, raw);
  }
  const normalized = normalizeSettings(raw);
  return normalized;
}

export function saveSettings(root, settings) {
  const paths = resolvePaths(root);
  const normalized = normalizeSettings(settings);
  atomicWriteJsonSync(paths.settingsFile, normalized);
  return normalized;
}

export function updateSettings(root, patch) {
  const current = loadSettings(root);
  const next = structuredClone(current);
  if (!isPlainObject(patch)) throw new AppError('SETTINGS_INVALID', '设置参数格式不对。');

  if (Object.prototype.hasOwnProperty.call(patch, 'theme')) {
    if (patch.theme !== 'dark' && patch.theme !== 'light') throw new AppError('SETTINGS_INVALID', '外观主题只能是深色或浅色。');
    next.theme = patch.theme;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'last_subject_id')) {
    if (patch.last_subject_id !== null && typeof patch.last_subject_id !== 'string') throw new AppError('SETTINGS_INVALID', '上次科目参数不对。');
    next.last_subject_id = patch.last_subject_id;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'backup_keep')) {
    const n = Number(patch.backup_keep);
    if (!Number.isInteger(n) || n < 5 || n > 200) throw new AppError('SETTINGS_INVALID', '备份保留份数必须是 5～200 的整数。');
    next.backup_keep = n;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'weight_hint_seen')) {
    if (typeof patch.weight_hint_seen !== 'boolean') throw new AppError('SETTINGS_INVALID', '提示状态参数不对。');
    next.weight_hint_seen = patch.weight_hint_seen;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'countdown')) {
    if (patch.countdown === null) {
      next.countdown = null;
    } else if (!isPlainObject(patch.countdown)) {
      throw new AppError('SETTINGS_INVALID', '倒数日参数格式不对。');
    } else {
      const name = typeof patch.countdown.name === 'string' ? patch.countdown.name.trim() : '';
      const date = typeof patch.countdown.date === 'string' ? patch.countdown.date.trim() : '';
      if (!name) throw new AppError('SETTINGS_INVALID', '请填写倒数日名称。');
      if (name.length > MAX_COUNTDOWN_NAME) throw new AppError('SETTINGS_INVALID', `倒数日名称最多 ${MAX_COUNTDOWN_NAME} 个字符。`);
      if (/[\u0000-\u001f\u007f]/.test(name)) throw new AppError('SETTINGS_INVALID', '倒数日名称不能包含换行或控制字符。');
      if (!isValidDateKey(date)) throw new AppError('SETTINGS_INVALID', '倒数日日期格式不对，请选择有效日期。');
      next.countdown = { name, date };
    }
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'question_sort')) {
    if (patch.question_sort !== 'recent_done' && patch.question_sort !== 'recent_upload') {
      throw new AppError('SETTINGS_INVALID', '错题库排序方式只能是最近做过或最近上传。');
    }
    next.question_sort = patch.question_sort;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'note_image_view')) {
    if (patch.note_image_view !== 'list' && patch.note_image_view !== 'grid') {
      throw new AppError('SETTINGS_INVALID', '笔记图片显示方式只能是列表或网格。');
    }
    next.note_image_view = patch.note_image_view;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'ai')) {
    if (!isPlainObject(patch.ai)) throw new AppError('SETTINGS_INVALID', 'AI 设置格式不对。');
    next.ai = structuredClone(next.ai);
    const ai = patch.ai;
    if (Object.prototype.hasOwnProperty.call(ai, 'base_url')) next.ai.base_url = validateBaseUrl(ai.base_url);
    if (Object.prototype.hasOwnProperty.call(ai, 'model')) {
      if (typeof ai.model !== 'string' || !ai.model.trim() || ai.model.trim().length > 120) throw new AppError('SETTINGS_INVALID', '模型名称不能为空，且不超过 120 个字符。');
      next.ai.model = ai.model.trim();
    }
    if (Object.prototype.hasOwnProperty.call(ai, 'monthly_limit_cny')) {
      const n = Number(ai.monthly_limit_cny);
      if (!Number.isFinite(n) || n < 0 || n > 1e9) throw new AppError('SETTINGS_INVALID', '月费用提醒线必须是不小于 0 的数字。');
      next.ai.monthly_limit_cny = Math.round(n * 100) / 100;
    }
    if (Object.prototype.hasOwnProperty.call(ai, 'prices')) {
      if (!isPlainObject(ai.prices)) throw new AppError('SETTINGS_INVALID', '模型单价格式不对。');
      const merged = { peak: { ...next.ai.prices.peak }, offpeak: { ...next.ai.prices.offpeak } };
      for (const period of ['peak', 'offpeak']) {
        if (!isPlainObject(ai.prices[period])) throw new AppError('SETTINGS_INVALID', '模型单价缺少时段信息。');
        for (const field of ['cache_hit', 'cache_miss', 'output']) {
          if (Object.prototype.hasOwnProperty.call(ai.prices[period], field)) {
            const n = Number(ai.prices[period][field]);
            if (!Number.isFinite(n) || n < 0 || n > 1e9) throw new AppError('SETTINGS_INVALID', '模型单价必须是不小于 0 的数字（元/百万 tokens）。');
            merged[period][field] = n;
          }
        }
      }
      next.ai.prices = merged;
    }
  }
  return saveSettings(root, next);
}

export function officialPricesFor(model) {
  return Object.prototype.hasOwnProperty.call(OFFICIAL_PRICES, model) ? structuredClone(OFFICIAL_PRICES[model]) : null;
}

function normalizeKeyText(key) {
  if (typeof key !== 'string') throw new AppError('API_KEY_INVALID', 'API 密钥必须是文本。');
  const k = key.trim();
  if (!k) throw new AppError('API_KEY_INVALID', 'API 密钥不能为空。');
  if (k.length < 8 || k.length > 512) throw new AppError('API_KEY_INVALID', 'API 密钥长度看起来不对，请检查是否完整粘贴。');
  if (/\s|[\u0000-\u001f\u007f]/.test(k)) throw new AppError('API_KEY_INVALID', 'API 密钥不能包含空格、换行或控制字符。');
  return k;
}

export function readApiKey(root) {
  const paths = resolvePaths(root);
  try {
    if (!pathExists(paths.secretsFile)) return null;
    const data = JSON.parse(fs.readFileSync(paths.secretsFile, 'utf8'));
    const key = typeof data?.api_key === 'string' ? data.api_key.trim() : '';
    return key || null;
  } catch {
    return null;
  }
}

export function maskApiKey(key) {
  if (!key) return '';
  const last4 = key.slice(-4);
  return key.startsWith('sk-') ? `sk-****...${last4}` : `****...${last4}`;
}

export function getApiKeyInfo(root) {
  const key = readApiKey(root);
  return { configured: Boolean(key), hint: key ? maskApiKey(key) : '' };
}

function applySecretsAcl(root, file) {
  const paths = resolvePaths(root);
  const logger = createLogger(paths.logsDir, { silent: true });
  if (process.platform !== 'win32') {
    try { fs.chmodSync(file, 0o600); return true; } catch (err) { logger.error(`chmod secrets failed: ${err.message}`); return false; }
  }
  const who = process.env.USERDOMAIN
    ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}`
    : process.env.USERNAME;
  if (!who) return false;
  const res = spawnSync('icacls', [file, '/inheritance:r', '/grant:r', `${who}:(F)`], {
    windowsHide: true, encoding: 'utf8',
  });
  if (res.error || res.status !== 0) {
    logger.error(`icacls secrets failed: ${res.error?.message || res.stderr || res.stdout || `exit ${res.status}`}`.trim());
    return false;
  }
  return true;
}

export function saveApiKey(root, key) {
  const paths = resolvePaths(root);
  const clean = normalizeKeyText(key);
  ensureDir(paths.dataDir);
  fs.writeFileSync(paths.secretsFile, JSON.stringify({ api_key: clean, updated_at: new Date().toISOString() }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  const aclOk = applySecretsAcl(root, paths.secretsFile);
  if (!aclOk) {
    // Enforce "only current user can read": never leave a key with lax permissions.
    try { fs.rmSync(paths.secretsFile, { force: true }); } catch { /* ignore */ }
    throw new AppError('SECRET_ACL_FAILED', '无法把密钥文件权限限制为当前 Windows 用户，密钥没有保存。请确认项目不在 FAT/exFAT 或受限目录中。', 500);
  }
  return getApiKeyInfo(root);
}

export function deleteApiKey(root) {
  const paths = resolvePaths(root);
  try { fs.rmSync(paths.secretsFile, { force: true }); } catch (err) { throw new AppError('API_KEY_DELETE_FAILED', '删除密钥失败，请检查文件是否被占用。', 500); }
  return { configured: false, hint: '' };
}

export function appendUsage(root, entry) {
  const paths = resolvePaths(root);
  ensureDir(paths.dataDir);
  fs.appendFileSync(paths.usageFile, JSON.stringify(entry) + '\n', 'utf8');
}

export function readUsage(root) {
  const paths = resolvePaths(root);
  if (!pathExists(paths.usageFile)) return [];
  const lines = fs.readFileSync(paths.usageFile, 'utf8').split(/\r?\n/);
  const out = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const item = JSON.parse(line);
      if (item && typeof item === 'object') out.push(item);
    } catch { /* skip one malformed line; usage is an estimate */ }
  }
  return out;
}

export function getMonthUsage(root, month = localMonthKey()) {
  const entries = readUsage(root).filter((e) => e.month === month);
  let spentCny = 0;
  let cacheHitTokens = 0;
  let cacheMissTokens = 0;
  let outputTokens = 0;
  for (const e of entries) {
    spentCny += Number(e.estimated_cny) || 0;
    cacheHitTokens += Number(e.cache_hit_tokens) || 0;
    cacheMissTokens += Number(e.cache_miss_tokens) || 0;
    outputTokens += Number(e.output_tokens) || 0;
  }
  return {
    month,
    calls: entries.length,
    spentCny: Math.round(spentCny * 1e6) / 1e6,
    cacheHitTokens,
    cacheMissTokens,
    outputTokens,
  };
}

export function settingsForClient(root) {
  const settings = loadSettings(root);
  return {
    theme: settings.theme,
    last_subject_id: settings.last_subject_id,
    backup_keep: settings.backup_keep,
    weight_hint_seen: settings.weight_hint_seen,
    countdown: settings.countdown,
    question_sort: settings.question_sort,
    note_image_view: settings.note_image_view,
    ai: {
      ...settings.ai,
      ...getApiKeyInfo(root),
      ...getMonthUsage(root),
    },
  };
}

export function resetCorruptSettingsFile(root) {
  const paths = resolvePaths(root);
  try { fs.rmSync(paths.settingsFile, { force: true }); } catch { /* ignore */ }
  return loadSettings(root);
}

export function readJsonOrNull(file) {
  try { return readJsonFile(file, null); } catch { return null; }
}
