import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  createSubject, updateSubject, getSubject, normalizeMeta,
} from '../app/server/subjects.mjs';
import { createQuestion, getQuestionDetail, listQuestions } from '../app/server/questions.mjs';
import { getTodayState, markDone, submitFeedback } from '../app/server/study.mjs';
import { isEligible, availabilityFor, isolationThresholdDays } from '../app/server/drawing.mjs';
import { subjectDbPath, withDb, readSubjectMeta, writeSubjectMeta } from '../app/server/db.mjs';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const BASE = path.resolve('tests', '.tmp-isolation-tests');
const TREE = '- 微积分\n  - 导数\n    - 复合函数求导\n- 线性代数\n  - 矩阵\n    - 矩阵的逆\n';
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
    source, errorReason: '隔离期测试', mainCategory: ['微积分', '导数', '复合函数求导'], auxTags: [],
    weightTenths: 50, images: [{ buffer: PNG }], now: at,
  });
}

test('isolation setting maps to eligibility threshold and availability', () => {
  const today = '2027-01-01';
  const q = { upload_date: '2026-12-31' };
  assert.equal(isolationThresholdDays(0), 1);
  assert.equal(isolationThresholdDays(3), 4);
  assert.equal(isolationThresholdDays(30), 31);

  // N = 0 still excludes the completion day, but allows the next calendar day.
  assert.equal(isEligible(q, today, today, 0), false);
  assert.equal(isEligible(q, today, '2027-01-02', 0), true);
  // Default N = 3: date difference 4 is eligible, 3 is not.
  assert.equal(isEligible(q, '2026-12-28', today, 3), true);
  assert.equal(isEligible(q, '2026-12-29', today, 3), false);
  // N = 4 needs a difference of 5.
  assert.equal(isEligible(q, '2026-12-28', today, 4), false);
  assert.equal(isEligible(q, '2026-12-27', today, 4), true);
  // N = 5 needs a difference of 6.
  assert.equal(isEligible(q, '2026-12-28', today, 5), false);
  assert.equal(isEligible(q, '2026-12-26', today, 5), true);
  // New uploads remain unavailable on upload day regardless of the setting.
  assert.equal(isEligible({ upload_date: today }, null, today, 0), false);

  const zeroToday = availabilityFor(q, today, today, 0);
  assert.equal(zeroToday.label, '隔离中');
  assert.equal(zeroToday.availableDate, '2027-01-02');
  assert.equal(zeroToday.daysLeft, 1);
  assert.equal(availabilityFor(q, today, '2027-01-02', 0).label, '可抽');

  const seven = availabilityFor(q, '2026-12-30', today, 7);
  assert.equal(seven.key, 'isolated');
  assert.equal(seven.availableDate, '2027-01-07');
  assert.equal(seven.daysLeft, 6);

  const thirty = availabilityFor(q, '2026-12-30', today, 30);
  assert.equal(thirty.availableDate, '2027-01-30');
  assert.equal(thirty.daysLeft, 29);

  // Invalid values are normalized to the safe default when reading old/corrupt meta.
  assert.equal(normalizeMeta({ id: 'sub_x', name: '旧科目', created_at: new Date().toISOString(), daily_target: 5 }).isolation_days, 3);
  assert.equal(normalizeMeta({ id: 'sub_x', name: '坏值', isolation_days: 31 }).isolation_days, 3);
  assert.equal(normalizeMeta({ id: 'sub_x', name: '小数', isolation_days: 2.5 }).isolation_days, 3);
  assert.equal(normalizeMeta({ id: 'sub_x', name: '边界', isolation_days: 0 }).isolation_days, 0);
  assert.equal(normalizeMeta({ id: 'sub_x', name: '边界', isolation_days: 30 }).isolation_days, 30);
});

test('subject isolation setting persists, validates and defaults old metadata to 3 days', () => {
  const root = freshRoot();
  try {
    const subject = createSubject(root, { name: '隔离设置', treeText: TREE });
    assert.equal(subject.isolation_days, 3);
    assert.equal(getSubject(root, subject.id).isolation_days, 3);
    assert.equal(readSubjectMeta(root, subject.id).isolation_days, 3);

    for (const n of [0, 30, 7, 3]) {
      updateSubject(root, subject.id, { isolation_days: n });
      assert.equal(getSubject(root, subject.id).isolation_days, n);
    }
    updateSubject(root, subject.id, { isolation_days: 30 });
    for (const bad of [-1, 31, 1.5, '', '   ', null, true, 'abc', undefined]) {
      assert.throws(
        () => updateSubject(root, subject.id, { isolation_days: bad }),
        (err) => err.code === 'ISOLATION_DAYS_INVALID',
        `must reject ${JSON.stringify(bad)}`,
      );
    }
    assert.equal(getSubject(root, subject.id).isolation_days, 30, 'failed updates must not change the saved value');

    updateSubject(root, subject.id, { name: '改名后', isolation_days: 7 });
    assert.equal(getSubject(root, subject.id).isolation_days, 7, 'renaming keeps the isolation setting');

    const oldMeta = readSubjectMeta(root, subject.id);
    delete oldMeta.isolation_days;
    writeSubjectMeta(root, subject.id, oldMeta);
    assert.equal(getSubject(root, subject.id).isolation_days, 3, 'legacy meta without the field uses the old 3-day rule');
  } finally { cleanup(root); }
});

