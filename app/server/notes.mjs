import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  MAX_IMAGE_BYTES, MAX_NOTE_IMAGES, MAX_NOTE_HTML_LENGTH, MAX_NOTE_TEXT_LENGTH,
} from './config.mjs';
import { AppError, ensureDir, newId } from './util.mjs';
import {
  subjectDbPath, subjectImagesDir, subjectRecycleImagesDir, withDb, tx, ensureSubjectNoteSchema,
} from './db.mjs';
import { getSubject } from './subjects.mjs';
import * as backupModule from './backups.mjs';

function stampOf(now) {
  return now instanceof Date && !Number.isNaN(now.getTime()) ? now.toISOString() : new Date().toISOString();
}

function imageType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) return 'png';
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
    && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  return null;
}

function validateNewImages(images) {
  for (const image of images || []) {
    if (!image || !Buffer.isBuffer(image.buffer)) throw new AppError('NOTE_IMAGE_INVALID', '笔记图片数据格式不对。');
    if (!image.buffer.length) throw new AppError('NOTE_IMAGE_EMPTY', '笔记图片文件是空的。');
    if (image.buffer.length > MAX_IMAGE_BYTES) throw new AppError('NOTE_IMAGE_TOO_LARGE', '笔记的单张图片不能超过 20 MB。');
    const ext = imageType(image.buffer);
    if (!ext) throw new AppError('NOTE_IMAGE_TYPE_INVALID', '笔记图片只支持 JPG、PNG、WebP。');
    image.detectedExt = ext;
  }
  return images || [];
}

function writeNoteImageFiles(root, subjectId, images) {
  const dir = subjectImagesDir(root, subjectId);
  ensureDir(dir);
  const written = [];
  try {
    for (const image of images) {
      const fileName = `${crypto.randomBytes(16).toString('hex')}.${image.detectedExt}`;
      const filePath = path.join(dir, fileName);
      fs.writeFileSync(filePath, image.buffer, { flag: 'wx' });
      written.push({ fileName, filePath });
    }
  } catch (err) {
    for (const w of written) { try { fs.rmSync(w.filePath, { force: true }); } catch { /* ignore */ } }
    throw new AppError('NOTE_IMAGE_WRITE_FAILED', '保存笔记图片失败，可能是磁盘空间不足或文件夹无权限。', 500);
  }
  return written;
}

function unescapeEntities(text) {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

/**
 * Notes are local rich text, but only three tags are meaningful: <b>, <u>, <br>.
 * Everything else is removed; no attributes, styles or executable markup survive.
 */
export function sanitizeNoteHtml(raw) {
  if (raw === null || raw === undefined) return '';
  if (typeof raw !== 'string') throw new AppError('NOTE_INVALID', '笔记内容格式不对。');
  if (raw.length > MAX_NOTE_HTML_LENGTH) throw new AppError('NOTE_TOO_LONG', '笔记内容太长了，请减少一些内容后再保存。');
  const source = raw.replace(/\r\n?/g, '\n');
  let out = '';
  let i = 0;
  const stack = [];
  const closeTo = (tag) => {
    const at = stack.lastIndexOf(tag);
    if (at < 0) return;
    while (stack.length > at) out += `</${stack.pop()}>`;
  };
  const appendText = (text) => {
    const escaped = text.replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');
    out += escaped;
  };
  while (i < source.length) {
    const lt = source.indexOf('<', i);
    if (lt < 0) { appendText(source.slice(i)); break; }
    appendText(source.slice(i, lt));
    const gt = source.indexOf('>', lt + 1);
    if (gt < 0) { appendText(source.slice(lt)); break; }
    const inner = source.slice(lt + 1, gt).trim();
    const match = /^(\/)?\s*([a-zA-Z][a-zA-Z0-9]*)\b[^>]*$/.exec(inner);
    let consumed = false;
    if (match) {
      consumed = true;
      const closing = Boolean(match[1]);
      let name = match[2].toLowerCase();
      if (name === 'strong') name = 'b';
      if (name === 'b' || name === 'u') {
        if (closing) closeTo(name);
        else { stack.push(name); out += `<${name}>`; }
      } else if (name === 'br') {
        if (!closing) out += '<br>';
      } else if (name === 'div' || name === 'p') {
        if (closing) out += '<br>';
      }
      // Other tags are dropped. Their text remains as plain text below.
    }
    if (!consumed) appendText(source.slice(lt, gt + 1));
    i = gt + 1;
  }
  while (stack.length) out += `</${stack.pop()}>`;
  out = out.replace(/^(?:<br>)+/i, '').replace(/(?:<br>)+$/i, '');
  return out;
}

export function notePlainText(html) {
  const withBreaks = String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(?:b|u)>/gi, '');
  return unescapeEntities(withBreaks).replace(/\r\n?/g, '\n');
}

