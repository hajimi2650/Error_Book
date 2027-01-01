import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  MAX_IMAGE_BYTES, MAX_IMAGES_PER_QUESTION, MAX_SOURCE_LENGTH, MAX_ERROR_REASON_LENGTH,
} from './config.mjs';
import {
  AppError, localDateKey, nowIso, newId, trimTo, formatWeight, ensureDir,
} from './util.mjs';
import {
  subjectDbPath, subjectImagesDir, subjectRecycleImagesDir, withDb, tx, queryOne, readSubjectMeta, ensureSubjectNoteSchema,
} from './db.mjs';
import { getTree, getSubject } from './subjects.mjs';
import { availabilityFor } from './drawing.mjs';
import { validateManualTenths } from './weights.mjs';
import * as backupModule from './backups.mjs';
import { noteSnippet } from './notes.mjs';

function escapeLike(text) {
  return String(text).replace(/[\\%_]/g, '\\$&');
}

function parseJsonSafe(text, fallback) {
  try { return JSON.parse(text); } catch { return fallback; }
}

function normalizeSource(value) {
  if (typeof value !== 'string') throw new AppError('SOURCE_REQUIRED', '请填写题目来源。');
  const s = value.trim();
  if (!s) throw new AppError('SOURCE_REQUIRED', '请填写题目来源，例如：张宇1000题 数二 P32 第5题。');
  if (s.length > MAX_SOURCE_LENGTH) throw new AppError('SOURCE_TOO_LONG', `题目来源最多 ${MAX_SOURCE_LENGTH} 个字符。`);
  if (/[\r\n]/.test(s)) throw new AppError('SOURCE_INVALID', '题目来源是单行文本，不能换行。');
  return s;
}

function normalizeErrorReason(value) {
  if (typeof value !== 'string') throw new AppError('ERROR_REASON_REQUIRED', '请填写错误原因。');
  const s = value.trim();
  if (!s) throw new AppError('ERROR_REASON_REQUIRED', '请填写错误原因；可以打字，也可以按 Win+H 语音输入。');
  if (s.length > MAX_ERROR_REASON_LENGTH) throw new AppError('ERROR_REASON_TOO_LONG', `错误原因最多 ${MAX_ERROR_REASON_LENGTH} 个字符。`);
  return s;
}

function normalizeAuxTags(parsed, raw, mainPath) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new AppError('CATEGORY_INVALID', '辅助标签必须是知识点路径列表。');
  const seen = new Set();
  const out = [];
  for (const pathArr of raw) {
    if (!Array.isArray(pathArr)) throw new AppError('CATEGORY_INVALID', '辅助标签格式不对。');
    const found = parsed.nodes.find((n) => JSON.stringify(n.path) === JSON.stringify(pathArr));
    if (!found) throw new AppError('CATEGORY_NOT_FOUND', `辅助知识点「${pathArr.join(' / ')}」不在当前知识点树中。`);
    const key = JSON.stringify(found.path);
    if (key === JSON.stringify(mainPath) || seen.has(key)) continue;
    seen.add(key);
    out.push(found.path);
  }
  return out;
}

function normalizeMainCategory(parsed, raw) {
  if (!Array.isArray(raw)) throw new AppError('CATEGORY_REQUIRED', '请选择一个主分类。');
  const found = parsed.nodes.find((n) => JSON.stringify(n.path) === JSON.stringify(raw));
  if (!found) throw new AppError('CATEGORY_NOT_FOUND', `主分类「${raw.join(' / ')}」不在当前知识点树中。`);
  return found.path;
}

export function detectImageType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return { ext: 'jpg', mime: 'image/jpeg' };
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) return { ext: 'png', mime: 'image/png' };
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return { ext: 'webp', mime: 'image/webp' };
  return null;
}

function validateIncomingImages(images) {
  if (!Array.isArray(images)) throw new AppError('IMAGE_REQUIRED', '至少上传一张题目图片。');
  for (const img of images) {
    if (!img || !Buffer.isBuffer(img.buffer)) throw new AppError('IMAGE_INVALID', '图片数据格式不对。');
    if (!img.buffer.length) throw new AppError('IMAGE_EMPTY', '图片文件是空的。');
    if (img.buffer.length > MAX_IMAGE_BYTES) throw new AppError('IMAGE_TOO_LARGE', '单张图片不能超过 20 MB。请用扫描软件压缩后再上传。');
    const type = detectImageType(img.buffer);
    if (!type) throw new AppError('IMAGE_TYPE_INVALID', '只支持 JPG、PNG、WebP 图片（请确认文件确实是这几种格式，HEIC/PDF 暂不支持）。');
    img.detectedExt = type.ext;
  }
  return images;
}

