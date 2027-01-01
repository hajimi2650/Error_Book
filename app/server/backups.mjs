import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { BACKUP_KIND_LABELS } from './config.mjs';
import { AppError, ensureDir, localTimeKey, pathExists } from './util.mjs';
import { subjectDbPath, validateDatabaseFile } from './db.mjs';
import { loadSettings } from './settings.mjs';

export function backupDir(root, subjectId) {
  return path.join(root, 'backups', subjectId);
}

const BACKUP_RE = /^backup-(\d{8}-\d{6}-\d{3})-([a-z0-9_]+)-([a-f0-9]{4})\.db$/;

export function backupKindFromName(fileName) {
  const m = BACKUP_RE.exec(fileName);
  return m ? m[2] : 'unknown';
}

export function makeBackup(root, subjectId, kind = 'manual') {
  const src = subjectDbPath(root, subjectId);
  if (!pathExists(src)) return null;
  if (!/^[a-z0-9_]+$/.test(kind)) kind = 'manual';
  const dir = backupDir(root, subjectId);
  ensureDir(dir);
  let fileName = `backup-${localTimeKey()}-${kind}-${crypto.randomBytes(2).toString('hex')}.db`;
  while (pathExists(path.join(dir, fileName))) {
    fileName = `backup-${localTimeKey()}-${kind}-${crypto.randomBytes(2).toString('hex')}.db`;
  }
  const dest = path.join(dir, fileName);
  try {
    fs.copyFileSync(src, dest);
  } catch (err) {
    throw new AppError('BACKUP_FAILED', '自动备份失败，为避免数据损坏，本次操作没有执行。请检查磁盘空间和文件权限。', 500);
  }
  rotateBackups(root, subjectId);
  let size = 0;
  try { size = fs.statSync(dest).size; } catch { /* ignore */ }
  return { fileName, kind, kindLabel: BACKUP_KIND_LABELS[kind] || '自动备份', size, createdAt: new Date().toISOString() };
}

export function rotateBackups(root, subjectId) {
  try {
    const dir = backupDir(root, subjectId);
    if (!pathExists(dir)) return;
    const keep = loadSettings(root).backup_keep;
    const files = fs.readdirSync(dir).filter((n) => BACKUP_RE.test(n)).sort();
    while (files.length > keep) {
      const oldest = files.shift();
      try { fs.rmSync(path.join(dir, oldest), { force: true }); } catch { /* try next time */ }
    }
  } catch { /* retention is best-effort after a successful backup */ }
}

export function listBackups(root, subjectId) {
  const dir = backupDir(root, subjectId);
  if (!pathExists(dir)) return [];
  const out = [];
  for (const fileName of fs.readdirSync(dir)) {
    if (!BACKUP_RE.test(fileName)) continue;
    try {
      const stat = fs.statSync(path.join(dir, fileName));
      const kind = backupKindFromName(fileName);
      out.push({
        fileName,
        kind,
        kindLabel: BACKUP_KIND_LABELS[kind] || '自动备份',
        size: stat.size,
        createdAt: stat.mtime.toISOString(),
      });
    } catch { /* ignore file that disappeared */ }
  }
  out.sort((a, b) => b.fileName.localeCompare(a.fileName));
  return out;
}

export function restoreBackup(root, subjectId, fileName) {
  if (typeof fileName !== 'string' || !BACKUP_RE.test(fileName)) {
    throw new AppError('BACKUP_INVALID_NAME', '备份文件名不合法。');
  }
  const dir = backupDir(root, subjectId);
  const src = path.join(dir, fileName);
  if (!pathExists(src)) throw new AppError('BACKUP_NOT_FOUND', '找不到这份备份。', 404);
  const tmp = path.join(dir, `restore-${crypto.randomBytes(6).toString('hex')}.tmp`);
  fs.copyFileSync(src, tmp);
  const check = validateDatabaseFile(tmp);
  if (!check.ok) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw new AppError('BACKUP_CORRUPT', `这份备份不能用于恢复：${check.error}`);
  }
  const safety = makeBackup(root, subjectId, 'pre_restore');
  if (!safety) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw new AppError('BACKUP_FAILED', '恢复前无法备份当前数据库，本次恢复没有执行。', 500);
  }
  const dbPath = subjectDbPath(root, subjectId);
  try {
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      try { fs.rmSync(`${dbPath}${suffix}`, { force: true }); } catch { /* ignore */ }
    }
    fs.renameSync(tmp, dbPath);
  } catch (err) {
    try { fs.copyFileSync(path.join(dir, safety.fileName), dbPath); } catch { /* previous safety backup remains */ }
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw new AppError('BACKUP_RESTORE_FAILED', '恢复数据库时失败，已尝试用恢复前备份还原当前数据。请运行健康检查。', 500);
  }
  return { restored: fileName, safetyBackup: safety.fileName };
}