function normalizeNoteContent(html) {
  const cleanHtml = sanitizeNoteHtml(html);
  const text = notePlainText(cleanHtml);
  if (text.length > MAX_NOTE_TEXT_LENGTH) throw new AppError('NOTE_TOO_LONG', '笔记文字太长了，请减少一些内容后再保存。');
  return { html: cleanHtml, text };
}

function publicNoteImage(subjectId, row) {
  return {
    id: row.id,
    fileName: row.file_name,
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    url: `/api/subjects/${encodeURIComponent(subjectId)}/images/${encodeURIComponent(row.file_name)}`,
  };
}

function ensureQuestion(db, qid) {
  const row = db.prepare('SELECT id FROM questions WHERE id = ?').get(qid);
  if (!row) throw new AppError('QUESTION_NOT_FOUND', '找不到这道错题。', 404);
  return row;
}

function emptyNote(qid) {
  return { questionId: qid, exists: false, html: '', text: '', images: [], updatedAt: null };
}

export function getNote(root, subjectId, qid) {
  getSubject(root, subjectId);
  const dbPath = subjectDbPath(root, subjectId);
  ensureSubjectNoteSchema(dbPath);
  return withDb(dbPath, (db) => {
    ensureQuestion(db, qid);
    const row = db.prepare('SELECT * FROM notes WHERE question_id = ?').get(qid);
    const images = db.prepare('SELECT * FROM note_images WHERE question_id = ? ORDER BY sort_order, id').all(qid);
    const html = row ? sanitizeNoteHtml(row.content_html || '') : '';
    const text = row ? notePlainText(html) : '';
    const exists = Boolean(row && (text.trim().length > 0 || images.length > 0));
    return {
      questionId: qid,
      exists,
      html: exists ? html : '',
      text: exists ? text : '',
      images: exists ? images.map((img) => publicNoteImage(subjectId, img)) : [],
      updatedAt: row?.updated_at || null,
    };
  });
}

function parseOrderToken(token) {
  if (typeof token !== 'string') throw new AppError('NOTE_ORDER_INVALID', '笔记图片顺序格式不对。');
  const colon = token.indexOf(':');
  if (colon < 0) throw new AppError('NOTE_ORDER_INVALID', '笔记图片顺序格式不对。');
  const kind = token.slice(0, colon);
  const value = token.slice(colon + 1);
  if (kind === 'existing' && /^[a-z0-9_]+$/i.test(value)) return { kind, value };
  if (kind === 'new' && /^\d+$/.test(value)) return { kind, index: Number(value) };
  throw new AppError('NOTE_ORDER_INVALID', '笔记图片顺序格式不对。');
}

function moveNoteImagesToRecycle(root, subjectId, questionId, rows) {
  const liveDir = subjectImagesDir(root, subjectId);
  const recycleDir = subjectRecycleImagesDir(root, subjectId);
  ensureDir(recycleDir);
  const moved = [];
  for (const row of rows) {
    const from = path.join(liveDir, row.file_name);
    const to = path.join(recycleDir, row.file_name);
    if (!fs.existsSync(from)) continue;
    try {
      fs.renameSync(from, to);
      moved.push({ row, from, to });
    } catch {
      // Roll back what was already moved; the caller must not change the database.
      for (const m of moved.reverse()) { try { fs.renameSync(m.to, m.from); } catch { /* ignore */ } }
      throw new AppError('NOTE_IMAGE_MOVE_FAILED', '移动笔记图片到回收站时失败，本次笔记修改没有保存。', 500);
    }
  }
  return moved;
}