function insertImageFiles(root, subjectId, images, startOrder = 0) {
  const dir = subjectImagesDir(root, subjectId);
  ensureDir(dir);
  const written = [];
  try {
    for (let i = 0; i < images.length; i += 1) {
      const img = images[i];
      const fileName = `${crypto.randomBytes(16).toString('hex')}.${img.detectedExt}`;
      const filePath = path.join(dir, fileName);
      fs.writeFileSync(filePath, img.buffer, { flag: 'wx' });
      written.push({ fileName, filePath });
    }
  } catch (err) {
    for (const w of written) { try { fs.rmSync(w.filePath, { force: true }); } catch { /* ignore */ } }
    throw new AppError('IMAGE_WRITE_FAILED', '保存图片文件失败，可能是磁盘空间不足或文件夹无权限。', 500);
  }
  return written;
}

export function publicImage(subjectId, img) {
  return {
    id: img.id,
    fileName: img.file_name,
    sortOrder: img.sort_order,
    createdAt: img.created_at,
    url: `/api/subjects/${encodeURIComponent(subjectId)}/images/${encodeURIComponent(img.file_name)}`,
  };
}

function weightEventPublic(e) {
  return {
    id: e.id,
    oldTenths: e.old_tenths,
    newTenths: e.new_tenths,
    oldWeight: e.old_tenths === null ? null : e.old_tenths / 10,
    newWeight: e.new_tenths / 10,
    reason: e.reason,
    kind: e.kind,
    createdAt: e.created_at,
  };
}

