import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FORMAT_VERSION } from './config.mjs';
import { AppError, atomicWriteJsonSync, ensureDir, pathExists, readJsonFile } from './util.mjs';

export const DB_SCHEMA_VERSION = FORMAT_VERSION;

export const REQUIRED_TABLES = [
  'meta', 'questions', 'images', 'completions', 'feedbacks', 'weight_events',
  'daily_draws', 'reports', 'recycle_images',
];

const SUBJECT_ID_RE = /^sub_[a-z0-9]{6,40}$/i;
export function assertSubjectId(id) {
  if (typeof id !== 'string' || !SUBJECT_ID_RE.test(id)) {
    throw new AppError('SUBJECT_NOT_FOUND', '找不到这个科目。', 404);
  }
  return id;
}

export function subjectDir(root, id) {
  return path.join(root, 'data', 'subjects', assertSubjectId(id));
}
export function subjectMetaPath(root, id) { return path.join(subjectDir(root, id), 'meta.json'); }
export function subjectTreePath(root, id) { return path.join(subjectDir(root, id), 'knowledge-tree.md'); }
export function subjectDbPath(root, id) { return path.join(subjectDir(root, id), 'wrongbook.db'); }
export function subjectImagesDir(root, id) { return path.join(subjectDir(root, id), 'images'); }
export function subjectRecycleImagesDir(root, id) { return path.join(subjectDir(root, id), 'images', '_recycled'); }

export function readSubjectMeta(root, id) {
  const file = subjectMetaPath(root, id);
  if (!pathExists(file)) throw new AppError('SUBJECT_NOT_FOUND', '找不到这个科目。', 404);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new AppError('SUBJECT_META_CORRUPT', '科目信息文件损坏，无法读取。', 500);
  }
}