function rollbackMoves(moved) {
  for (const m of [...moved].reverse()) {
    try { if (fs.existsSync(m.to)) fs.renameSync(m.to, m.from); } catch { /* ignore */ }
  }
}

function deleteEmptyNote(root, subjectId, qid, { now, kind, requireConfirm = false, confirm = false } = {}) {
  if (requireConfirm && confirm !== true) throw new AppError('NOTE_CLEAR_CONFIRM_REQUIRED', '清空笔记需要再次确认。');
  getSubject(root, subjectId);
  const dbPath = subjectDbPath(root, subjectId);
  ensureSubjectNoteSchema(dbPath);
  const info = withDb(dbPath, (db) => {
    ensureQuestion(db, qid);
    return {
      note: db.prepare('SELECT * FROM notes WHERE question_id = ?').get(qid) || null,
      images: db.prepare('SELECT * FROM note_images WHERE question_id = ? ORDER BY sort_order, id').all(qid),
    };
  });
  if (!info.note && !info.images.length) return { cleared: false, note: emptyNote(qid) };
  backupModule.makeBackup(root, subjectId, kind || 'clear_note');
  const moved = moveNoteImagesToRecycle(root, subjectId, qid, info.images);
  const stamp = stampOf(now);
  try {
    withDb(dbPath, (db) => {
      tx(db, () => {
        const insRecycle = db.prepare('INSERT OR REPLACE INTO recycle_images(file_name, original_question_id, deleted_at, reason) VALUES (?, ?, ?, ?)');
        for (const m of moved) insRecycle.run(m.row.file_name, qid, stamp, '清空笔记');
        db.prepare('DELETE FROM note_images WHERE question_id = ?').run(qid);
        db.prepare('DELETE FROM notes WHERE question_id = ?').run(qid);
      });
    });
  } catch (err) {
    rollbackMoves(moved);
    throw err;
  }
  return { cleared: true, note: emptyNote(qid) };
}

export function clearNote(root, subjectId, qid, { confirm = false, now = new Date() } = {}) {
  return deleteEmptyNote(root, subjectId, qid, { now, kind: 'clear_note', requireConfirm: true, confirm });
}

/**
 * Save one note atomically. `imageOrder` contains strings:
 * "existing:<note image id>" and "new:<index in newImages>". Omitting it keeps
 * existing images and appends the new files. An explicit empty order removes all.
 */
