import fs from 'node:fs';
import path from 'node:path';
import { resolvePaths, BACKUP_KIND_LABELS } from './config.mjs';
import { AppError, ensureDir, pathExists, localTimeKey } from './util.mjs';
import {
  subjectDir, subjectMetaPath, subjectTreePath, subjectDbPath, subjectImagesDir, subjectRecycleImagesDir,
  readSubjectMeta, validateDatabaseFile, withDb, DB_SCHEMA_VERSION, getSchemaVersion,
} from './db.mjs';
import { listSubjects, getSubject } from './subjects.mjs';
import { loadSettings, ensureRootLayout } from './settings.mjs';
import { listBackups, backupDir } from './backups.mjs';
import { parseTree } from './tree.mjs';

function issue(level, code, message) { return { level, code, message }; }

function accessDir(dir) {
  try { fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK); return true; } catch { return false; }
}

function walkFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isFile()) out.push(ent.name);
  }
  return out;
}

function checkSubject(root, meta, paths) {
  const findings = [];
  const add = (level, code, message) => findings.push(issue(level, code, message));
  const id = meta.id;
  const dir = subjectDir(root, id);
  const dbPath = subjectDbPath(root, id);
  const treeFile = subjectTreePath(root, id);
  const imagesDir = subjectImagesDir(root, id);
  const recycleDir = subjectRecycleImagesDir(root, id);
  let parsedTree = null;
  let qCount = 0;
  let dbOk = false;

  if (!pathExists(dir)) { add('error', 'subject_dir_missing', '科目文件夹不存在。'); return findings; }
  if (!pathExists(treeFile)) add('error', 'tree_missing', '知识点树文件 knowledge-tree.md 不存在。');
  else {
    try { parsedTree = parseTree(fs.readFileSync(treeFile, 'utf8')); } catch (err) { add('error', 'tree_invalid', `知识点树无法解析：${err.message}`); }
  }
  if (!pathExists(imagesDir)) {
    add('warn', 'images_dir_missing', 'images 文件夹不存在；下次上传时会自动创建。');
  }

  if (!pathExists(dbPath)) {
    add('error', 'db_missing', '错题数据库 wrongbook.db 不存在。');
  } else {
    const valid = validateDatabaseFile(dbPath);
    if (!valid.ok) add('error', 'db_invalid', valid.error);
    else {
      dbOk = true;
      if (valid.schemaVersion < DB_SCHEMA_VERSION) add('warn', 'db_old_schema', `数据库格式版本为 ${valid.schemaVersion}，当前程序为 ${DB_SCHEMA_VERSION}，升级时会先备份再迁移。`);
      try {
        withDb(dbPath, (db) => {
          const counts = db.prepare('SELECT (SELECT COUNT(*) FROM questions) AS q, (SELECT COUNT(*) FROM images) AS i').get();
          qCount = counts.q;
          const maxWeights = db.prepare(`SELECT id, weight_tenths FROM questions
            WHERE typeof(weight_tenths) <> 'integer' OR weight_tenths < 5 OR weight_tenths > 100`).all();
          for (const r of maxWeights.slice(0, 30)) add('error', 'weight_range', `题目 ${r.id} 的权重 ${r.weight_tenths} 不在 5～100（即 0.5～10.0）范围内。`);
          if (maxWeights.length > 30) add('error', 'weight_range_more', `另有 ${maxWeights.length - 30} 道题的权重不合法。`);
          const badEvents = db.prepare(`SELECT COUNT(*) AS c FROM weight_events
            WHERE new_tenths < 5 OR new_tenths > 100 OR (old_tenths IS NOT NULL AND (old_tenths < 5 OR old_tenths > 100))`).get().c;
          if (badEvents) add('error', 'weight_history_range', `权重历史中有 ${badEvents} 条记录的权重不合法。`);
          const badFeedback = db.prepare(`SELECT COUNT(*) AS c FROM feedbacks
            WHERE old_weight_tenths < 5 OR old_weight_tenths > 100 OR new_weight_tenths < 5 OR new_weight_tenths > 100`).get().c;
          if (badFeedback) add('error', 'feedback_weight_range', `反馈记录中有 ${badFeedback} 条权重不合法。`);

          const imageRows = db.prepare('SELECT i.file_name, i.question_id, q.source FROM images i LEFT JOIN questions q ON q.id = i.question_id').all();
          for (const img of imageRows) {
            const live = path.join(imagesDir, img.file_name);
            const rec = path.join(recycleDir, img.file_name);
            if (!fs.existsSync(live) && !fs.existsSync(rec)) {
              add('error', 'image_missing', `题目「${(img.source || img.question_id).slice(0, 40)}」缺少图片文件 ${img.file_name}（回收站里也没有）。`);
            }
          }
          const hasNoteImages = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'note_images'").get());
          if (hasNoteImages) {
            const noteImageRows = db.prepare('SELECT ni.file_name, ni.question_id, q.source FROM note_images ni LEFT JOIN questions q ON q.id = ni.question_id').all();
            for (const img of noteImageRows) {
              const live = path.join(imagesDir, img.file_name);
              const rec = path.join(recycleDir, img.file_name);
              if (!fs.existsSync(live) && !fs.existsSync(rec)) {
                add('error', 'note_image_missing', `题目「${(img.source || img.question_id).slice(0, 40)}」的笔记缺少图片文件 ${img.file_name}（回收站里也没有）。`);
              }
            }
          }
          if (parsedTree) {
            const nodeKeys = new Set(parsedTree.nodes.map((n) => JSON.stringify(n.path)));
            const qCats = db.prepare('SELECT main_category, COUNT(*) AS c FROM questions GROUP BY main_category').all();
            for (const row of qCats) {
              let p;
              try { p = JSON.parse(row.main_category); } catch { p = null; }
              if (!Array.isArray(p) || !nodeKeys.has(JSON.stringify(p))) {
                add('error', 'question_category_missing', `有 ${row.c} 道题的主分类「${Array.isArray(p) ? p.join(' / ') : row.main_category}」不在当前知识点树中。`);
              }
            }
            const auxRows = db.prepare('SELECT id, aux_tags FROM questions').all();
            for (const row of auxRows) {
              let tags = [];
              try { tags = JSON.parse(row.aux_tags); } catch { tags = null; }
              if (!Array.isArray(tags)) { add('error', 'question_tags_invalid', `题目 ${row.id} 的辅助标签格式损坏。`); continue; }
              for (const t of tags) {
                if (!Array.isArray(t) || !nodeKeys.has(JSON.stringify(t))) {
                  add('warn', 'question_tag_missing', `题目 ${row.id} 的辅助标签「${Array.isArray(t) ? t.join(' / ') : String(t)}」不在当前知识点树中。`);
                }
              }
            }
          }
          const reports = db.prepare('SELECT month, snapshot_json FROM reports').all();
          for (const r of reports) {
            try { JSON.parse(r.snapshot_json); } catch { add('error', 'report_snapshot_invalid', `月报 ${r.month} 的统计快照损坏。`); }
          }
          if (valid.schemaVersion > DB_SCHEMA_VERSION) add('error', 'db_future_schema', `数据库格式版本 ${valid.schemaVersion} 高于当前程序支持的 ${DB_SCHEMA_VERSION}。`);
        });
      } catch (err) {
        add('error', 'db_query_failed', `读取数据库时出错：${err.message}`);
      }
    }
  }

  // Image directory audit: files not referenced by the live images table are orphans.
  if (dbOk && fs.existsSync(imagesDir)) {
    try {
      const referenced = new Set(withDb(dbPath, (db) => {
        const names = db.prepare('SELECT file_name FROM images').all().map((r) => r.file_name);
        const hasNoteImages = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'note_images'").get();
        if (hasNoteImages) names.push(...db.prepare('SELECT file_name FROM note_images').all().map((r) => r.file_name));
        return names;
      }));
      const liveFiles = walkFiles(imagesDir).filter((n) => n !== '_recycled' && n !== '.gitkeep');
      for (const name of liveFiles) {
        if (!referenced.has(name)) add('warn', 'orphan_image', `图片目录里有未被任何题目引用的文件：${name}`);
      }
      const recRows = withDb(dbPath, (db) => db.prepare('SELECT file_name FROM recycle_images').all().map((r) => r.file_name));
      const recFiles = fs.existsSync(recycleDir) ? walkFiles(recycleDir) : [];
      const recSet = new Set(recRows);
      for (const name of recRows) {
        if (!fs.existsSync(path.join(recycleDir, name))) add('warn', 'recycle_index_missing_file', `回收站索引里的图片文件不存在：${name}`);
      }
      for (const name of recFiles) {
        // Restoring an older database can make a file in _recycled active again
        // through the images table without creating a recycle_images index row.
        // It is referenced, so it is not an orphan.
        if (!recSet.has(name) && !referenced.has(name)) add('warn', 'recycle_file_unindexed', `回收站里有一张没有索引的图片：${name}`);
      }
    } catch (err) {
      add('warn', 'image_audit_failed', `检查图片目录时出错：${err.message}`);
    }
  }

  // Automatic backups: validate every available backup and check retention.
  try {
    const backups = listBackups(root, id);
    if (!backups.length && qCount > 0) add('warn', 'no_backup', '这个科目还没有自动备份；下一次改动前会自动生成。');
    for (const b of backups) {
      const v = validateDatabaseFile(path.join(backupDir(root, id), b.fileName));
      if (!v.ok) add('error', 'backup_invalid', `备份 ${b.fileName} 不能用于恢复：${v.error}`);
    }
    const keep = loadSettings(root).backup_keep;
    if (backups.length > keep) add('warn', 'backup_exceeds_keep', `备份数量 ${backups.length} 超过保留设置 ${keep}，下次改动会自动清理旧的。`);
  } catch (err) {
    add('warn', 'backup_check_failed', `检查备份时出错：${err.message}`);
  }
  return findings;
}

