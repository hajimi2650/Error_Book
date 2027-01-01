import fs from 'node:fs';
import path from 'node:path';
import {
  resolvePaths, DEFAULT_ISOLATION_DAYS, MAX_ISOLATION_DAYS, normalizeIsolationDays,
} from './config.mjs';
import {
  AppError, atomicWriteFileSync, ensureDir, newId, pathExists, readJsonFile, localTimeKey,
} from './util.mjs';
import {
  subjectDir, subjectMetaPath, subjectTreePath, subjectDbPath, readSubjectMeta, writeSubjectMeta,
  initSubjectDb, ensureSubjectImageDirs, withDb, queryOne,
} from './db.mjs';
import { parseTree, publicTreeNodes, assertAppendOnly, serializeTree } from './tree.mjs';
import { ensureRootLayout } from './settings.mjs';

function normalizeName(name, { max = 60 } = {}) {
  if (typeof name !== 'string') throw new AppError('SUBJECT_NAME_INVALID', '科目名称必须是文字。');
  const n = name.trim();
  if (!n) throw new AppError('SUBJECT_NAME_INVALID', '科目名称不能为空。');
  if (n.length > max) throw new AppError('SUBJECT_NAME_INVALID', `科目名称最多 ${max} 个字符。`);
  if (/[\r\n\t]/.test(n)) throw new AppError('SUBJECT_NAME_INVALID', '科目名称不能包含换行或制表符。');
  return n;
}

export function listSubjects(root) {
  ensureRootLayout(root);
  const paths = resolvePaths(root);
  if (!pathExists(paths.subjectsDir)) return [];
  const out = [];
  for (const ent of fs.readdirSync(paths.subjectsDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    if (!/^sub_[a-z0-9]+$/i.test(ent.name)) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(paths.subjectsDir, ent.name, 'meta.json'), 'utf8'));
      if (meta && typeof meta.id === 'string' && meta.id === ent.name) out.push(normalizeMeta(meta));
    } catch { /* skip unreadable; health check reports separately */ }
  }
  out.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || a.name.localeCompare(b.name, 'zh'));
  return out;
}

export function normalizeMeta(meta) {
  return {
    id: meta.id,
    name: String(meta.name || '未命名科目'),
    created_at: meta.created_at || new Date().toISOString(),
    daily_target: Number.isInteger(meta.daily_target) && meta.daily_target >= 1 && meta.daily_target <= 20 ? meta.daily_target : 5,
    isolation_days: normalizeIsolationDays(meta.isolation_days),
    report_prompts: meta.report_prompts && typeof meta.report_prompts === 'object' ? meta.report_prompts : {},
  };
}

export function getSubject(root, id) {
  return normalizeMeta(readSubjectMeta(root, id));
}

function assertUniqueName(root, name, exceptId = null) {
  const lower = name.toLocaleLowerCase();
  const dup = listSubjects(root).find((s) => s.id !== exceptId && s.name.toLocaleLowerCase() === lower);
  if (dup) throw new AppError('SUBJECT_NAME_DUPLICATE', `已经有一个叫「${dup.name}」的科目了，请换一个名称。`);
}

export function createSubject(root, { name: rawName, treeText }) {
  ensureRootLayout(root);
  const name = normalizeName(rawName);
  assertUniqueName(root, name);
  const parsed = parseTree(treeText);
  let id;
  do { id = newId('sub'); } while (pathExists(subjectDir(root, id)));
  const dir = subjectDir(root, id);
  ensureRootLayout(root);
  const meta = {
    id, name,
    created_at: new Date().toISOString(),
    daily_target: 5,
    isolation_days: DEFAULT_ISOLATION_DAYS,
    report_prompts: {},
  };
  try {
    ensureDir(dir);
    ensureSubjectImageDirs(root, id);
    writeSubjectMeta(root, id, meta);
    atomicWriteFileSync(subjectTreePath(root, id), parsed.markdown, 'utf8');
    initSubjectDb(subjectDbPath(root, id));
  } catch (err) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    throw err;
  }
  return meta;
}

export function updateSubject(root, id, patch = {}) {
  const meta = getSubject(root, id);
  if (Object.prototype.hasOwnProperty.call(patch, 'name')) {
    const name = normalizeName(patch.name);
    assertUniqueName(root, name, id);
    meta.name = name;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'daily_target')) {
    const n = Number(patch.daily_target);
    if (!Number.isInteger(n) || n < 1 || n > 20) throw new AppError('DAILY_TARGET_INVALID', '每日题量必须是 1～20 的整数。');
    meta.daily_target = n;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'isolation_days')) {
    const raw = patch.isolation_days;
    const n = typeof raw === 'number' ? raw
      : (typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN);
    if (!Number.isInteger(n) || n < 0 || n > MAX_ISOLATION_DAYS) {
      throw new AppError('ISOLATION_DAYS_INVALID', `隔离期必须是 0～${MAX_ISOLATION_DAYS} 的整数。`);
    }
    meta.isolation_days = n;
  }
  writeSubjectMeta(root, id, meta);
  return meta;
}

export function deleteSubject(root, id, confirmName) {
  const meta = getSubject(root, id);
  if (typeof confirmName !== 'string' || confirmName.trim() !== meta.name) {
    throw new AppError('SUBJECT_CONFIRM_MISMATCH', '输入的科目名不匹配，没有删除。');
  }
  const paths = resolvePaths(root);
  ensureDir(paths.deletedSubjectsDir);
  let dest = path.join(paths.deletedSubjectsDir, id);
  if (pathExists(dest)) dest = path.join(paths.deletedSubjectsDir, `${id}-${localTimeKey()}`);
  fs.renameSync(subjectDir(root, id), dest);
  return { id, name: meta.name, movedTo: path.relative(root, dest).replace(/\\/g, '/') };
}

export function questionCount(root, id) {
  const dbPath = subjectDbPath(root, id);
  if (!pathExists(dbPath)) return 0;
  return withDb(dbPath, (db) => db.prepare('SELECT COUNT(*) AS c FROM questions').get().c);
}

export function previewTreeText(text) {
  const parsed = parseTree(text);
  return { nodes: publicTreeNodes(parsed), markdown: parsed.markdown };
}

export function getTree(root, id) {
  const meta = getSubject(root, id);
  const file = subjectTreePath(root, id);
  if (!pathExists(file)) throw new AppError('TREE_MISSING', '当前科目的知识点树文件不存在，请重新导入。', 500);
  const text = fs.readFileSync(file, 'utf8');
  const parsed = parseTree(text);
  return { meta, parsed, markdown: parsed.markdown, nodes: publicTreeNodes(parsed), questionCount: questionCount(root, id) };
}

export function importTree(root, id, text) {
  const current = getTree(root, id);
  const nextParsed = parseTree(text);
  if (current.questionCount > 0) {
    assertAppendOnly(current.parsed, nextParsed);
  }
  atomicWriteFileSync(subjectTreePath(root, id), serializeTree(nextParsed.roots), 'utf8');
  return { nodes: publicTreeNodes(nextParsed), markdown: nextParsed.markdown, questionCount: current.questionCount };
}

export function setReportPromptState(root, id, month, patch) {
  const meta = getSubject(root, id);
  const state = { ...(meta.report_prompts?.[month] || {}), ...patch };
  meta.report_prompts = { ...(meta.report_prompts || {}), [month]: state };
  writeSubjectMeta(root, id, meta);
  return state;
}

export function subjectCreatedMonth(meta) {
  const d = new Date(meta.created_at);
  if (Number.isNaN(d.getTime())) return '0000-00';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
