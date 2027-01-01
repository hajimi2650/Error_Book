import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  resolvePaths, FORMAT_VERSION, APP_ID, APP_NAME, APP_VERSION, MAX_IMPORT_PACKAGE_BYTES, MAX_ISOLATION_DAYS,
} from './config.mjs';
import {
  AppError, ensureDir, nowIso, localTimeKey, removeDirSafe, pathExists, sha256Hex, newId, trimTo,
} from './util.mjs';
import { buildZip, readZip } from './archive.mjs';
import {
  listSubjects, normalizeMeta, getSubject,
} from './subjects.mjs';
import {
  readSubjectMeta, subjectDir, subjectDbPath, subjectImagesDir, subjectRecycleImagesDir,
  validateDatabaseFile, withDb, DB_SCHEMA_VERSION, ensureSubjectImageDirs,
} from './db.mjs';
import { ensureRootLayout, loadSettings, normalizeSettings } from './settings.mjs';
import { parseTree } from './tree.mjs';
import { runHealthCheck } from './health.mjs';

const SUBJECT_PATH_RE = /^data\/subjects\/(sub_[a-z0-9]{6,40})\/(meta\.json|knowledge-tree\.md|wrongbook\.db)$/i;
const SUBJECT_IMAGE_RE = /^data\/subjects\/(sub_[a-z0-9]{6,40})\/images\/([^/]+)$/i;
const SUBJECT_RECYCLE_RE = /^data\/subjects\/(sub_[a-z0-9]{6,40})\/images\/_recycled\/([^/]+)$/i;
const IMAGE_NAME_RE = /^[a-zA-Z0-9._-]+\.(jpg|png|webp)$/i;

function cleanSettingsForExport(settings) {
  return {
    theme: settings.theme,
    last_subject_id: settings.last_subject_id,
    backup_keep: settings.backup_keep,
    weight_hint_seen: settings.weight_hint_seen,
    countdown: settings.countdown ? structuredClone(settings.countdown) : null,
    question_sort: settings.question_sort,
    note_image_view: settings.note_image_view,
    ai: {
      base_url: settings.ai.base_url,
      model: settings.ai.model,
      monthly_limit_cny: settings.ai.monthly_limit_cny,
      prices: structuredClone(settings.ai.prices),
    },
  };
}

function classifyPackagePath(name) {
  if (typeof name !== 'string' || !name) throw new AppError('PACKAGE_INVALID', '数据包里有空的文件路径。');
  const lower = name.toLowerCase();
  if (lower.includes('secret') || lower.includes('api_key') || lower.includes('apikey')) {
    throw new AppError('PACKAGE_UNSAFE', '数据包里含有疑似密钥文件/字段，已拒绝导入。完整数据包不应包含 API 密钥。');
  }
  if (name === 'data/settings.json') return { type: 'settings' };
  if (name === 'data/usage.jsonl') return { type: 'usage' };
  if (name === 'manifest.json') return { type: 'manifest' };
  let m = SUBJECT_PATH_RE.exec(name);
  if (m) return { type: m[2] === 'meta.json' ? 'meta' : m[2] === 'knowledge-tree.md' ? 'tree' : 'db', subjectId: m[1] };
  m = SUBJECT_RECYCLE_RE.exec(name);
  if (m) {
    if (!IMAGE_NAME_RE.test(m[2])) throw new AppError('PACKAGE_UNSAFE', `图片文件名不合法：${m[2]}`);
    return { type: 'recycle_image', subjectId: m[1], fileName: m[2] };
  }
  m = SUBJECT_IMAGE_RE.exec(name);
  if (m) {
    if (m[2] === '_recycled' || !IMAGE_NAME_RE.test(m[2])) throw new AppError('PACKAGE_UNSAFE', `图片文件名不合法：${m[2]}`);
    return { type: 'image', subjectId: m[1], fileName: m[2] };
  }
  throw new AppError('PACKAGE_UNEXPECTED_FILE', `数据包里包含预期之外的文件：${name}`);
}