export function writeSubjectMeta(root, id, meta) {
  atomicWriteJsonSync(subjectMetaPath(root, id), meta);
  return meta;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS questions (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL DEFAULT '',
  main_category TEXT NOT NULL,
  aux_tags TEXT NOT NULL DEFAULT '[]',
  error_reason TEXT NOT NULL,
  weight_tenths INTEGER NOT NULL CHECK(weight_tenths BETWEEN 5 AND 100),
  ai_initial_weight_tenths INTEGER CHECK(ai_initial_weight_tenths IS NULL OR (ai_initial_weight_tenths BETWEEN 5 AND 100)),
  ai_initial_reason TEXT,
  created_at TEXT NOT NULL,
  upload_date TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_questions_created ON questions(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_questions_main ON questions(main_category);
CREATE TABLE IF NOT EXISTS images (
  id TEXT PRIMARY KEY,
  question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  file_name TEXT NOT NULL UNIQUE,
  sort_order INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_images_question ON images(question_id, sort_order);
CREATE TABLE IF NOT EXISTS completions (
  id TEXT PRIMARY KEY,
  question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  completed_date TEXT NOT NULL,
  completed_at TEXT NOT NULL,
  was_extra INTEGER NOT NULL CHECK(was_extra IN (0,1)),
  target_at_completion INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_completions_question_date ON completions(question_id, completed_date);
CREATE INDEX IF NOT EXISTS idx_completions_date ON completions(completed_date);
CREATE INDEX IF NOT EXISTS idx_completions_at ON completions(completed_at);
CREATE TABLE IF NOT EXISTS feedbacks (
  id TEXT PRIMARY KEY,
  completion_id TEXT NOT NULL UNIQUE REFERENCES completions(id) ON DELETE CASCADE,
  question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK(state IN ('easy','ok','hint','lost')),
  note TEXT NOT NULL DEFAULT '',
  base_multiplier_hundredths INTEGER NOT NULL,
  ai_factor_hundredths INTEGER NOT NULL,
  ai_reason TEXT,
  old_weight_tenths INTEGER NOT NULL,
  new_weight_tenths INTEGER NOT NULL,
  feedback_date TEXT NOT NULL,
  submitted_at TEXT NOT NULL,
  weight_event_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_feedbacks_question_date ON feedbacks(question_id, feedback_date);
CREATE INDEX IF NOT EXISTS idx_feedbacks_date ON feedbacks(feedback_date);
CREATE TABLE IF NOT EXISTS weight_events (
  id TEXT PRIMARY KEY,
  question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  old_tenths INTEGER CHECK(old_tenths IS NULL OR (old_tenths BETWEEN 5 AND 100)),
  new_tenths INTEGER NOT NULL CHECK(new_tenths BETWEEN 5 AND 100),
  reason TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('initial','manual_edit','feedback','undo')),
  ref_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_weight_events_question_created ON weight_events(question_id, created_at DESC);
CREATE TABLE IF NOT EXISTS daily_draws (
  id TEXT PRIMARY KEY,
  question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  draw_date TEXT NOT NULL,
  drawn_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','done','expired')),
  eligible_count INTEGER NOT NULL,
  eligible_weight_sum_tenths INTEGER NOT NULL,
  question_weight_tenths INTEGER NOT NULL,
  probability REAL NOT NULL,
  algorithm TEXT NOT NULL DEFAULT 'A-Res'
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_daily_pending_per_date ON daily_draws(draw_date) WHERE status='pending';
CREATE INDEX IF NOT EXISTS idx_daily_draws_question_date ON daily_draws(question_id, draw_date);
CREATE INDEX IF NOT EXISTS idx_daily_draws_date ON daily_draws(draw_date);
CREATE TABLE IF NOT EXISTS reports (
  month TEXT PRIMARY KEY,
  generated_at TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  ai_summary TEXT,
  ai_status TEXT NOT NULL CHECK(ai_status IN ('ok','failed','not_configured','skipped')),
  ai_error TEXT
);
CREATE TABLE IF NOT EXISTS recycle_images (
  file_name TEXT PRIMARY KEY,
  original_question_id TEXT,
  deleted_at TEXT NOT NULL,
  reason TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS notes (
  question_id TEXT PRIMARY KEY REFERENCES questions(id) ON DELETE CASCADE,
  content_html TEXT NOT NULL DEFAULT '',
  content_text TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS note_images (
  id TEXT PRIMARY KEY,
  question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  file_name TEXT NOT NULL UNIQUE,
  sort_order INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_note_images_question ON note_images(question_id, sort_order);
`;

export function openDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');
  return db;
}

export function initSubjectDb(dbPath) {
  ensureDir(path.dirname(dbPath));
  const db = openDb(dbPath);
  try {
    db.exec('PRAGMA journal_mode = DELETE;');
    db.exec(SCHEMA_SQL);
    db.exec(`INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', '${DB_SCHEMA_VERSION}');`);
    db.exec(`INSERT OR IGNORE INTO meta(key, value) VALUES ('created_at', '${new Date().toISOString()}');`);
    db.exec(`PRAGMA user_version = ${DB_SCHEMA_VERSION};`);
  } finally {
    db.close();
  }
}

/** Add the optional per-question note tables to an existing subject database in place. */
export function ensureSubjectNoteSchema(dbPath) {
  if (!pathExists(dbPath)) return;
  withDb(dbPath, (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS notes (
        question_id TEXT PRIMARY KEY REFERENCES questions(id) ON DELETE CASCADE,
        content_html TEXT NOT NULL DEFAULT '',
        content_text TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS note_images (
        id TEXT PRIMARY KEY,
        question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
        file_name TEXT NOT NULL UNIQUE,
        sort_order INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_note_images_question ON note_images(question_id, sort_order);
    `);
  });
}

export function getSchemaVersion(db) {
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
    if (!row) return null;
    const n = Number(row.value);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

export function listTables(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
}

export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

export function withDb(dbPath, fn) {
  const db = openDb(dbPath);
  try { return fn(db); } finally { db.close(); }
}

export function queryAll(dbPath, sql, ...params) {
  return withDb(dbPath, (db) => db.prepare(sql).all(...params));
}

export function queryOne(dbPath, sql, ...params) {
  return withDb(dbPath, (db) => db.prepare(sql).get(...params));
}

export function runInTx(dbPath, fn) {
  return withDb(dbPath, (db) => tx(db, () => fn(db)));
}

/** Validate a SQLite file on disk: integrity, required tables, supported schema version. */
export function validateDatabaseFile(dbPath) {
  if (!pathExists(dbPath)) return { ok: false, error: '数据库文件不存在。' };
  let db;
  try {
    db = new DatabaseSync(dbPath);
    const integrity = db.prepare('PRAGMA integrity_check').all();
    const integrityOk = integrity.length === 1 && Object.values(integrity[0])[0] === 'ok';
    if (!integrityOk) return { ok: false, error: `数据库完整性检查未通过：${JSON.stringify(integrity).slice(0, 200)}` };
    const tables = new Set(listTables(db));
    const missing = REQUIRED_TABLES.filter((t) => !tables.has(t));
    if (missing.length) return { ok: false, error: `数据库缺少表：${missing.join('、')}` };
    const version = getSchemaVersion(db);
    if (version === null) return { ok: false, error: '数据库缺少版本信息。' };
    if (version > DB_SCHEMA_VERSION) return { ok: false, error: `数据库格式版本 ${version} 高于当前程序支持的 ${DB_SCHEMA_VERSION}，请使用更新的程序。` };
    const fk = db.prepare('PRAGMA foreign_key_check').all();
    if (fk.length) return { ok: false, error: `数据库外键检查发现 ${fk.length} 个问题。` };
    return { ok: true, schemaVersion: version };
  } catch (err) {
    return { ok: false, error: `数据库无法打开或损坏：${err.message}` };
  } finally {
    if (db) { try { db.close(); } catch { /* ignore */ } }
  }
}

export function reportExists(dbPath, month) {
  if (!pathExists(dbPath)) return false;
  return withDb(dbPath, (db) => Boolean(db.prepare('SELECT 1 AS ok FROM reports WHERE month = ?').get(month)));
}

export function metaValue(db, key) {
  try { return db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null; } catch { return null; }
}

export function readMetaJson(root, id) {
  const file = path.join(path.dirname(subjectMetaPath(root, id)), 'meta.json');
  return readJsonFile(file, null);
}

export function ensureSubjectImageDirs(root, id) {
  ensureDir(subjectImagesDir(root, id));
  ensureDir(subjectRecycleImagesDir(root, id));
}