export function hydrateQuestion(db, subjectId, row, { today = localDateKey(), pendingSet = null, isolationDays } = {}) {
  const images = db.prepare('SELECT * FROM images WHERE question_id = ? ORDER BY sort_order, id').all(row.id);
  const last = db.prepare('SELECT MAX(completed_date) AS last_completed_date FROM completions WHERE question_id = ?').get(row.id);
  const latest = db.prepare('SELECT * FROM weight_events WHERE question_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(row.id);
  const availability = availabilityFor(row, last?.last_completed_date || null, today, isolationDays);
  const inProgress = pendingSet ? pendingSet.has(row.id) : Boolean(
    db.prepare("SELECT 1 AS ok FROM daily_draws WHERE question_id = ? AND draw_date = ? AND status = 'pending'").get(row.id, today),
  );
  return {
    id: row.id,
    source: row.source,
    mainCategory: parseJsonSafe(row.main_category, [row.main_category]),
    auxTags: parseJsonSafe(row.aux_tags, []),
    errorReason: row.error_reason,
    weightTenths: row.weight_tenths,
    weight: row.weight_tenths / 10,
    status: availability,
    inProgress,
    images: images.map((i) => publicImage(subjectId, i)),
    aiInitialWeightTenths: row.ai_initial_weight_tenths,
    aiInitialReason: row.ai_initial_reason || null,
    uploadDate: row.upload_date,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastCompletedDate: last?.last_completed_date || null,
    latestWeightEvent: latest ? weightEventPublic(latest) : null,
  };
}

export function getQuestionDetail(root, subjectId, qid, { now = new Date() } = {}) {
  const subject = getSubject(root, subjectId);
  const today = localDateKey(now);
  const dbPath = subjectDbPath(root, subjectId);
  return withDb(dbPath, (db) => {
    const row = db.prepare('SELECT * FROM questions WHERE id = ?').get(qid);
    if (!row) throw new AppError('QUESTION_NOT_FOUND', '找不到这道错题。', 404);
    const base = hydrateQuestion(db, subjectId, row, { today, isolationDays: subject.isolation_days });
    const events = db.prepare('SELECT * FROM weight_events WHERE question_id = ? ORDER BY created_at DESC, rowid DESC').all(qid);
    const draws = db.prepare('SELECT * FROM daily_draws WHERE question_id = ? ORDER BY drawn_at DESC, rowid DESC LIMIT 100').all(qid).map((d) => ({
      id: d.id,
      drawDate: d.draw_date,
      drawnAt: d.drawn_at,
      status: d.status === 'pending' && d.draw_date < today ? 'expired' : d.status,
      statusLabel: d.status === 'done' ? '已完成' : (d.status === 'expired' || (d.status === 'pending' && d.draw_date < today)) ? '跨日作废' : '进行中',
      eligibleCount: d.eligible_count,
      eligibleWeightSumTenths: d.eligible_weight_sum_tenths,
      questionWeightTenths: d.question_weight_tenths,
      probability: d.probability,
      algorithm: d.algorithm,
    }));
    const latest = events[0] || null;
    return {
      ...base,
      weightEvents: events.map(weightEventPublic),
      undoable: Boolean(latest && latest.kind !== 'undo' && latest.old_tenths !== null),
      drawHistory: draws,
    };
  });
}

export function listQuestions(root, subjectId, { q = '', mainCategory = '', sort = 'recent_done', now = new Date() } = {}) {
  const subject = getSubject(root, subjectId);
  const today = localDateKey(now);
  const dbPath = subjectDbPath(root, subjectId);
  ensureSubjectNoteSchema(dbPath);
  const where = [];
  const params = [];
  const keyword = String(q ?? '').trim();
  if (keyword) {
    const like = `%${escapeLike(keyword)}%`;
    where.push("(questions.source LIKE ? ESCAPE '\\' OR questions.error_reason LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM notes n WHERE n.question_id = questions.id AND n.content_text LIKE ? ESCAPE '\\'))");
    params.push(like, like, like);
  }
  let categoryFilter = null;
  let categoryPrefix = null;
  if (typeof mainCategory === 'string' && mainCategory.trim()) {
    try {
      const parsed = JSON.parse(mainCategory);
      if (!Array.isArray(parsed) || !parsed.length || parsed.some((part) => typeof part !== 'string')) throw new Error('not a non-empty path');
      categoryFilter = JSON.stringify(parsed);
      // Stored main_category is a JSON path. Removing its closing bracket gives
      // a prefix that matches the node itself and every descendant path, while
      // keeping sibling names (for example "A" vs "AB") separate.
      categoryPrefix = categoryFilter.slice(0, -1);
    } catch {
      throw new AppError('CATEGORY_INVALID', '主分类筛选条件格式不对。');
    }
  }
  if (categoryFilter !== null) {
    where.push('(main_category = ? OR substr(main_category, 1, length(?)) = ?)');
    params.push(categoryFilter, categoryPrefix, categoryPrefix);
  }
  return withDb(dbPath, (db) => {
    const sortKey = sort === 'recent_upload' ? 'recent_upload' : 'recent_done';
    const orderBy = sortKey === 'recent_upload'
      ? 'questions.created_at DESC, questions.rowid DESC'
      : '(c.last_completed_at IS NULL) ASC, c.last_completed_at DESC, questions.created_at DESC, questions.rowid DESC';
    const sql = `SELECT questions.* FROM questions
      LEFT JOIN (SELECT question_id, MAX(completed_at) AS last_completed_at FROM completions GROUP BY question_id) c
        ON c.question_id = questions.id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY ${orderBy}`;
    const rows = db.prepare(sql).all(...params);
    const pendingSet = new Set(db.prepare("SELECT question_id FROM daily_draws WHERE draw_date = ? AND status = 'pending'").all(today).map((r) => r.question_id));
    const noteTexts = new Map(db.prepare('SELECT question_id, content_text FROM notes').all().map((n) => [n.question_id, n.content_text || '']));
    const items = rows.map((row) => {
      const item = hydrateQuestion(db, subjectId, row, { today, pendingSet, isolationDays: subject.isolation_days });
      item.hasNote = noteTexts.has(row.id);
      item.noteSnippet = keyword && noteTexts.has(row.id) ? noteSnippet(noteTexts.get(row.id), keyword) : null;
      return item;
    });
    return { items, total: items.length, today, sort: sortKey };
  });
}

export function listSources(root, subjectId) {
  getSubject(root, subjectId);
  return withDb(subjectDbPath(root, subjectId), (db) => db.prepare(
    "SELECT source, MAX(created_at) AS latest FROM questions WHERE source <> '' GROUP BY source ORDER BY latest DESC LIMIT 300",
  ).all().map((r) => r.source));
}

export function createQuestion(root, subjectId, {
  source, errorReason, mainCategory, auxTags = [], weightTenths = 50,
  aiInitialWeightTenths = null, aiInitialReason = null, images, now = new Date(),
}) {
  getSubject(root, subjectId);
  const tree = getTree(root, subjectId);
  const mainPath = normalizeMainCategory(tree.parsed, mainCategory);
  const auxPaths = normalizeAuxTags(tree.parsed, auxTags, mainPath);
  const cleanSource = normalizeSource(source);
  const cleanReason = normalizeErrorReason(errorReason);
  const finalTenths = validateManualTenths(weightTenths ?? 50);
  if (aiInitialWeightTenths !== null && aiInitialWeightTenths !== undefined) {
    if (!Number.isInteger(aiInitialWeightTenths) || aiInitialWeightTenths < 5 || aiInitialWeightTenths > 100) {
      throw new AppError('WEIGHT_INVALID', 'AI 建议权重不合法。');
    }
  }
  const aiTenths = Number.isInteger(aiInitialWeightTenths) ? aiInitialWeightTenths : null;
  const aiReason = aiTenths === null ? null : trimTo(aiInitialReason || '', 120) || null;
  if (!Array.isArray(images) || images.length < 1) throw new AppError('IMAGE_REQUIRED', '至少上传一张题目图片。');
  if (images.length > MAX_IMAGES_PER_QUESTION) throw new AppError('TOO_MANY_IMAGES', `一道题最多 ${MAX_IMAGES_PER_QUESTION} 张图片。`);
  validateIncomingImages(images);

  const dbPath = subjectDbPath(root, subjectId);
  const createdAt = now.toISOString();
  const uploadDate = localDateKey(now);
  const qid = newId('q');
  const cleanAux = JSON.stringify(auxPaths);
  const cleanMain = JSON.stringify(mainPath);
  let written = [];
  let initialReason = '初始权重（手动设置）';
  if (aiTenths !== null) {
    initialReason = aiTenths === finalTenths
      ? `初始权重（采用 AI 建议 ${formatWeight(aiTenths)}）`
      : `初始权重（手动微调，AI 建议 ${formatWeight(aiTenths)}）`;
  }
  // Backup before any new files/DB rows so a failure cannot leave the live DB partially changed.
  backupModule.makeBackup(root, subjectId, 'upload');
  try {
    written = insertImageFiles(root, subjectId, images);
    withDb(dbPath, (db) => {
      tx(db, () => {
        db.prepare(`INSERT INTO questions(id, source, main_category, aux_tags, error_reason, weight_tenths,
                    ai_initial_weight_tenths, ai_initial_reason, created_at, upload_date, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          qid, cleanSource, cleanMain, cleanAux, cleanReason, finalTenths, aiTenths, aiReason, createdAt, uploadDate, createdAt,
        );
        const insImg = db.prepare('INSERT INTO images(id, question_id, file_name, sort_order, created_at) VALUES (?, ?, ?, ?, ?)');
        written.forEach((w, index) => {
          insImg.run(newId('img'), qid, w.fileName, index, createdAt);
        });
        db.prepare(`INSERT INTO weight_events(id, question_id, old_tenths, new_tenths, reason, kind, ref_id, created_at)
                    VALUES (?, ?, NULL, ?, ?, 'initial', NULL, ?)`).run(newId('we'), qid, finalTenths, initialReason, createdAt);
      });
    });
  } catch (err) {
    for (const w of written) { try { fs.rmSync(w.filePath, { force: true }); } catch { /* ignore */ } }
    throw err;
  }
  return getQuestionDetail(root, subjectId, qid, { now });
}

export function updateQuestion(root, subjectId, qid, patch = {}, { now = new Date() } = {}) {
  getSubject(root, subjectId);
  const dbPath = subjectDbPath(root, subjectId);
  const oldRow = withDb(dbPath, (db) => db.prepare('SELECT * FROM questions WHERE id = ?').get(qid));
  if (!oldRow) throw new AppError('QUESTION_NOT_FOUND', '找不到这道错题。', 404);
  const next = {
    source: oldRow.source,
    errorReason: oldRow.error_reason,
    mainCategory: parseJsonSafe(oldRow.main_category, []),
    auxTags: parseJsonSafe(oldRow.aux_tags, []),
    weightTenths: oldRow.weight_tenths,
  };
  let needTree = false;
  if (Object.prototype.hasOwnProperty.call(patch, 'source')) next.source = normalizeSource(patch.source);
  if (Object.prototype.hasOwnProperty.call(patch, 'errorReason')) next.errorReason = normalizeErrorReason(patch.errorReason);
  let mainPath = next.mainCategory;
  let auxPaths = next.auxTags;
  if (Object.prototype.hasOwnProperty.call(patch, 'mainCategory') || Object.prototype.hasOwnProperty.call(patch, 'auxTags')) needTree = true;
  if (needTree) {
    const tree = getTree(root, subjectId);
    if (Object.prototype.hasOwnProperty.call(patch, 'mainCategory')) mainPath = normalizeMainCategory(tree.parsed, patch.mainCategory);
    const rawAux = Object.prototype.hasOwnProperty.call(patch, 'auxTags') ? patch.auxTags : auxPaths.map((p) => p);
    auxPaths = normalizeAuxTags(tree.parsed, rawAux, mainPath);
  } else if (Object.prototype.hasOwnProperty.call(patch, 'mainCategory')) {
    mainPath = next.mainCategory;
  }
  let weightChanged = false;
  if (Object.prototype.hasOwnProperty.call(patch, 'weightTenths')) {
    const w = validateManualTenths(patch.weightTenths);
    weightChanged = w !== oldRow.weight_tenths;
    next.weightTenths = w;
  }
  const changed = next.source !== oldRow.source
    || next.errorReason !== oldRow.error_reason
    || JSON.stringify(mainPath) !== JSON.stringify(next.mainCategory)
    || JSON.stringify(auxPaths) !== JSON.stringify(next.auxTags)
    || weightChanged;
  if (!changed) return getQuestionDetail(root, subjectId, qid, { now });

  const { makeBackup } = backupModule;
  makeBackup(root, subjectId, 'edit_question');
  const nowText = now.toISOString();
  withDb(dbPath, (db) => {
    tx(db, () => {
      db.prepare(`UPDATE questions SET source = ?, main_category = ?, aux_tags = ?, error_reason = ?, weight_tenths = ?, updated_at = ? WHERE id = ?`)
        .run(next.source, JSON.stringify(mainPath), JSON.stringify(auxPaths), next.errorReason, next.weightTenths, nowText, qid);
      if (weightChanged) {
        db.prepare(`INSERT INTO weight_events(id, question_id, old_tenths, new_tenths, reason, kind, ref_id, created_at)
                    VALUES (?, ?, ?, ?, ?, 'manual_edit', NULL, ?)`).run(newId('we'), qid, oldRow.weight_tenths, next.weightTenths, '手动修改权重', nowText);
      }
    });
  });
  return getQuestionDetail(root, subjectId, qid, { now });
}

export function deleteQuestion(root, subjectId, qid, { confirm = false } = {}) {
  getSubject(root, subjectId);
  if (confirm !== true) throw new AppError('DELETE_CONFIRM_REQUIRED', '删除错题需要二次确认。');
  const dbPath = subjectDbPath(root, subjectId);
  ensureSubjectNoteSchema(dbPath);
  const info = withDb(dbPath, (db) => {
    const row = db.prepare('SELECT * FROM questions WHERE id = ?').get(qid);
    if (!row) throw new AppError('QUESTION_NOT_FOUND', '找不到这道错题。', 404);
    return {
      images: db.prepare('SELECT * FROM images WHERE question_id = ? ORDER BY sort_order').all(qid),
      noteImages: db.prepare('SELECT * FROM note_images WHERE question_id = ? ORDER BY sort_order').all(qid),
    };
  });
  const { makeBackup } = backupModule;
  makeBackup(root, subjectId, 'delete_question');
  const liveDir = subjectImagesDir(root, subjectId);
  const recycleDir = subjectRecycleImagesDir(root, subjectId);
  ensureDir(recycleDir);
  const moved = [];
  try {
    const allImages = [...info.images, ...info.noteImages];
    for (const img of allImages) {
      const from = path.join(liveDir, img.file_name);
      const to = path.join(recycleDir, img.file_name);
      if (fs.existsSync(from)) {
        fs.renameSync(from, to);
        moved.push({ fileName: img.file_name, from, to });
      }
    }
    withDb(dbPath, (db) => {
      tx(db, () => {
        const ins = db.prepare('INSERT OR REPLACE INTO recycle_images(file_name, original_question_id, deleted_at, reason) VALUES (?, ?, ?, ?)');
        for (const img of allImages) ins.run(img.file_name, qid, nowIso(), '删除错题');
        db.prepare('DELETE FROM questions WHERE id = ?').run(qid);
      });
    });
  } catch (err) {
    for (const m of moved.reverse()) {
      try { fs.renameSync(m.to, m.from); } catch { /* ignore */ }
    }
    throw err;
  }
  return { deleted: true, id: qid };
}

export function addQuestionImages(root, subjectId, qid, newImages) {
  getSubject(root, subjectId);
  const dbPath = subjectDbPath(root, subjectId);
  const existing = withDb(dbPath, (db) => {
    const row = db.prepare('SELECT id FROM questions WHERE id = ?').get(qid);
    if (!row) throw new AppError('QUESTION_NOT_FOUND', '找不到这道错题。', 404);
    return db.prepare('SELECT * FROM images WHERE question_id = ? ORDER BY sort_order DESC').all(qid);
  });
  if (!Array.isArray(newImages) || !newImages.length) throw new AppError('IMAGE_REQUIRED', '请选择要添加的图片。');
  if (existing.length + newImages.length > MAX_IMAGES_PER_QUESTION) {
    throw new AppError('TOO_MANY_IMAGES', `一道题最多 ${MAX_IMAGES_PER_QUESTION} 张图片，目前已有 ${existing.length} 张。`);
  }
  validateIncomingImages(newImages);
  const { makeBackup } = backupModule;
  makeBackup(root, subjectId, 'add_images');
  const written = insertImageFiles(root, subjectId, newImages);
  const startOrder = existing.length ? Math.max(...existing.map((i) => i.sort_order)) + 1 : 0;
  try {
    withDb(dbPath, (db) => {
      tx(db, () => {
        const ins = db.prepare('INSERT INTO images(id, question_id, file_name, sort_order, created_at) VALUES (?, ?, ?, ?, ?)');
        written.forEach((w, index) => ins.run(newId('img'), qid, w.fileName, startOrder + index, nowIso()));
        db.prepare('UPDATE questions SET updated_at = ? WHERE id = ?').run(nowIso(), qid);
      });
    });
  } catch (err) {
    for (const w of written) { try { fs.rmSync(w.filePath, { force: true }); } catch { /* ignore */ } }
    throw err;
  }
  return getQuestionDetail(root, subjectId, qid);
}

export function deleteQuestionImage(root, subjectId, qid, imageId) {
  getSubject(root, subjectId);
  const dbPath = subjectDbPath(root, subjectId);
  const info = withDb(dbPath, (db) => {
    const row = db.prepare('SELECT * FROM questions WHERE id = ?').get(qid);
    if (!row) throw new AppError('QUESTION_NOT_FOUND', '找不到这道错题。', 404);
    const img = db.prepare('SELECT * FROM images WHERE id = ? AND question_id = ?').get(imageId, qid);
    if (!img) throw new AppError('IMAGE_NOT_FOUND', '找不到这张图片。', 404);
    const count = db.prepare('SELECT COUNT(*) AS c FROM images WHERE question_id = ?').get(qid).c;
    if (count <= 1) throw new AppError('LAST_IMAGE', '一道题至少保留一张图片；要删除整道题请用「删除这道题」。');
    return img;
  });
  const { makeBackup } = backupModule;
  makeBackup(root, subjectId, 'delete_image');
  const liveDir = subjectImagesDir(root, subjectId);
  const recycleDir = subjectRecycleImagesDir(root, subjectId);
  ensureDir(recycleDir);
  const from = path.join(liveDir, info.file_name);
  const to = path.join(recycleDir, info.file_name);
  if (!fs.existsSync(from)) throw new AppError('IMAGE_FILE_MISSING', '图片文件不存在，无法移入回收站。请先运行健康检查。', 500);
  fs.renameSync(from, to);
  try {
    withDb(dbPath, (db) => {
      tx(db, () => {
        db.prepare('INSERT OR REPLACE INTO recycle_images(file_name, original_question_id, deleted_at, reason) VALUES (?, ?, ?, ?)')
          .run(info.file_name, qid, nowIso(), '从错题中移除图片');
        db.prepare('DELETE FROM images WHERE id = ?').run(imageId);
        db.prepare('UPDATE questions SET updated_at = ? WHERE id = ?').run(nowIso(), qid);
      });
    });
  } catch (err) {
    try { fs.renameSync(to, from); } catch { /* ignore */ }
    throw err;
  }
  return getQuestionDetail(root, subjectId, qid);
}

export function undoWeight(root, subjectId, qid, { now = new Date() } = {}) {
  getSubject(root, subjectId);
  const dbPath = subjectDbPath(root, subjectId);
  const state = withDb(dbPath, (db) => {
    const row = db.prepare('SELECT * FROM questions WHERE id = ?').get(qid);
    if (!row) throw new AppError('QUESTION_NOT_FOUND', '找不到这道错题。', 404);
    const latest = db.prepare('SELECT * FROM weight_events WHERE question_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(qid);
    return { row, latest };
  });
  const latest = state.latest;
  if (!latest || latest.kind === 'undo' || latest.old_tenths === null) {
    throw new AppError('UNDO_UNAVAILABLE', '当前没有可以撤回的上一次权重修改。');
  }
  const { makeBackup } = backupModule;
  makeBackup(root, subjectId, 'undo_weight');
  const nowText = now.toISOString();
  withDb(dbPath, (db) => {
    tx(db, () => {
      db.prepare('UPDATE questions SET weight_tenths = ?, updated_at = ? WHERE id = ?').run(latest.old_tenths, nowText, qid);
      db.prepare(`INSERT INTO weight_events(id, question_id, old_tenths, new_tenths, reason, kind, ref_id, created_at)
                  VALUES (?, ?, ?, ?, ?, 'undo', ?, ?)`).run(
        newId('we'), qid, state.row.weight_tenths, latest.old_tenths,
        `撤回上一次修改，恢复为 ${formatWeight(latest.old_tenths)}`, latest.id, nowText,
      );
    });
  });
  return getQuestionDetail(root, subjectId, qid);
}

export function resolveImageFile(root, subjectId, fileName) {
  if (typeof fileName !== 'string' || !/^[a-f0-9]+\.(jpg|png|webp)$/i.test(fileName)) return null;
  const live = path.join(subjectImagesDir(root, subjectId), fileName);
  if (fs.existsSync(live)) return { path: live, ext: path.extname(fileName).toLowerCase() };
  const rec = path.join(subjectRecycleImagesDir(root, subjectId), fileName);
  if (fs.existsSync(rec)) return { path: rec, ext: path.extname(fileName).toLowerCase() };
  return null;
}

export function getRecycleInfo(root, subjectId) {
  getSubject(root, subjectId);
  const dir = subjectRecycleImagesDir(root, subjectId);
  let count = 0;
  let size = 0;
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) {
      try {
        const st = fs.statSync(path.join(dir, name));
        if (st.isFile()) { count += 1; size += st.size; }
      } catch { /* ignore */ }
    }
  }
  return { count, size };
}

export function clearRecycle(root, subjectId) {
  getSubject(root, subjectId);
  const dir = subjectRecycleImagesDir(root, subjectId);
  const { makeBackup } = backupModule;
  makeBackup(root, subjectId, 'recycle_clear');
  let removedFiles = 0;
  let freedBytes = 0;
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      try {
        const st = fs.statSync(p);
        if (st.isFile()) { freedBytes += st.size; fs.rmSync(p, { force: true }); removedFiles += 1; }
      } catch { /* ignore single failure */ }
    }
  }
  withDb(subjectDbPath(root, subjectId), (db) => {
    tx(db, () => { db.prepare('DELETE FROM recycle_images').run(); });
  });
  return { removedFiles, freedBytes };
}