function listFilesRecursive(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) continue;
    if (ent.isFile()) out.push(full);
  }
  return out;
}

function collectExportData(root) {
  const paths = ensureRootLayout(root);
  const settings = loadSettings(root);
  const files = [];
  const add = (name, data) => {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    files.push({ name, data: buf });
  };
  add('data/settings.json', JSON.stringify(cleanSettingsForExport(settings), null, 2) + '\n');
  if (pathExists(paths.usageFile)) add('data/usage.jsonl', fs.readFileSync(paths.usageFile));

  const manifestSubjects = [];
  let totalQuestions = 0;
  let totalImages = 0;
  let totalCompletions = 0;
  for (const subject of listSubjects(root)) {
    const id = subject.id;
    const dir = subjectDir(root, id);
    const dbPath = subjectDbPath(root, id);
    const valid = validateDatabaseFile(dbPath);
    if (!valid.ok) throw new AppError('EXPORT_FAILED', `科目「${subject.name}」的数据无法导出：${valid.error}`, 500);
    if (valid.schemaVersion !== DB_SCHEMA_VERSION) throw new AppError('EXPORT_FAILED', `科目「${subject.name}」的数据库格式版本与当前程序不一致，请先升级程序。`, 500);
    const meta = normalizeMeta(readSubjectMeta(root, id));
    const rowCounts = withDb(dbPath, (db) => ({
      questions: db.prepare('SELECT COUNT(*) AS c FROM questions').get().c,
      images: db.prepare('SELECT COUNT(*) AS c FROM images').get().c,
      completions: db.prepare('SELECT COUNT(*) AS c FROM completions').get().c,
    }));
    const treeFile = path.join(dir, 'knowledge-tree.md');
    if (!pathExists(treeFile)) throw new AppError('EXPORT_FAILED', `科目「${subject.name}」缺少知识点树文件。`, 500);
    parseTree(fs.readFileSync(treeFile, 'utf8')); // refuse to export a corrupt tree as a "complete" package
    add(`data/subjects/${id}/meta.json`, JSON.stringify(meta, null, 2) + '\n');
    add(`data/subjects/${id}/knowledge-tree.md`, fs.readFileSync(treeFile));
    add(`data/subjects/${id}/wrongbook.db`, fs.readFileSync(dbPath));
    for (const full of listFilesRecursive(subjectImagesDir(root, id))) {
      const fileName = path.basename(full);
      if (!IMAGE_NAME_RE.test(fileName)) continue;
      add(`data/subjects/${id}/images/${fileName}`, fs.readFileSync(full));
    }
    for (const full of listFilesRecursive(subjectRecycleImagesDir(root, id))) {
      const fileName = path.basename(full);
      if (!IMAGE_NAME_RE.test(fileName)) continue;
      add(`data/subjects/${id}/images/_recycled/${fileName}`, fs.readFileSync(full));
    }
    manifestSubjects.push({
      id, name: subject.name,
      questions: rowCounts.questions,
      images: rowCounts.images,
      completions: rowCounts.completions,
    });
    totalQuestions += rowCounts.questions;
    totalImages += rowCounts.images;
    totalCompletions += rowCounts.completions;
  }
  files.sort((a, b) => a.name.localeCompare(b.name));
  const fileList = files.map((f) => ({ path: f.name, size: f.data.length, sha256: sha256Hex(f.data) }));
  const manifest = {
    app: APP_ID,
    app_version: APP_VERSION,
    format_version: FORMAT_VERSION,
    exported_at: nowIso(),
    subjects: manifestSubjects,
    counts: {
      subjects: manifestSubjects.length,
      questions: totalQuestions,
      images: totalImages,
      completions: totalCompletions,
    },
    files: fileList,
  };
  return { manifest, files };
}