export function saveNote(root, subjectId, qid, {
  html = '', imageOrder, newImages = [], now = new Date(),
} = {}) {
  getSubject(root, subjectId);
  const dbPath = subjectDbPath(root, subjectId);
  ensureSubjectNoteSchema(dbPath);
  const content = normalizeNoteContent(html);
  if (!Array.isArray(imageOrder) && imageOrder !== undefined && imageOrder !== null) {
    throw new AppError('NOTE_ORDER_INVALID', '笔记图片顺序格式不对。');
  }
  const newFiles = Array.isArray(newImages) ? newImages.slice() : [];
  validateNewImages(newFiles);
  const existing = withDb(dbPath, (db) => {
    ensureQuestion(db, qid);
    return {
      note: db.prepare('SELECT * FROM notes WHERE question_id = ?').get(qid) || null,
      images: db.prepare('SELECT * FROM note_images WHERE question_id = ? ORDER BY sort_order, id').all(qid),
    };
  });
  const tokens = imageOrder === undefined || imageOrder === null
    ? [...existing.images.map((img) => `existing:${img.id}`), ...newFiles.map((_, i) => `new:${i}`)]
    : imageOrder.slice();
  const parsedTokens = tokens.map(parseOrderToken);
  if (parsedTokens.length > MAX_NOTE_IMAGES) throw new AppError('NOTE_TOO_MANY_IMAGES', `一道题的笔记最多 ${MAX_NOTE_IMAGES} 张图片。`);
  const existingIds = new Set(existing.images.map((img) => img.id));
  const seenExisting = new Set();
  const seenNew = new Set();
  for (const token of parsedTokens) {
    if (token.kind === 'existing') {
      if (!existingIds.has(token.value) || seenExisting.has(token.value)) throw new AppError('NOTE_ORDER_INVALID', '笔记图片顺序里有重复或无效的图片。');
      seenExisting.add(token.value);
    } else {
      if (token.index < 0 || token.index >= newFiles.length || seenNew.has(token.index)) throw new AppError('NOTE_ORDER_INVALID', '笔记图片顺序与上传的图片不一致。');
      seenNew.add(token.index);
    }
  }
  if (seenNew.size !== newFiles.length) throw new AppError('NOTE_ORDER_INVALID', '笔记图片顺序与上传的图片不一致。');
  const hasText = content.text.trim().length > 0;
  const hasImages = parsedTokens.length > 0;
  if (!hasText && !hasImages) {
    const result = deleteEmptyNote(root, subjectId, qid, { now, kind: existing.note ? 'clear_note' : 'save_note' });
    return result.note;
  }
  const removed = existing.images.filter((img) => !seenExisting.has(img.id));
  backupModule.makeBackup(root, subjectId, 'save_note');
  const written = writeNoteImageFiles(root, subjectId, newFiles);
  let moved;
  try {
    moved = moveNoteImagesToRecycle(root, subjectId, qid, removed);
  } catch (err) {
    for (const w of written) { try { fs.rmSync(w.filePath, { force: true }); } catch { /* ignore */ } }
    throw err;
  }
  const stamp = stampOf(now);
  try {
    withDb(dbPath, (db) => {
      tx(db, () => {
        const insRecycle = db.prepare('INSERT OR REPLACE INTO recycle_images(file_name, original_question_id, deleted_at, reason) VALUES (?, ?, ?, ?)');
        for (const m of moved) insRecycle.run(m.row.file_name, qid, stamp, hasText ? '从笔记中移除图片' : '清空笔记');
        db.prepare(`INSERT INTO notes(question_id, content_html, content_text, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(question_id) DO UPDATE SET
                      content_html = excluded.content_html, content_text = excluded.content_text, updated_at = excluded.updated_at`)
          .run(qid, content.html, content.text, existing.note?.created_at || stamp, stamp);
        if (removed.length) {
          const del = db.prepare('DELETE FROM note_images WHERE id = ? AND question_id = ?');
          for (const img of removed) del.run(img.id, qid);
        }
        const ins = db.prepare('INSERT INTO note_images(id, question_id, file_name, sort_order, created_at) VALUES (?, ?, ?, ?, ?)');
        const setOrder = db.prepare('UPDATE note_images SET sort_order = ? WHERE id = ? AND question_id = ?');
        let newPos = 0;
        parsedTokens.forEach((token, order) => {
          if (token.kind === 'existing') {
            setOrder.run(order, token.value, qid);
          } else {
            const w = written[newPos];
            ins.run(newId('nimg'), qid, w.fileName, order, stamp);
            newPos += 1;
          }
        });
      });
    });
  } catch (err) {
    rollbackMoves(moved);
    for (const w of written) { try { fs.rmSync(w.filePath, { force: true }); } catch { /* ignore */ } }
    throw err;
  }
  return getNote(root, subjectId, qid);
}

export function noteSnippet(text, keyword) {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  const needle = String(keyword || '').trim();
  if (!raw || !needle) return null;
  const idx = raw.toLocaleLowerCase().indexOf(needle.toLocaleLowerCase());
  if (idx < 0) return null;
  const before = 22;
  const after = 34;
  const start = Math.max(0, idx - before);
  const end = Math.min(raw.length, idx + needle.length + after);
  return `${start > 0 ? '…' : ''}${raw.slice(start, end)}${end < raw.length ? '…' : ''}`;
}