export function runHealthCheck(root, { now = new Date() } = {}) {
  const paths = ensureRootLayout(root);
  const globalFindings = [];
  const subjects = [];
  const knownDirs = new Set();
  try {
    for (const name of fs.readdirSync(paths.subjectsDir, { withFileTypes: true })) {
      if (!entOk(name)) continue;
      knownDirs.add(name.name);
    }
  } catch { /* handled by listSubjects */ }
  function entOk(ent) { return ent.isDirectory() && /^sub_[a-z0-9]+$/i.test(ent.name); }

  for (const dir of [paths.dataDir, paths.subjectsDir, paths.backupsRoot, paths.exportsDir, paths.logsDir]) {
    if (!pathExists(dir)) globalFindings.push(issue('error', 'dir_missing', `目录不存在：${path.relative(root, dir)}`));
    else if (!accessDir(dir)) globalFindings.push(issue('error', 'dir_not_writable', `目录无法读写：${path.relative(root, dir)}`));
  }
  try { loadSettings(root); } catch { globalFindings.push(issue('error', 'settings_unreadable', '全局设置文件无法读取。')); }

  const metas = listSubjects(root);
  const metaIds = new Set(metas.map((m) => m.id));
  for (const dirName of knownDirs) {
    if (!metaIds.has(dirName)) globalFindings.push(issue('error', 'subject_meta_missing', `科目文件夹 ${dirName} 缺少可读的 meta.json 或科目 id 不匹配。`));
  }
  const nameCount = new Map();
  for (const m of metas) nameCount.set(m.name, (nameCount.get(m.name) || 0) + 1);
  for (const [name, c] of nameCount) if (c > 1) globalFindings.push(issue('warn', 'duplicate_subject_name', `有 ${c} 个科目都叫「${name}」，建议改名区分。`));

  for (const meta of metas) {
    let findings;
    try { findings = checkSubject(root, meta, paths); }
    catch (err) { findings = [issue('error', 'subject_check_failed', `检查科目时出错：${err.message}`)]; }
    const errors = findings.filter((f) => f.level === 'error').length;
    const warnings = findings.filter((f) => f.level === 'warn').length;
    subjects.push({ id: meta.id, name: meta.name, ok: errors === 0, errorCount: errors, warningCount: warnings, findings });
  }
  if (!metas.length) globalFindings.push(issue('info', 'no_subjects', '还没有科目；新建科目并导入知识点树后，这里会开始检查数据。'));

  const all = [...globalFindings, ...subjects.flatMap((s) => s.findings)];
  return {
    ok: all.every((f) => f.level !== 'error'),
    checkedAt: now.toISOString(),
    summary: {
      subjects: subjects.length,
      errors: all.filter((f) => f.level === 'error').length,
      warnings: all.filter((f) => f.level === 'warn').length,
    },
    global: globalFindings,
    subjects,
  };
}