export function exportCompletePackage(root, { targetPath = null, now = new Date() } = {}) {
  ensureRootLayout(root);
  const paths = resolvePaths(root);
  const { manifest, files } = collectExportData(root);
  manifest.exported_at = now.toISOString();
  const zipEntries = [
    { name: 'manifest.json', data: JSON.stringify(manifest, null, 2) + '\n', mtime: now },
    ...files.map((f) => ({ name: f.name, data: f.data, mtime: now })),
  ];
  const buffer = buildZip(zipEntries, { now });
  let finalPath;
  if (targetPath) {
    ensureDir(path.dirname(targetPath));
    fs.writeFileSync(targetPath, buffer);
    finalPath = targetPath;
  } else {
    ensureDir(paths.exportsDir);
    const base = `${APP_NAME}-完整数据包-${localTimeKey(now)}`;
    let fileName = `${base}.zip`;
    let n = 1;
    while (pathExists(path.join(paths.exportsDir, fileName))) { fileName = `${base}-${n}.zip`; n += 1; }
    finalPath = path.join(paths.exportsDir, fileName);
    fs.writeFileSync(finalPath, buffer, { flag: 'wx' });
  }
  return {
    fileName: path.basename(finalPath),
    relativePath: path.relative(root, finalPath).replace(/\\/g, '/'),
    size: buffer.length,
    exportedAt: manifest.exported_at,
    manifest,
  };
}

function parseManifestAndEntries(zipEntries) {
  const byName = new Map();
  for (const e of zipEntries) {
    if (byName.has(e.name)) throw new AppError('PACKAGE_INVALID', `压缩包里有重复文件：${e.name}`);
    byName.set(e.name, e.data);
  }
  const manifestBuf = byName.get('manifest.json');
  if (!manifestBuf) throw new AppError('PACKAGE_INVALID', '数据包里缺少 manifest.json，无法确认版本和完整性。');
  let manifest;
  try { manifest = JSON.parse(manifestBuf.toString('utf8')); } catch { throw new AppError('PACKAGE_INVALID', 'manifest.json 无法解析。'); }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new AppError('PACKAGE_INVALID', 'manifest.json 格式不对。');
  if (manifest.app !== APP_ID) throw new AppError('PACKAGE_INVALID', `这不是「${APP_NAME}」导出的完整数据包。`);
  if (!Number.isInteger(manifest.format_version) || manifest.format_version < 1) throw new AppError('PACKAGE_INVALID', '数据包缺少有效的格式版本号。');
  if (manifest.format_version > FORMAT_VERSION) {
    throw new AppError('PACKAGE_NEWER_VERSION', `这个数据包来自更新版本的程序（格式版本 ${manifest.format_version}），当前程序只支持到格式版本 ${FORMAT_VERSION}。请使用更新版本的程序导入，当前数据没有改动。`);
  }
  if (manifest.format_version !== FORMAT_VERSION) {
    throw new AppError('PACKAGE_VERSION_UNSUPPORTED', `这个数据包的格式版本是 ${manifest.format_version}，当前程序只能读取格式版本 ${FORMAT_VERSION}。`);
  }
  if (!Array.isArray(manifest.files)) throw new AppError('PACKAGE_INVALID', '数据包清单缺失。');
  const listed = new Map();
  for (const f of manifest.files) {
    if (!f || typeof f.path !== 'string') throw new AppError('PACKAGE_INVALID', '数据包清单里的文件路径无效。');
    classifyPackagePath(f.path); // rejects unexpected/secret/unsafe paths
    if (listed.has(f.path)) throw new AppError('PACKAGE_INVALID', `数据包清单中有重复文件：${f.path}`);
    if (!Number.isInteger(f.size) || f.size < 0 || typeof f.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(f.sha256)) throw new AppError('PACKAGE_INVALID', '数据包清单里的文件校验信息无效。');
    listed.set(f.path, f);
  }
  // The set of non-manifest entries must equal the manifest's file list exactly.
  const entryNames = new Set([...byName.keys()].filter((n) => n !== 'manifest.json'));
  for (const name of entryNames) if (!listed.has(name)) throw new AppError('PACKAGE_UNEXPECTED_FILE', `数据包里有清单之外的文件：${name}`);
  for (const name of listed.keys()) if (!entryNames.has(name)) throw new AppError('PACKAGE_INVALID', `数据包缺少清单里列出的文件：${name}`);
  for (const [name, f] of listed) {
    const data = byName.get(name);
    if (data.length !== f.size) throw new AppError('PACKAGE_CORRUPT', `数据包里的文件大小不一致：${name}`);
    if (sha256Hex(data) !== f.sha256) throw new AppError('PACKAGE_CORRUPT', `数据包里的文件校验失败（可能损坏或被改动）：${name}`);
  }
  return { manifest, byName, listed };
}

