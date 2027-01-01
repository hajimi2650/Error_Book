import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export class AppError extends Error {
  constructor(code, message, status = 400, details = null) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export function pad2(n) { return String(n).padStart(2, '0'); }

/** Local calendar date key (YYYY-MM-DD), following the computer's timezone. */
export function localDateKey(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function localMonthKey(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}

export function localDateKeyOfIso(iso) {
  return iso ? localDateKey(new Date(iso)) : null;
}

export function localTimeKey(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}-${String(d.getMilliseconds()).padStart(3, '0')}`;
}

export function nowIso() { return new Date().toISOString(); }

export function parseDateKeyUTC(dateKey) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey || '');
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

export function daysBetweenKeys(fromKey, toKey) {
  const a = parseDateKeyUTC(fromKey);
  const b = parseDateKeyUTC(toKey);
  if (a === null || b === null) return null;
  return Math.round((b - a) / 86400000);
}

export function addDaysKey(dateKey, n) {
  const ms = parseDateKeyUTC(dateKey);
  if (ms === null) return null;
  const d = new Date(ms + n * 86400000);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

export function monthKeyOf(dateKey) { return dateKey ? dateKey.slice(0, 7) : dateKey; }

export function previousMonthKey(monthKey) {
  const [y, m] = monthKey.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 2, 1));
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}`;
}

export function daysInMonth(monthKey) {
  const [y, m] = monthKey.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

export function daysOfMonth(monthKey) {
  const n = daysInMonth(monthKey);
  return Array.from({ length: n }, (_, i) => `${monthKey}-${pad2(i + 1)}`);
}

export function isLastDayOfMonth(dateKey) {
  return dateKey.slice(8, 10) === pad2(daysInMonth(dateKey.slice(0, 7)));
}

export function monthLabel(monthKey) {
  const [y, m] = monthKey.split('-');
  return `${y}年${Number(m)}月`;
}

export function newId(prefix = '') {
  return `${prefix}${prefix ? '_' : ''}${crypto.randomBytes(10).toString('hex')}`;
}

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('hex');
}

export function clamp(n, min, max) { return Math.min(max, Math.max(min, n)); }

export function isValidWeightTenths(n) {
  return Number.isInteger(n) && n >= 5 && n <= 100;
}

export function roundHalfUpPositive(numerator, denominator) {
  if (!Number.isFinite(numerator) || numerator < 0 || denominator <= 0) return NaN;
  return Math.floor((numerator + denominator / 2) / denominator);
}

export function weightTenthsToNumber(t) { return t / 10; }
export function formatWeight(t) { return (t / 10).toFixed(1); }

export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

export function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function pathExists(p) {
  try { fs.accessSync(p); return true; } catch { return false; }
}

export function readJsonFile(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err && err.code === 'ENOENT') return fallback;
    throw err;
  }
}

export function atomicWriteFileSync(file, data, options = {}) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, data, options);
  fs.renameSync(tmp, file);
}

export function atomicWriteJsonSync(file, value) {
  atomicWriteFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

export function trimTo(value, max) {
  return String(value ?? '').trim().slice(0, max);
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

export function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function removeDirSafe(dir) {
  if (!dir) return;
  fs.rmSync(dir, { recursive: true, force: true });
}

const beijingFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Shanghai', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

/** Official DeepSeek peak window: Beijing Mon-Fri 09:00-12:00 and 14:00-18:00. Holidays are not detected automatically. */
export function isBeijingPeak(date = new Date()) {
  const parts = beijingFormatter.formatToParts(date instanceof Date ? date : new Date(date));
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const weekday = get('weekday');
  const hour = Number(get('hour'));
  const minute = Number(get('minute'));
  const mins = hour * 60 + minute;
  const weekdayOk = weekday !== 'Sat' && weekday !== 'Sun';
  return weekdayOk && ((mins >= 9 * 60 && mins < 12 * 60) || (mins >= 14 * 60 && mins < 18 * 60));
}

export function currentUserGrant() {
  if (process.platform !== 'win32') return null;
  const domain = process.env.USERDOMAIN || '';
  const user = process.env.USERNAME || os.userInfo().username;
  return domain ? `${domain}\\${user}` : user;
}

export function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

export function toSafeRelativePath(p) {
  const normalized = String(p).replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return null;
  const parts = normalized.split('/');
  if (parts.some((seg) => seg === '' || seg === '.' || seg === '..')) return null;
  return parts.join('/');
}

export function pluralCount(n, unit) {
  return `${n} ${unit}`;
}