test('repeated isolation changes update status only, never completion, draw or weight history', async () => {
  const root = freshRoot();
  try {
    const subject = createSubject(root, { name: '隔离状态', treeText: TREE });
    updateSubject(root, subject.id, { daily_target: 1 });
    const q = addQuestion(root, subject.id, { at: day(2027, 3, 1), source: '隔离状态测试' });
    const D = day(2027, 3, 2);
    const first = getTodayState(root, subject.id, { now: D, randomU: () => 0.5 });
    assert.equal(first.current.question.id, q.id);
    const done = markDone(root, subject.id, { drawId: first.current.draw.id, now: D });
    await submitFeedback(root, subject.id, {
      items: [{ completionId: done.completion.id, state: 'ok', note: '' }], skipAi: true, now: D,
    });

    const dbPath = subjectDbPath(root, subject.id);
    const history = () => withDb(dbPath, (db) => ({
      completions: db.prepare('SELECT COUNT(*) AS c FROM completions').get().c,
      draws: db.prepare('SELECT COUNT(*) AS c FROM daily_draws').get().c,
      weight: db.prepare('SELECT weight_tenths FROM questions WHERE id = ?').get(q.id).weight_tenths,
      lastCompleted: db.prepare('SELECT MAX(completed_date) AS d FROM completions WHERE question_id = ?').get(q.id).d,
    }));
    const baseline = history();

    const expectations = [
      { n: 0, now: day(2027, 3, 2), available: false, daysLeft: 1, availableDate: '2027-03-03' },
      { n: 0, now: day(2027, 3, 3), available: true },
      { n: 3, now: day(2027, 3, 5), available: false, daysLeft: 1, availableDate: '2027-03-06' },
      { n: 3, now: day(2027, 3, 6), available: true },
      { n: 7, now: day(2027, 3, 3), available: false, daysLeft: 7, availableDate: '2027-03-10' },
      { n: 30, now: day(2027, 3, 3), available: false, daysLeft: 30, availableDate: '2027-04-02' },
      { n: 0, now: day(2027, 3, 3), available: true },
      { n: 3, now: day(2027, 3, 3), available: false, daysLeft: 3, availableDate: '2027-03-06' },
    ];
    for (const exp of expectations) {
      updateSubject(root, subject.id, { isolation_days: exp.n });
      assert.equal(getSubject(root, subject.id).isolation_days, exp.n);
      const item = listQuestions(root, subject.id, { now: exp.now }).items[0];
      assert.equal(item.status.key, exp.available ? 'available' : 'isolated', `N=${exp.n} on ${exp.now.toISOString()}`);
      if (exp.available) {
        assert.equal(item.status.daysLeft, 0);
      } else {
        assert.equal(item.status.daysLeft, exp.daysLeft);
        assert.equal(item.status.availableDate, exp.availableDate);
      }
      const detail = getQuestionDetail(root, subject.id, q.id, { now: exp.now });
      assert.equal(detail.status.key, exp.available ? 'available' : 'isolated');
      assert.deepEqual(history(), baseline, 'changing the isolation setting must not touch historical rows');
    }

    // Simulate many saves in quick succession; the last value wins and nothing drifts.
    for (let i = 0; i < 120; i += 1) updateSubject(root, subject.id, { isolation_days: (i * 7) % 31 });
    updateSubject(root, subject.id, { isolation_days: 7 });
    assert.equal(getSubject(root, subject.id).isolation_days, 7);
    const afterRapid = listQuestions(root, subject.id, { now: day(2027, 3, 3) }).items[0].status;
    assert.equal(afterRapid.availableDate, '2027-03-10');
    assert.equal(afterRapid.daysLeft, 7);
    assert.deepEqual(history(), baseline);
  } finally { cleanup(root); }
});

test('changing isolation never replaces a pending draw; the next draw follows the new rule', () => {
  const root = freshRoot();
  try {
    const subject = createSubject(root, { name: '待抽保护', treeText: TREE });
    const D = day(2027, 1, 10);
    addQuestion(root, subject.id, { at: day(2027, 1, 9), source: '待抽 A' });
    addQuestion(root, subject.id, { at: day(2027, 1, 9), source: '待抽 B' });
    const first = getTodayState(root, subject.id, { now: D, randomU: () => 0.5 });
    assert.ok(first.current);
    const firstQuestion = first.current.question.id;
    const firstDraw = first.current.draw.id;

    // Frequent saves while a question is on screen must not redraw or hide it.
    for (const n of [0, 30, 3, 7, 0]) {
      updateSubject(root, subject.id, { isolation_days: n });
      const again = getTodayState(root, subject.id, { now: D, randomU: () => 0.9 });
      assert.equal(again.current.draw.id, firstDraw, `pending draw survives N=${n}`);
      assert.equal(again.current.question.id, firstQuestion);
    }

    const done1 = markDone(root, subject.id, { drawId: firstDraw, now: D });
    assert.equal(done1.doneCount, 1);
    const second = getTodayState(root, subject.id, { now: D, randomU: () => 0.5 });
    assert.ok(second.current);
    assert.notEqual(second.current.question.id, firstQuestion);
    assert.equal(second.current.draw.eligibleCount, 1, 'at N=0 the just-completed question is still unavailable today');
    const done2 = markDone(root, subject.id, { drawId: second.current.draw.id, now: D });
    assert.equal(done2.doneCount, 2);

    const sameDay = getTodayState(root, subject.id, { now: D, randomU: () => 0.5 });
    assert.equal(sameDay.current, null);
    assert.equal(sameDay.noEligible, true, 'N=0 must not cause a same-day redraw');

    const nextDay = getTodayState(root, subject.id, { now: day(2027, 1, 11), randomU: () => 0.5 });
    assert.ok(nextDay.current, 'N=0 makes completed questions eligible the next day');
    assert.ok([firstQuestion, second.current.question.id].includes(nextDay.current.question.id));
    assert.equal(nextDay.current.draw.eligibleCount, 2);
  } finally { cleanup(root); }
});
