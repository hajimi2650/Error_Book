import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  createSubject, updateSubject, getSubject, importTree, getTree, deleteSubject, listSubjects,
} from '../app/server/subjects.mjs';
import {
  createQuestion, updateQuestion, getQuestionDetail, listQuestions, deleteQuestion, addQuestionImages,
  deleteQuestionImage, undoWeight, getRecycleInfo,
} from '../app/server/questions.mjs';
import { getTodayState, markDone, drawExtra, getReviewData, submitFeedback } from '../app/server/study.mjs';
import { runHealthCheck } from '../app/server/health.mjs';
import { listBackups, restoreBackup, makeBackup } from '../app/server/backups.mjs';
import { getReportOffer, generateReport, listReports, dismissReportPrompt, getReport } from '../app/server/reports.mjs';
import { subjectDbPath, withDb, tx, readSubjectMeta, writeSubjectMeta } from '../app/server/db.mjs';
import { buildSnapshot } from '../app/server/reports.mjs';
import { computeNewTenths } from '../app/server/weights.mjs';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const BASE = path.resolve('tests', '.tmp-tests');
let seq = 0;
function freshRoot() {
  fs.mkdirSync(BASE, { recursive: true });
  const dir = path.join(BASE, `run-${process.pid}-${Date.now()}-${++seq}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function cleanup(root) { fs.rmSync(root, { recursive: true, force: true }); }
const TREE = '- 高等数学\n  - 极限\n    - 重要极限\n  - 一元函数微分学\n    - 导数定义\n    - 复合函数求导\n- 线性代数\n  - 矩阵\n    - 矩阵的逆\n';
const day = (y, m, d, h = 10) => new Date(y, m - 1, d, h, 0, 0);
function addQuestion(root, subjectId, { at, source, reason, main, weight = 50, category = 'x' }) {
  return createQuestion(root, subjectId, {
    source, errorReason: reason, mainCategory: main, auxTags: [], weightTenths: weight,
    images: [{ buffer: PNG }], now: at,
  });
}

test('full daily loop: same-day draw, complete, feedback, isolation, redraw on day 4', async () => {
  const root = freshRoot();
  try {
    const subject = createSubject(root, { name: '测试科目', treeText: TREE });
    updateSubject(root, subject.id, { daily_target: 1 });
    const D = day(2027, 1, 10);
    const q = addQuestion(root, subject.id, { at: day(2027, 1, 9), source: '来源 A', reason: '完全没思路', main: ['高等数学', '一元函数微分学', '导数定义'] });
    const sameDay = getTodayState(root, subject.id, { now: day(2027, 1, 9), randomU: () => 0.5 });
    assert.equal(sameDay.current, null, 'new upload is not drawn on upload day');
    const t0 = getTodayState(root, subject.id, { now: D, randomU: () => 0.5 });
    assert.equal(t0.current.question.id, q.id);
    assert.equal(t0.progress.done, 0);
    assert.equal(t0.current.draw.eligibleCount, 1);
    assert.equal(t0.current.draw.probability, 1);
    assert.equal(t0.current.draw.algorithm, 'A-Res');

    const again = getTodayState(root, subject.id, { now: D, randomU: () => 0.5 });
    assert.equal(again.current.draw.id, t0.current.draw.id, 'same day returns the same current question');
    const done = markDone(root, subject.id, { drawId: t0.current.draw.id, now: D });
    assert.equal(done.doneCount, 1);
    assert.equal(done.completion.wasExtra, false);
    const afterDone = getTodayState(root, subject.id, { now: D, randomU: () => 0.5 });
    assert.equal(afterDone.completed, true);
    assert.equal(afterDone.current, null);
    assert.equal(afterDone.pendingFeedbackCount, 1);

    const fb = await submitFeedback(root, subject.id, { items: [{ completionId: done.completion.id, state: 'easy', note: '' }], now: D });
    assert.equal(fb.aiStatus, 'not_configured');
    assert.equal(fb.items[0].oldWeightTenths, 50);
    assert.equal(fb.items[0].newWeightTenths, 43, '5.0 × 0.85 = 4.25 -> 4.3');
    assert.equal(fb.items[0].factorHundredths, 100);
    const afterFb = getTodayState(root, subject.id, { now: D, randomU: () => 0.5 });
    assert.equal(afterFb.pendingFeedbackCount, 0);
    assert.equal(afterFb.completed, true);
    const detail = getQuestionDetail(root, subject.id, q.id, { now: D });
    assert.equal(detail.weightTenths, 43);
    assert.equal(detail.weightEvents[0].newTenths, 43);
    assert.ok(detail.weightEvents[0].reason.includes('反馈'));
    assert.equal(detail.undoable, true);
    const undone = undoWeight(root, subject.id, q.id, { now: D });
    assert.equal(undone.weightTenths, 50);
    assert.equal(undone.weightEvents[0].kind, 'undo');
    assert.equal(undone.undoable, false);
    assert.throws(() => undoWeight(root, subject.id, q.id, { now: D }), (e) => e.code === 'UNDO_UNAVAILABLE');

    for (const d of [11, 12, 13]) {
      const t = getTodayState(root, subject.id, { now: day(2027, 1, d), randomU: () => 0.5 });
      assert.equal(t.noEligible, true, `day +${d - 10} still isolated`);
      assert.equal(t.current, null);
    }
    const d4 = getTodayState(root, subject.id, { now: day(2027, 1, 14), randomU: () => 0.5 });
    assert.equal(d4.current.question.id, q.id, 'completed Jan 10, earliest redraw Jan 14');
    assert.equal(d4.current.draw.eligibleCount, 1);
  } finally { cleanup(root); }
});

test('extra question after target, progress and pending-feedback batch', async () => {
  const root = freshRoot();
  try {
    const subject = createSubject(root, { name: '加练测试', treeText: TREE });
    updateSubject(root, subject.id, { daily_target: 2 });
    const D = day(2027, 2, 10);
    const q1 = addQuestion(root, subject.id, { at: day(2027, 2, 9), source: 'Q1', reason: '粗心', main: ['高等数学', '一元函数微分学', '复合函数求导'] });
    const q2 = addQuestion(root, subject.id, { at: day(2027, 2, 9), source: 'Q2', reason: '概念不清', main: ['线性代数', '矩阵', '矩阵的逆'] });
    const q3 = addQuestion(root, subject.id, { at: day(2027, 2, 9), source: 'Q3', reason: '半会半不会', main: ['高等数学', '极限', '重要极限'] });
    const t1 = getTodayState(root, subject.id, { now: D, randomU: () => 0.5 });
    assert.ok([q1.id, q2.id, q3.id].includes(t1.current.question.id));
    const done1 = markDone(root, subject.id, { drawId: t1.current.draw.id, now: D });
    // Skip feedback, fetch today again (still below target): next eligible is auto-drawn and the skipped completion stays pending.
    const t2 = getTodayState(root, subject.id, { now: D, randomU: () => 0.5 });
    assert.equal(t2.current.question.id === t1.current.question.id, false);
    assert.equal(t2.pendingFeedbackCount, 1);
    const done2 = markDone(root, subject.id, { drawId: t2.current.draw.id, now: D });
    const review = getReviewData(root, subject.id, { now: D });
    assert.equal(review.pending.length, 2);
    assert.equal(review.todayItems.length, 2);
    const result = await submitFeedback(root, subject.id, {
      items: [
        { completionId: done1.completion.id, state: 'ok', note: '' },
        { completionId: done2.completion.id, state: 'hint', note: '看了提示' },
      ],
      skipAi: true,
      now: D,
    });
    assert.equal(result.aiStatus, 'skipped');
    assert.equal(result.items.length, 2);
    const fbByCompletion = new Map(result.items.map((i) => [i.completionId, i]));
    assert.equal(fbByCompletion.get(done1.completion.id).newWeightTenths, 48);
    assert.equal(fbByCompletion.get(done2.completion.id).newWeightTenths, 55);
    const t3 = getTodayState(root, subject.id, { now: D, randomU: () => 0.5 });
    assert.equal(t3.completed, true);
    assert.equal(t3.current, null);
    assert.equal(t3.pendingFeedbackCount, 0);
    assert.equal(t3.progress.done, 2);
    const ex = drawExtra(root, subject.id, { now: D, randomU: () => 0.5 });
    assert.equal(ex.drawn, true, 'the third question is eligible as extra');
    const exState = getTodayState(root, subject.id, { now: D, randomU: () => 0.5 });
    assert.equal(exState.current.extra, true);
    const extraOldTenths = exState.current.question.weightTenths;
    const done3 = markDone(root, subject.id, { drawId: exState.current.draw.id, now: D });
    assert.equal(done3.completion.wasExtra, true);
    assert.equal(done3.doneCount, 3);
    const fb3 = await submitFeedback(root, subject.id, { items: [{ completionId: done3.completion.id, state: 'lost', note: '' }], now: D });
    assert.equal(fb3.items[0].newWeightTenths, computeNewTenths(extraOldTenths, 'lost', 100), 'the extra completion uses the question current weight');
  } finally { cleanup(root); }
});

test('tree append-only once questions exist; rename, daily target and delete recoverability', () => {
  const root = freshRoot();
  try {
    const subject = createSubject(root, { name: '原名', treeText: TREE });
    updateSubject(root, subject.id, { name: '改名后', daily_target: 7 });
    assert.equal(getSubject(root, subject.id).name, '改名后');
    assert.equal(getSubject(root, subject.id).daily_target, 7);
    assert.equal(fs.existsSync(path.join(root, 'data', 'subjects', subject.id, 'meta.json')), true);
    importTree(root, subject.id, TREE.replace('- 矩阵的逆\n', '- 矩阵的逆\n    - 新节点\n'));
    assert.equal(getTree(root, subject.id).nodes.some((n) => n.name === '新节点'), true);
    // Add a question, then only append is allowed.
    const at = day(2027, 3, 1);
    const q = addQuestion(root, subject.id, { at, source: 'S', reason: 'R', main: ['高等数学', '极限', '重要极限'] });
    assert.ok(q.id);
    assert.throws(() => importTree(root, subject.id, TREE.replace('  - 极限\n    - 重要极限\n', '  - 极限\n')), (e) => e.code === 'TREE_APPEND_ONLY');
    const currentTree = getTree(root, subject.id);
    assert.doesNotThrow(() => importTree(root, subject.id, `${currentTree.markdown}- 新根\n`));
    assert.equal(readSubjectMeta(root, subject.id).name, '改名后');
    const deleted = deleteSubject(root, subject.id, '改名后');
    assert.equal(listSubjects(root).length, 0);
    assert.equal(fs.existsSync(path.join(root, deleted.movedTo, 'wrongbook.db')), true);
    assert.throws(() => deleteSubject(root, subject.id, '改名后'), (e) => e.code === 'SUBJECT_NOT_FOUND');
    assert.throws(() => createSubject(root, { name: '  ', treeText: TREE }), (e) => e.code === 'SUBJECT_NAME_INVALID');
  } finally { cleanup(root); }
});

test('question edit, image recycle, delete and health check', () => {
  const root = freshRoot();
  try {
    const subject = createSubject(root, { name: '编辑测试', treeText: TREE });
    const at = day(2027, 4, 1);
    const q = addQuestion(root, subject.id, { at, source: '原始来源', reason: '原始错因', main: ['高等数学', '极限', '重要极限'], weight: 50 });
    const edited = updateQuestion(root, subject.id, q.id, {
      source: '新来源', errorReason: '新错因', mainCategory: ['线性代数', '矩阵', '矩阵的逆'], auxTags: [['高等数学', '极限', '重要极限']], weightTenths: 68,
    }, { now: at });
    assert.equal(edited.source, '新来源');
    assert.equal(edited.mainCategory.join('/'), '线性代数/矩阵/矩阵的逆');
    assert.equal(edited.auxTags.length, 1);
    assert.equal(edited.weightTenths, 68);
    assert.equal(edited.undoable, true);
    const added = addQuestionImages(root, subject.id, q.id, [{ buffer: PNG }]);
    assert.equal(added.images.length, 2);
    const firstImageId = added.images[0].id;
    const removed = deleteQuestionImage(root, subject.id, q.id, firstImageId);
    assert.equal(removed.images.length, 1);
    assert.equal(getRecycleInfo(root, subject.id).count, 1);
    // Deleting the last image is refused.
    assert.throws(() => deleteQuestionImage(root, subject.id, q.id, removed.images[0].id), (e) => e.code === 'LAST_IMAGE');
    // Delete question: records and images are recycled; old backup still finds image in recycle.
    const deleted = deleteQuestion(root, subject.id, q.id, { confirm: true });
    assert.equal(deleted.deleted, true);
    assert.equal(listQuestions(root, subject.id, { now: at }).total, 0);
    assert.equal(getRecycleInfo(root, subject.id).count, 2);
    assert.equal(getBackupCount(root, subject.id) > 0, true);
    const h = runHealthCheck(root, { now: at });
    assert.equal(h.ok, true);
    assert.equal(h.summary.warnings, 0);
    assert.throws(() => deleteQuestion(root, subject.id, q.id, { confirm: false }), (e) => e.code === 'DELETE_CONFIRM_REQUIRED' || e.code === 'QUESTION_NOT_FOUND');
  } finally { cleanup(root); }
});

function getBackupCount(root, id) { return listBackups(root, id).length; }

test('bank category filter includes descendants without matching sibling names', () => {
  const root = freshRoot();
  try {
    const subject = createSubject(root, {
      name: '分类筛选测试',
      treeText: '- 数学\n  - 概率_统计\n    - 正态分布\n  - 概率X统计\n    - 其他\n- 物理\n  - 概率_统计\n    - 正态分布\n',
    });
    const at = day(2027, 6, 1);
    addQuestion(root, subject.id, { at, source: 'A', reason: 'A', main: ['数学', '概率_统计', '正态分布'] });
    addQuestion(root, subject.id, { at, source: 'B', reason: 'B', main: ['数学', '概率X统计', '其他'] });
    addQuestion(root, subject.id, { at, source: 'C', reason: 'C', main: ['物理', '概率_统计', '正态分布'] });
    const sources = (main) => listQuestions(root, subject.id, {
      mainCategory: JSON.stringify(main), now: at,
    }).items.map((item) => item.source).sort();

    assert.equal(listQuestions(root, subject.id, { now: at }).total, 3);
    assert.deepEqual(sources(['数学', '概率_统计']), ['A'], 'a parent includes child categories but not a similarly named sibling');
    assert.deepEqual(sources(['数学', '概率_统计', '正态分布']), ['A']);
    assert.deepEqual(sources(['数学']), ['A', 'B']);
    assert.deepEqual(sources(['数学', '概率X统计']), ['B']);
    assert.deepEqual(sources(['物理', '概率_统计']), ['C'], 'equal child names under another root stay under that root');
  } finally { cleanup(root); }
});

test('database backup restore brings back deleted records; safety backup is created', () => {
  const root = freshRoot();
  try {
    const subject = createSubject(root, { name: '备份测试', treeText: TREE });
    const at = day(2027, 5, 1);
    const q = addQuestion(root, subject.id, { at, source: '备份来源', reason: '备份错因', main: ['高等数学', '极限', '重要极限'] });
    makeBackup(root, subject.id, 'after_question');
    const before = listBackups(root, subject.id);
    const afterQuestion = before.find((b) => b.kind === 'after_question');
    assert.ok(afterQuestion);
    const backupFile = afterQuestion.fileName;
    deleteQuestion(root, subject.id, q.id, { confirm: true });
    assert.equal(listQuestions(root, subject.id, { now: at }).total, 0);
    const res = restoreBackup(root, subject.id, backupFile);
    assert.equal(res.restored, backupFile);
    assert.equal(listQuestions(root, subject.id, { now: at }).total, 1);
    assert.ok(listBackups(root, subject.id).some((b) => b.kind === 'pre_restore'));
    const healthAfterRestore = runHealthCheck(root, { now: at });
    assert.equal(healthAfterRestore.ok, true);
    assert.equal(healthAfterRestore.summary.warnings, 0, 'a restored question image living in _recycled is still referenced and is not an orphan');
    assert.throws(() => restoreBackup(root, subject.id, '../evil.db'), (e) => e.code === 'BACKUP_INVALID_NAME');
  } finally { cleanup(root); }
});

test('monthly report: snapshot definitions, catch-up prompt, one-time AI cache behavior', async () => {
  const root = freshRoot();
  try {
    const subject = createSubject(root, { name: '月报测试', treeText: TREE });
    const at = day(2026, 12, 1);
    const qs = [
      addQuestion(root, subject.id, { at, source: 'A', reason: 'A', main: ['高等数学', '极限', '重要极限'], weight: 57 }),
      addQuestion(root, subject.id, { at, source: 'B', reason: 'B', main: ['高等数学', '一元函数微分学', '导数定义'], weight: 63 }),
      addQuestion(root, subject.id, { at, source: 'C', reason: 'C', main: ['线性代数', '矩阵', '矩阵的逆'], weight: 80 }),
    ];
    withDb(subjectDbPath(root, subject.id), (db) => tx(db, () => {
      const insC = db.prepare('INSERT INTO completions(id,question_id,completed_date,completed_at,was_extra,target_at_completion) VALUES (?,?,?,?,?,?)');
      insC.run('c1', qs[0].id, '2026-12-01', '2026-12-01T04:00:00.000Z', 0, 5);
      insC.run('c2', qs[1].id, '2026-12-01', '2026-12-01T05:00:00.000Z', 0, 5);
      insC.run('c3', qs[0].id, '2026-12-02', '2026-12-02T04:00:00.000Z', 1, 5);
      insC.run('c4', qs[1].id, '2026-12-05', '2026-12-05T04:00:00.000Z', 0, 5);
      // Older feedbacks and one future feedback test the all-month history
      // without changing the December completion or mastery totals.
      insC.run('h1', qs[0].id, '2026-09-10', '2026-09-10T04:00:00.000Z', 0, 5);
      insC.run('h2', qs[1].id, '2026-11-05', '2026-11-05T04:00:00.000Z', 0, 5);
      insC.run('h3', qs[1].id, '2026-11-20', '2026-11-20T04:00:00.000Z', 0, 5);
      insC.run('h4', qs[2].id, '2027-01-05', '2027-01-05T04:00:00.000Z', 0, 5);
      const insF = db.prepare(`INSERT INTO feedbacks(id,completion_id,question_id,state,note,base_multiplier_hundredths,ai_factor_hundredths,ai_reason,old_weight_tenths,new_weight_tenths,feedback_date,submitted_at,weight_event_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      insF.run('f1', 'c1', qs[0].id, 'easy', '', 85, 100, null, 70, 60, '2026-12-01', '2026-12-01T05:00:00.000Z', null);
      insF.run('f2', 'c2', qs[1].id, 'lost', '', 125, 100, null, 50, 63, '2026-12-01', '2026-12-01T06:00:00.000Z', null);
      insF.run('f3', 'c3', qs[0].id, 'ok', '', 95, 100, null, 60, 57, '2026-12-16', '2026-12-16T06:00:00.000Z', null);
      insF.run('hf1', 'h1', qs[0].id, 'easy', '', 85, 100, null, 60, 50, '2026-09-10', '2026-09-10T05:00:00.000Z', null);
      insF.run('hf2', 'h2', qs[1].id, 'ok', '', 95, 100, null, 50, 45, '2026-11-05', '2026-11-05T05:00:00.000Z', null);
      insF.run('hf3', 'h3', qs[1].id, 'lost', '', 125, 100, null, 50, 60, '2026-11-20', '2026-11-20T05:00:00.000Z', null);
      insF.run('hf4', 'h4', qs[2].id, 'lost', '', 125, 100, null, 70, 90, '2027-01-05', '2027-01-05T05:00:00.000Z', null);
    }));
    let meta = getSubject(root, subject.id);
    meta.created_at = '2026-12-01T00:00:00.000Z';
    writeSubjectMeta(root, subject.id, meta);
    meta = getSubject(root, subject.id);
    const snap = buildSnapshot(root, meta, '2026-12', day(2026, 12, 31));
    assert.equal(snap.completion.total, 4);
    assert.equal(snap.completion.days, 3);
    assert.equal(snap.completion.extra, 1);
    assert.equal(snap.completion.longest_streak, 2);
    assert.equal(snap.completion.daily_completions.length, 31);
    assert.equal(snap.mastery.feedback_count, 3);
    assert.equal(snap.mastery.states.easy, 1);
    assert.equal(snap.mastery.states.ok, 1);
    assert.equal(snap.mastery.states.lost, 1);
    assert.equal(snap.mastery.states.hint, 0);
    // ( -10 +13 -3 ) / 3 / 10 = 0
    assert.equal(snap.mastery.avg_delta_weight, 0);
    assert.equal(snap.mastery.avg_old_weight, 6);
    assert.equal(snap.mastery.avg_new_weight, 6);
    assert.equal(snap.mastery.relative_change_pct, 0);
    assert.equal(snap.mastery.improved_count, 2, 'f1 and f3 lowered the weight (more familiar)');
    assert.equal(snap.mastery.worsened_count, 1, 'f2 raised the weight (needs more attention)');
    assert.equal(snap.mastery.unchanged_count, 0);
    assert.equal(snap.mastery.first_half.count, 2);
    assert.equal(snap.mastery.first_half.avg_delta_weight, 0.15);
    assert.equal(snap.mastery.second_half.count, 1);
    assert.equal(snap.mastery.second_half.avg_delta_weight, -0.3);
    assert.deepEqual(snap.mastery.monthly.map((m) => m.month), ['2026-09', '2026-11', '2026-12'], 'monthly history is sorted, keeps gaps out, and stops at the report month');
    const sep = snap.mastery.monthly[0];
    assert.equal(sep.feedback_count, 1);
    assert.equal(sep.avg_delta_weight, -1, 'weight fell from 6.0 to 5.0');
    assert.equal(sep.avg_old_weight, 6);
    assert.equal(sep.avg_new_weight, 5);
    assert.equal(sep.relative_change_pct, -16.7);
    assert.equal(sep.improved_count, 1);
    const nov = snap.mastery.monthly[1];
    assert.equal(nov.feedback_count, 2);
    assert.equal(nov.avg_delta_weight, 0.25, '(-0.5 + 1.0) / 2 = 0.25');
    assert.equal(nov.avg_old_weight, 5);
    assert.equal(nov.avg_new_weight, 5.25);
    assert.equal(nov.relative_change_pct, 5);
    assert.equal(nov.improved_count, 1);
    assert.equal(nov.worsened_count, 1);
    assert.equal(nov.unchanged_count, 0);
    assert.equal(snap.mastery.monthly.at(-1).month, '2026-12');
    assert.equal(snap.mastery.monthly.at(-1).feedback_count, 3);
    assert.ok(snap.mastery.monthly.every((m) => m.month <= '2026-12'), 'future feedback never enters an older month snapshot');
    assert.equal(snap.knowledge.length, 3);
    assert.equal(snap.weakest.category_label, '线性代数 / 矩阵 / 矩阵的逆');

    const lastDayNow = day(2026, 12, 31);
    // Before generation, it offers the current report on the last day.
    const offer = getReportOffer(root, meta, '2026-12-31');
    assert.equal(offer.month, '2026-12');
    assert.equal(offer.mode, 'prompt');
    assert.equal(offer.isCurrent, true);
    // Preview data is now generated with no AI key -> saved local stats; must not call AI.
    const report = await generateReport(root, subject.id, '2026-12', { skipAi: true, now: lastDayNow });
    assert.equal(report.aiStatus, 'skipped');
    assert.equal(report.snapshot.completion.total, 4);
    assert.deepEqual(report.snapshot.mastery.monthly.map((m) => m.month), ['2026-09', '2026-11', '2026-12'], 'the saved report snapshot carries the monthly history');
    assert.equal(report.aiSummary, null);
    assert.equal(getReportOffer(root, getSubject(root, subject.id), '2026-12-31'), null);
    assert.equal(listReports(root, subject.id).length, 1);
    // Second generate returns cached record (same generation timestamp) and does not re-call anything.
    const cached = await generateReport(root, subject.id, '2026-12', { skipAi: true, now: day(2026, 12, 31, 15) });
    assert.equal(cached.generatedAt, report.generatedAt);
    // A later feedback must not change any older saved report (including its
    // month-by-month history). The chart is a generation-time snapshot.
    withDb(subjectDbPath(root, subject.id), (db) => tx(db, () => {
      db.prepare('INSERT INTO completions(id,question_id,completed_date,completed_at,was_extra,target_at_completion) VALUES (?,?,?,?,?,?)')
        .run('h5', qs[2].id, '2027-02-10', '2027-02-10T04:00:00.000Z', 0, 5);
      db.prepare(`INSERT INTO feedbacks(id,completion_id,question_id,state,note,base_multiplier_hundredths,ai_factor_hundredths,ai_reason,old_weight_tenths,new_weight_tenths,feedback_date,submitted_at,weight_event_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run('hf5', 'h5', qs[2].id, 'lost', '', 125, 100, null, 90, 110, '2027-02-10', '2027-02-10T05:00:00.000Z', null);
    }));
    const frozen = getReport(root, subject.id, '2026-12');
    assert.deepEqual(frozen.snapshot.mastery.monthly.map((m) => m.month), ['2026-09', '2026-11', '2026-12'], 'later feedback does not extend an old report trend');
    assert.equal(frozen.generatedAt, report.generatedAt);
    // Reports only allowed at the right times / previous month catch-up.
    await assert.rejects(() => generateReport(root, subject.id, '2026-11', { skipAi: true, now: day(2026, 12, 31) }), (e) => e.code === 'REPORT_NOT_AVAILABLE');
    assert.throws(() => dismissReportPrompt(root, subject.id, 'bad-month'), (e) => e.code === 'REPORT_MONTH_INVALID');
  } finally { cleanup(root); }
});

test('report catch-up offer appears once and dismissal leaves a subtle entry', () => {
  const root = freshRoot();
  try {
    const subject = createSubject(root, { name: '补问测试', treeText: TREE });
    let meta = getSubject(root, subject.id);
    meta.created_at = '2026-11-01T00:00:00.000Z';
    writeSubjectMeta(root, subject.id, meta);
    meta = getSubject(root, subject.id);
    const first = getReportOffer(root, meta, '2027-01-01');
    assert.equal(first.month, '2026-12');
    assert.equal(first.mode, 'prompt');
    assert.equal(first.catchup, true);
    const second = getReportOffer(root, getSubject(root, subject.id), '2027-01-01');
    assert.equal(second.mode, 'subtle');
    dismissReportPrompt(root, subject.id, '2026-12');
    const third = getReportOffer(root, getSubject(root, subject.id), '2027-01-01');
    assert.equal(third.mode, 'subtle');
    // A subject created this month has no prior-month report to ask for.
    const fresh = createSubject(root, { name: '新科目', treeText: TREE });
    assert.equal(getReportOffer(root, getSubject(root, fresh.id), '2027-01-01'), null);
  } finally { cleanup(root); }
});
