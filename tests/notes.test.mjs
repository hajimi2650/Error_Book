import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createSubject } from '../app/server/subjects.mjs';
import { createQuestion, deleteQuestion, getRecycleInfo, listQuestions } from '../app/server/questions.mjs';
import { clearNote, getNote, notePlainText, sanitizeNoteHtml, saveNote } from '../app/server/notes.mjs';
import { runHealthCheck } from '../app/server/health.mjs';
import { subjectDbPath, subjectImagesDir, subjectRecycleImagesDir, withDb } from '../app/server/db.mjs';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const BASE = path.resolve('tests', '.tmp-notes-tests');
const TREE = '- 高等数学\n  - 极限\n    - 重要极限\n    - 等价无穷小\n  - 一元函数微分学\n    - 导数定义\n';
let seq = 0;
function freshRoot() {
  fs.mkdirSync(BASE, { recursive: true });
  const dir = path.join(BASE, `run-${process.pid}-${Date.now()}-${++seq}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function cleanup(root) { fs.rmSync(root, { recursive: true, force: true }); }
const day = (y, m, d, h = 10) => new Date(y, m - 1, d, h, 0, 0);
function addQuestion(root, subjectId, { at, source }) {
  return createQuestion(root, subjectId, {
    source, errorReason: '测试错因', mainCategory: ['高等数学', '极限', '重要极限'], auxTags: [],
    weightTenths: 50, images: [{ buffer: PNG }], now: at,
  });
}

test('note HTML only keeps bold, underline and line breaks', () => {
  const input = '<b>粗体</b><strong>也粗</strong><u>下划线</u><br><script>alert(1)</script><img src=x onerror="bad()"><span style="color:red">纯文本</span>';
  const html = sanitizeNoteHtml(input);
  assert.equal(html, '<b>粗体</b><b>也粗</b><u>下划线</u><br>alert(1)纯文本');
  assert.equal(notePlainText('<b>粗体</b><u>下划线</u><br>第二行 &amp; 结束'), '粗体下划线\n第二行 & 结束');
  assert.equal(sanitizeNoteHtml('<b>未闭合<u>叠加'), '<b>未闭合<u>叠加</u></b>');
  assert.equal(sanitizeNoteHtml('2 < 3 且 x > 1'), '2 &lt; 3 且 x &gt; 1');
});

test('question note: one per question, images, reorder, search, sort, clear and recycle', () => {
  const root = freshRoot();
  try {
    const subject = createSubject(root, { name: '笔记测试', treeText: TREE });
    const q1 = addQuestion(root, subject.id, { at: day(2026, 12, 1), source: '第一题来源' });
    const q2 = addQuestion(root, subject.id, { at: day(2026, 12, 2), source: '第二题来源' });

    let note = getNote(root, subject.id, q1.id);
    assert.equal(note.exists, false);
    assert.equal(note.html, '');
    assert.deepEqual(note.images, []);

    const saved = saveNote(root, subject.id, q1.id, {
      html: '<b>等价无穷小</b>只能在<u>乘除因式</u>里替换。<br>第二行自己的想法。',
      imageOrder: ['new:1', 'new:0'],
      newImages: [{ buffer: PNG }, { buffer: PNG }],
      now: day(2026, 12, 3),
    });
    assert.equal(saved.exists, true);
    assert.equal(saved.html, '<b>等价无穷小</b>只能在<u>乘除因式</u>里替换。<br>第二行自己的想法。');
    assert.equal(saved.text, '等价无穷小只能在乘除因式里替换。\n第二行自己的想法。');
    assert.equal(saved.images.length, 2);
    assert.deepEqual(saved.images.map((img) => img.sortOrder), [0, 1]);
    for (const img of saved.images) assert.ok(fs.existsSync(path.join(subjectImagesDir(root, subject.id), img.fileName)));

    // Existing image order can change without uploading anything, and text-only saves keep images.
    const reordered = saveNote(root, subject.id, q1.id, {
      html: saved.html,
      imageOrder: [`existing:${saved.images[1].id}`, `existing:${saved.images[0].id}`],
      now: day(2026, 12, 4),
    });
    assert.deepEqual(reordered.images.map((img) => img.id), [saved.images[1].id, saved.images[0].id]);
    const textOnly = saveNote(root, subject.id, q1.id, { html: '<b>只改文字</b>，保留自己的想法。', now: day(2026, 12, 5) });
    assert.equal(textOnly.images.length, 2, 'omitting imageOrder keeps existing note images');
    assert.equal(textOnly.html, '<b>只改文字</b>，保留自己的想法。');

    // Search includes note text, returns a snippet only when the match is in the note, and the list icon data is correct.
    const byNote = listQuestions(root, subject.id, { q: '自己的想法', now: day(2026, 12, 5) });
    assert.equal(byNote.total, 1);
    assert.equal(byNote.items[0].id, q1.id);
    assert.equal(byNote.items[0].hasNote, true);
    assert.match(byNote.items[0].noteSnippet, /自己的想法/);
    const bySource = listQuestions(root, subject.id, { q: '第二题', now: day(2026, 12, 5) });
    assert.equal(bySource.items[0].id, q2.id);
    assert.equal(bySource.items[0].hasNote, false);
    assert.equal(bySource.items[0].noteSnippet, null);
    const noMatch = listQuestions(root, subject.id, { q: '完全没有出现', now: day(2026, 12, 5) });
    assert.equal(noMatch.total, 0);

    // A completed older upload rises to the top in the default order.
    withDb(subjectDbPath(root, subject.id), (db) => {
      db.prepare('INSERT INTO completions(id,question_id,completed_date,completed_at,was_extra,target_at_completion) VALUES (?,?,?,?,?,?)')
        .run('c_note_1', q1.id, '2026-12-04', '2026-12-04T04:00:00.000Z', 0, 5);
    });
    const recentDone = listQuestions(root, subject.id, { now: day(2026, 12, 5) });
    assert.equal(recentDone.sort, 'recent_done');
    assert.deepEqual(recentDone.items.map((i) => i.id), [q1.id, q2.id]);
    const recentUpload = listQuestions(root, subject.id, { sort: 'recent_upload', now: day(2026, 12, 5) });
    assert.deepEqual(recentUpload.items.map((i) => i.id), [q2.id, q1.id]);

    // Clearing needs confirmation, recycles note images, and removes search/list note state.
    assert.throws(() => clearNote(root, subject.id, q1.id), (e) => e.code === 'NOTE_CLEAR_CONFIRM_REQUIRED');
    const cleared = clearNote(root, subject.id, q1.id, { confirm: true, now: day(2026, 12, 6) });
    assert.equal(cleared.cleared, true);
    assert.equal(getNote(root, subject.id, q1.id).exists, false);
    assert.equal(getRecycleInfo(root, subject.id).count, 2);
    for (const img of saved.images) assert.ok(fs.existsSync(path.join(subjectRecycleImagesDir(root, subject.id), img.fileName)));
    assert.equal(listQuestions(root, subject.id, { q: '自己的想法', now: day(2026, 12, 6) }).total, 0);
    assert.equal(listQuestions(root, subject.id, { now: day(2026, 12, 6) }).items.find((i) => i.id === q1.id).hasNote, false);

    // Deleting a whole question recycles its note images as well as its question images.
    saveNote(root, subject.id, q2.id, { html: '<u>第二题的笔记</u>', imageOrder: ['new:0'], newImages: [{ buffer: PNG }] });
    const beforeDelete = getRecycleInfo(root, subject.id).count;
    deleteQuestion(root, subject.id, q2.id, { confirm: true });
    assert.equal(getRecycleInfo(root, subject.id).count, beforeDelete + 2);
    const health = runHealthCheck(root, { now: day(2026, 12, 7) });
    assert.equal(health.ok, true);
    assert.equal(health.summary.warnings, 0, 'recycled note images are indexed and not reported as orphans');
  } finally { cleanup(root); }
});