function validateManifestMeta(meta, subjectId) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new AppError('PACKAGE_INVALID', '数据包中的科目信息损坏。');
  if (meta.id !== subjectId) throw new AppError('PACKAGE_INVALID', '数据包中的科目 id 与文件夹不一致。');
  if (typeof meta.name !== 'string' || !meta.name.trim() || meta.name.trim().length > 60) throw new AppError('PACKAGE_INVALID', '数据包中的科目名称不合法。');
  if (typeof meta.created_at !== 'string' || Number.isNaN(new Date(meta.created_at).getTime())) throw new AppError('PACKAGE_INVALID', '数据包中的科目创建时间不合法。');
  if (!Number.isInteger(meta.daily_target) || meta.daily_target < 1 || meta.daily_target > 20) throw new AppError('PACKAGE_INVALID', '数据包中的每日题量不合法。');
  if (meta.isolation_days !== undefined && (!Number.isInteger(meta.isolation_days) || meta.isolation_days < 0 || meta.isolation_days > MAX_ISOLATION_DAYS)) {
    throw new AppError('PACKAGE_INVALID', `数据包中的隔离期不合法（必须是 0～${MAX_ISOLATION_DAYS} 的整数）。`);
  }
  return normalizeMeta(meta);
}

export function analyzeImportPackage(root, zipBuffer, token, { now = new Date() } = {}) {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length > MAX_IMPORT_PACKAGE_BYTES) {
    throw new AppError('PACKAGE_TOO_LARGE', '数据包超过大小上限。', 413);
  }
  if (!/^[a-z0-9_]{8,80}$/i.test(token)) throw new AppError('IMPORT_TOKEN_INVALID', '导入令牌无效。');
  const paths = ensureRootLayout(root);
  ensureDir(paths.importTempDir);
  const workDir = path.join(paths.importTempDir, token);
  const stagingRoot = path.join(workDir, 'root');
  removeDirSafe(workDir);
  ensureDir(stagingRoot);
  try {
    const zipEntries = readZip(zipBuffer, { maxEntries: 60000, maxTotalBytes: 2 * 1024 * 1024 * 1024, maxEntryBytes: 1024 * 1024 * 1024 });
    const { manifest, byName, listed } = parseManifestAndEntries(zipEntries);
    const subjectGroups = new Map();
    for (const [name, f] of listed) {
      const cls = classifyPackagePath(name);
      if (cls.type === 'settings' || cls.type === 'usage') continue;
      if (!cls.subjectId) continue;
      const g = subjectGroups.get(cls.subjectId) || { id: cls.subjectId, meta: null, tree: null, db: null, images: [], recycle: [] };
      if (cls.type === 'meta') g.meta = name;
      else if (cls.type === 'tree') g.tree = name;
      else if (cls.type === 'db') g.db = name;
      else if (cls.type === 'image') g.images.push({ zipName: name, fileName: cls.fileName });
      else if (cls.type === 'recycle_image') g.recycle.push({ zipName: name, fileName: cls.fileName });
      subjectGroups.set(cls.subjectId, g);
    }
    if (!byName.has('data/settings.json')) throw new AppError('PACKAGE_INVALID', '数据包里缺少全局设置。');
    const rawSettings = (() => { try { return JSON.parse(byName.get('data/settings.json').toString('utf8')); } catch { throw new AppError('PACKAGE_INVALID', '数据包里的全局设置无法解析。'); } })();
    if (!rawSettings || typeof rawSettings !== 'object' || Array.isArray(rawSettings)) throw new AppError('PACKAGE_INVALID', '数据包里的全局设置格式不对。');
    const cleanedSettings = normalizeSettings(rawSettings);
    // The API key is never part of a package; force no accidental key-like field survives normalization.
    ensureDir(path.join(stagingRoot, 'data'));
    fs.writeFileSync(path.join(stagingRoot, 'data', 'settings.json'), JSON.stringify(cleanedSettings, null, 2) + '\n', 'utf8');
    if (byName.has('data/usage.jsonl')) fs.writeFileSync(path.join(stagingRoot, 'data', 'usage.jsonl'), byName.get('data/usage.jsonl'));

    const previewSubjects = [];
    let totalQuestions = 0;
    let totalImages = 0;
    let totalCompletions = 0;
    let totalNotes = 0;
    let totalNoteImages = 0;
    for (const g of subjectGroups.values()) {
      if (!g.meta || !g.tree || !g.db) throw new AppError('PACKAGE_INVALID', `科目 ${g.id} 的 meta.json、knowledge-tree.md、wrongbook.db 不完整。`);
      const metaRaw = (() => { try { return JSON.parse(byName.get(g.meta).toString('utf8')); } catch { throw new AppError('PACKAGE_INVALID', `科目 ${g.id} 的 meta.json 无法解析。`); } })();
      const meta = validateManifestMeta(metaRaw, g.id);
      parseTree(byName.get(g.tree).toString('utf8')); // validate tree now
      const outDir = path.join(stagingRoot, 'data', 'subjects', g.id);
      ensureDir(outDir);
      ensureSubjectImageDirs(stagingRoot, g.id);
      fs.writeFileSync(path.join(outDir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8');
      fs.writeFileSync(path.join(outDir, 'knowledge-tree.md'), byName.get(g.tree));
      fs.writeFileSync(path.join(outDir, 'wrongbook.db'), byName.get(g.db));
      for (const im of g.images) fs.writeFileSync(path.join(outDir, 'images', im.fileName), byName.get(im.zipName));
      for (const im of g.recycle) fs.writeFileSync(path.join(outDir, 'images', '_recycled', im.fileName), byName.get(im.zipName));
      const dbValid = validateDatabaseFile(path.join(outDir, 'wrongbook.db'));
      if (!dbValid.ok) throw new AppError('PACKAGE_INVALID', `科目「${meta.name}」的数据库损坏：${dbValid.error}`);
      if (dbValid.schemaVersion !== DB_SCHEMA_VERSION) throw new AppError('PACKAGE_VERSION_UNSUPPORTED', `科目「${meta.name}」的数据库格式版本是 ${dbValid.schemaVersion}，当前程序需要 ${DB_SCHEMA_VERSION}。`);
      const counts = withDb(path.join(outDir, 'wrongbook.db'), (db) => {
        const tableExists = (name) => Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
        return {
          questions: db.prepare('SELECT COUNT(*) AS c FROM questions').get().c,
          images: db.prepare('SELECT COUNT(*) AS c FROM images').get().c,
          completions: db.prepare('SELECT COUNT(*) AS c FROM completions').get().c,
          notes: tableExists('notes') ? db.prepare('SELECT COUNT(*) AS c FROM notes').get().c : 0,
          noteImages: tableExists('note_images') ? db.prepare('SELECT COUNT(*) AS c FROM note_images').get().c : 0,
        };
      });
      previewSubjects.push({ id: g.id, name: meta.name, ...counts });
      totalQuestions += counts.questions;
      totalImages += counts.images;
      totalCompletions += counts.completions;
      totalNotes += counts.notes;
      totalNoteImages += counts.noteImages;
    }
    // The manifest counts/subject list must agree with the actual data; this catches tampering or a truncated package.
    if (!manifest.counts || manifest.counts.subjects !== previewSubjects.length || manifest.counts.questions !== totalQuestions || manifest.counts.images !== totalImages || manifest.counts.completions !== totalCompletions) {
      throw new AppError('PACKAGE_INVALID', '数据包的清单统计与实际内容不一致，已拒绝导入。');
    }
    if (!Array.isArray(manifest.subjects) || manifest.subjects.length !== previewSubjects.length) throw new AppError('PACKAGE_INVALID', '数据包的科目清单不完整。');
    const byId = new Map(previewSubjects.map((s) => [s.id, s]));
    for (const m of manifest.subjects) {
      const s = m && byId.get(m.id);
      if (!s || m.name !== s.name || m.questions !== s.questions || m.images !== s.images || m.completions !== s.completions) {
        throw new AppError('PACKAGE_INVALID', '数据包的科目清单与实际内容不一致。');
      }
    }
    // A package-level health check on the staging data (never touches current data).
    const health = runHealthCheck(stagingRoot, { now });
    if (!health.ok) {
      const first = [...health.global, ...health.subjects.flatMap((s) => s.findings)].find((f) => f.level === 'error');
      throw new AppError('PACKAGE_INVALID', `数据包没有通过健康检查：${first?.message || '存在错误'}`, 400);
    }
    const preview = {
      appVersion: manifest.app_version || '未知',
      formatVersion: manifest.format_version,
      exportedAt: manifest.exported_at,
      counts: {
        subjects: previewSubjects.length, questions: totalQuestions, images: totalImages, completions: totalCompletions,
        notes: totalNotes, noteImages: totalNoteImages,
      },
      subjects: previewSubjects,
    };
    return { token, stagingDir: stagingRoot, preview, manifest };
  } catch (err) {
    removeDirSafe(workDir);
    throw err;
  }
}

export function cleanupImportWorkDir(root, token) {
  if (!/^[a-z0-9_]{8,80}$/i.test(token || '')) return;
  const paths = resolvePaths(root);
  removeDirSafe(path.join(paths.importTempDir, token));
}

function safeUniqueDir(base, stamp) {
  let dir = path.join(base, stamp);
  let n = 1;
  while (pathExists(dir)) { dir = path.join(base, `${stamp}-${n}`); n += 1; }
  return dir;
}

function moveTracked(from, to, ops) {
  ensureDir(path.dirname(to));
  fs.renameSync(from, to);
  ops.push({ from, to });
}

/**
 * Replace all live data with the validated staging data.
 * Safety snapshot is placed in backups/import_before/<timestamp>/ and kept on success.
 * On any failure, reverse all moves and remove the safety folder.
 */
export function commitImportPackage(root, { stagingDir, token, now = new Date() } = {}) {
  const paths = ensureRootLayout(root);
  const tempRoot = path.resolve(paths.importTempDir);
  const sd = path.resolve(stagingDir || '');
  if (!sd.startsWith(tempRoot + path.sep)) throw new AppError('IMPORT_TOKEN_INVALID', '导入暂存目录无效。');
  const stagingData = path.join(sd, 'data');
  if (!pathExists(stagingData)) throw new AppError('IMPORT_TOKEN_INVALID', '导入暂存数据不存在或已过期，请重新选择数据包。');
  ensureDir(paths.importBeforeDir);
  const safetyDir = safeUniqueDir(paths.importBeforeDir, localTimeKey(now));
  ensureDir(safetyDir);
  const ops = [];
  let committed = false;
  try {
    // 1. Complete snapshot of current data (no API key) as a re-importable package.
    const snapshotPath = path.join(safetyDir, 'data-before.zip');
    exportCompletePackage(root, { targetPath: snapshotPath, now });
    // 2. Move active auto-backups and deleted-subject recycle out of the active list.
    ensureDir(path.join(safetyDir, 'old-backups'));
    for (const name of fs.readdirSync(paths.backupsRoot)) {
      if (name === 'import_before') continue;
      moveTracked(path.join(paths.backupsRoot, name), path.join(safetyDir, 'old-backups', name), ops);
    }
    // 3. Keep secrets.json in place; move every other current data entry aside.
    ensureDir(path.join(safetyDir, 'old-data'));
    for (const name of fs.readdirSync(paths.dataDir)) {
      if (name === 'secrets.json') continue;
      moveTracked(path.join(paths.dataDir, name), path.join(safetyDir, 'old-data', name), ops);
    }
    // 4. Move validated package data into place. It can never contain secrets.json (analyzer rejects it).
    for (const name of fs.readdirSync(stagingData)) {
      if (name === 'secrets.json') throw new AppError('PACKAGE_UNSAFE', '数据包中不应包含 API 密钥。', 400);
      moveTracked(path.join(stagingData, name), path.join(paths.dataDir, name), ops);
    }
    // 5. Verify the resulting live data. Any error rolls everything back.
    const health = runHealthCheck(root, { now });
    if (!health.ok) {
      const first = [...health.global, ...health.subjects.flatMap((s) => s.findings)].find((f) => f.level === 'error');
      throw new AppError('IMPORT_HEALTH_FAILED', `导入后的数据没有通过健康检查${first ? `（${first.message}）` : ''}，已回滚到导入前状态。`, 422);
    }
    committed = true;
    return {
      ok: true,
      importedAt: now.toISOString(),
      safetySnapshot: path.relative(root, safetyDir).replace(/\\/g, '/'),
      health,
      message: '导入完成：当前数据已被数据包替换，导入前的数据已保存在安全快照里。',
    };
  } catch (err) {
    let rollbackError = null;
    for (const op of [...ops].reverse()) {
      try {
        if (pathExists(op.to)) {
          ensureDir(path.dirname(op.from));
          fs.renameSync(op.to, op.from);
        }
      } catch (e) {
        rollbackError = rollbackError || e;
      }
    }
    if (rollbackError) {
      throw new AppError('IMPORT_ROLLBACK_FAILED', '导入失败，并且自动回滚过程中出现问题。请先关闭程序并保留整个文件夹，尤其不要删除 backups/import_before 下的安全快照；然后运行健康检查或手动恢复。', 500, {
        safetyDir: path.relative(root, safetyDir).replace(/\\/g, '/'),
        rollbackError: rollbackError.message,
      });
    }
    // Only remove the working safety folder after all moves were reversed cleanly.
    try { fs.rmSync(safetyDir, { recursive: true, force: true }); } catch { /* leave it if in use */ }
    if (err instanceof AppError) throw err;
    throw new AppError('IMPORT_FAILED', `导入失败并已回滚：${err.message}`, 500);
  }
}

export function importPreviewFromManifest(manifest) {
  return {
    appVersion: manifest.app_version,
    formatVersion: manifest.format_version,
    exportedAt: manifest.exported_at,
    counts: manifest.counts,
    subjects: manifest.subjects,
  };
}

export function readExportFile(root, fileName) {
  if (typeof fileName !== 'string' || !/^[^\\/:*?"<>|]+\.zip$/i.test(fileName) || fileName.includes('..')) {
    throw new AppError('EXPORT_INVALID_NAME', '导出文件名不合法。');
  }
  const file = path.join(resolvePaths(root).exportsDir, fileName);
  if (!pathExists(file)) throw new AppError('EXPORT_NOT_FOUND', '找不到这个导出文件。', 404);
  return file;
}

export function newImportToken() { return newId('imp'); }
