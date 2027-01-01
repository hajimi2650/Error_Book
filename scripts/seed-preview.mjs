/**
 * DEV/TEST ONLY. Creates a self-contained demo root for previewing the UI.
 * The final deployed folder D:\错题系统 must NOT contain this demo data.
 *
 * Usage: node scripts/seed-preview.mjs <target-root> [--force]
 */
import fs from 'node:fs';
import path from 'node:path';
import { createSubject, getSubject, listSubjects } from '../app/server/subjects.mjs';
import { createQuestion, getQuestionDetail, listQuestions } from '../app/server/questions.mjs';
import { getTodayState, markDone, submitFeedback } from '../app/server/study.mjs';
import { readSubjectMeta, writeSubjectMeta, subjectDbPath, withDb } from '../app/server/db.mjs';
import { loadSettings, updateSettings, ensureRootLayout } from '../app/server/settings.mjs';
import { runHealthCheck } from '../app/server/health.mjs';

const root = path.resolve(process.argv[2] || 'tests/.preview-root');
const force = process.argv.includes('--force');
const existing = path.join(root, 'data', 'subjects');
if (!force && fs.existsSync(existing) && fs.readdirSync(existing).some((name) => !name.startsWith('.'))) {
  console.error(`Refusing to overwrite existing data in ${root}. Re-run with --force only if this is a disposable preview root.`);
  process.exit(1);
}
for (const sub of ['data', 'backups', 'exports', 'logs', '.import-tmp']) {
  fs.rmSync(path.join(root, sub), { recursive: true, force: true });
}
ensureRootLayout(root);
updateSettings(root, { theme: 'dark', last_subject_id: null, backup_keep: 30 });

const tree = `- 高等数学
  - 极限
    - 重要极限
    - 等价无穷小
  - 一元函数微分学
    - 导数定义
    - 复合函数求导
  - 一元函数积分学
    - 定积分计算
- 线性代数
  - 矩阵
    - 矩阵的逆
`;
const subject = createSubject(root, { name: '演示科目（预览用）', treeText: tree });
updateSettings(root, { last_subject_id: subject.id });
// Make the demo subject look like it was created last month so the "上月报告" catch-up prompt can be previewed.
let meta = readSubjectMeta(root, subject.id);
meta.created_at = '2026-12-01T00:00:00.000Z';
writeSubjectMeta(root, subject.id, meta);

const demo = [
  {
    file: 'demo-01.png', source: '张宇1000题 数二 P32 第5题', reason: '完全没思路，概念不清，求导公式也记错了。',
    main: ['高等数学', '一元函数微分学', '导数定义'], aux: [['高等数学', '极限', '重要极限']],
  },
  {
    file: 'demo-02.png', source: '李林880题 数二 P18 第2题', reason: '半会半不会，知道是重要极限，但凑不出形式。',
    main: ['高等数学', '极限', '重要极限'], aux: [],
  },
  {
    file: 'demo-03.png', source: '张宇1000题 数二 P41 第9题', reason: '复合函数求导时漏了内层导数，属于粗心计算失误。',
    main: ['高等数学', '一元函数微分学', '复合函数求导'], aux: [['高等数学', '一元函数微分学', '导数定义']],
  },
  {
    file: 'demo-04.png', source: '李林880题 数二 P63 第4题', reason: '矩阵求逆的公式记混了，伴随矩阵和行列式的顺序不确定。',
    main: ['线性代数', '矩阵', '矩阵的逆'], aux: [],
  },
  {
    file: 'demo-05.png', source: '汤家凤1800题 数二 P27 第6题', reason: '定积分基本计算没问题，只是最后代入上下限时算错了。',
    main: ['高等数学', '一元函数积分学', '定积分计算'], aux: [],
  },
  {
    file: 'demo-06.png', source: '【演示来源】错题本 第 6 题（示例链接 https://example.com/demo）', reason: '等价无穷小替换不熟，完全不会判断哪些项可以替换。',
    main: ['高等数学', '极限', '等价无穷小'], aux: [],
  },
];
const fixtureDir = path.resolve(import.meta.dirname, '..', 'tests', 'fixtures');
const dec1 = new Date(2026, 11, 1, 9, 0, 0);
const questions = [];
for (const item of demo) {
  const buffer = fs.readFileSync(path.join(fixtureDir, item.file));
  const q = createQuestion(root, subject.id, {
    source: item.source, errorReason: item.reason, mainCategory: item.main, auxTags: item.aux,
    weightTenths: 50, images: [{ buffer }], now: dec1,
  });
  questions.push(q);
}

// Deterministic pseudo-random generator so preview data is reproducible.
let seed = 20261201;
function randomU() {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return (seed + 1) / 4294967297;
}
const states = ['ok', 'hint', 'easy', 'lost', 'hint', 'ok'];
const notes = ['', '卡在第一步变形', '', '', '看了提示才想到拆项', ''];
const days = [1, 2, 5, 6, 9, 10, 13, 14, 17, 18, 21, 22, 25, 26];
let feedbackCount = 0;
for (const dayNum of days) {
  const now = new Date(2026, 11, dayNum, 10, 0, 0);
  for (let round = 0; round < 8; round += 1) {
    const t = getTodayState(root, subject.id, { now, randomU });
    if (!t.current) break;
    const done = markDone(root, subject.id, { drawId: t.current.draw.id, now });
    // Leave one completion on the last simulated day pending, so the preview shows how "待复盘" looks.
    if (dayNum === 26 && round === 0) continue;
    const state = states[(dayNum + round) % states.length];
    await submitFeedback(root, subject.id, {
      items: [{ completionId: done.completion.id, state, note: notes[(dayNum + round) % notes.length] }],
      now,
    });
    feedbackCount += 1;
  }
}

// Remove any accidental pending draw from simulated past days except completions intentionally awaiting feedback.
withDb(subjectDbPath(root, subject.id), (db) => {
  db.prepare("UPDATE daily_draws SET status = 'expired' WHERE status = 'pending'").run();
});

const health = runHealthCheck(root);
const qs = listQuestions(root, subject.id, { now: new Date() });
const info = listSubjects(root).find((s) => s.id === subject.id);
console.log(JSON.stringify({
  root, subject: info.name, subjectId: subject.id, tree: info.name,
  questions: qs.total,
  feedbacks: feedbackCount,
  pendingFeedback: requirePending(root, subject.id),
  allWeights: qs.items.map((q) => ({ source: q.source.slice(0, 18), weight: q.weight, category: q.mainCategory.join('/') })),
  health: health.summary,
  backupCount: fs.existsSync(path.join(root, 'backups', subject.id)) ? fs.readdirSync(path.join(root, 'backups', subject.id)).length : 0,
  createdMonth: info.created_at,
}, null, 2));

function requirePending(r, id) {
  return withDb(subjectDbPath(r, id), (db) => db.prepare('SELECT COUNT(*) AS c FROM completions c LEFT JOIN feedbacks f ON f.completion_id = c.id WHERE f.id IS NULL').get().c);
}
