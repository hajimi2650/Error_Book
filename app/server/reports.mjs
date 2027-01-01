import {
  daysOfMonth, isLastDayOfMonth, localDateKey, localMonthKey, monthLabel, monthKeyOf,
  previousMonthKey, nowIso, AppError, daysBetweenKeys,
} from './util.mjs';
import {
  subjectDbPath, withDb, tx, readSubjectMeta, writeSubjectMeta, queryOne,
} from './db.mjs';
import { getSubject, setReportPromptState, subjectCreatedMonth } from './subjects.mjs';
import { loadSettings, readApiKey } from './settings.mjs';
import { callMonthlySummary, costStatus } from './ai.mjs';
import { stateLabel, STATE_ORDER } from './weights.mjs';
import { makeBackup } from './backups.mjs';

const inFlight = new Map();

async function withLock(key, fn) {
  if (inFlight.has(key)) return inFlight.get(key);
  const p = (async () => fn())().finally(() => { inFlight.delete(key); });
  inFlight.set(key, p);
  return p;
}

function monthKeyValid(month) { return typeof month === 'string' && /^\d{4}-\d{2}$/.test(month); }

function reportRow(root, subjectId, month) {
  return withDb(subjectDbPath(root, subjectId), (db) => db.prepare('SELECT * FROM reports WHERE month = ?').get(month) || null);
}

export function publicReport(row) {
  if (!row) return null;
  let snapshot = null;
  try { snapshot = JSON.parse(row.snapshot_json); } catch { snapshot = null; }
  return {
    month: row.month,
    generatedAt: row.generated_at,
    snapshot,
    aiSummary: row.ai_summary || null,
    aiStatus: row.ai_status,
    aiError: row.ai_error || null,
  };
}

/**
 * What report should Today offer right now?
 * Last day of month: current month (prompt until dismissed, then subtle entry).
 * Otherwise: last month if never generated and subject existed then (prompt first time, then subtle).
 */
export function getReportOffer(root, subjectMeta, today) {
  const subject = subjectMeta || null;
  if (!subject) return null;
  const cur = monthKeyOf(today);
  const prev = previousMonthKey(cur);
  const dbPath = subjectDbPath(root, subject.id);
  const curExists = Boolean(reportRow(root, subject.id, cur));
  const prevExists = reportRow(root, subject.id, prev) ? true : false;
  const prompts = subject.report_prompts || {};

  if (isLastDayOfMonth(today) && !curExists) {
    const st = prompts[cur] || {};
    return {
      month: cur,
      mode: st.dismissed ? 'subtle' : 'prompt',
      isCurrent: true,
      catchup: false,
      monthLabel: monthLabel(cur),
      title: '本月报告',
    };
  }

  if (!prevExists && subjectCreatedMonth(subject) <= prev) {
    const st = prompts[prev] || {};
    if (!st.catchup_seen) {
      setReportPromptState(root, subject.id, prev, { catchup_seen: true });
      return {
        month: prev,
        mode: 'prompt',
        isCurrent: false,
        catchup: true,
        monthLabel: monthLabel(prev),
        title: '上月报告',
      };
    }
    return {
      month: prev,
      mode: 'subtle',
      isCurrent: false,
      catchup: true,
      monthLabel: monthLabel(prev),
      title: '上月报告',
    };
  }
  return null;
}

export function dismissReportPrompt(root, subjectId, month) {
  if (!monthKeyValid(month)) throw new AppError('REPORT_MONTH_INVALID', '月份格式不对。');
  getSubject(root, subjectId);
  const today = localDateKey();
  const cur = monthKeyOf(today);
  const nowOffered = isLastDayOfMonth(today) ? cur : null;
  const prev = previousMonthKey(cur);
  // Allow dismissal for the currently offered month or last month only.
  if (month !== prev && month !== nowOffered) {
    throw new AppError('REPORT_MONTH_INVALID', '这个月份现在不能操作。');
  }
  setReportPromptState(root, subjectId, month, { dismissed: true, catchup_seen: true });
  return { ok: true, month };
}

function round(n, digits = 3) {
  if (!Number.isFinite(n)) return null;
  const p = 10 ** digits;
  return Math.round(n * p) / p;
}

export function buildSnapshot(root, subject, month, now = new Date()) {
  const dbPath = subjectDbPath(root, subject.id);
  const cdb = withDb(dbPath, (db) => {
    const completions = db.prepare("SELECT completed_date, was_extra FROM completions WHERE completed_date LIKE ?").all(`${month}-%`);
    const feedbacks = db.prepare("SELECT state, old_weight_tenths, new_weight_tenths, feedback_date FROM feedbacks WHERE feedback_date LIKE ?").all(`${month}-%`);
    // Monthly mastery history is always recomputed from feedback records, not
    // from whether an earlier monthly report happened to be generated.
    const monthlyFeedbacks = db.prepare('SELECT old_weight_tenths, new_weight_tenths, feedback_date FROM feedbacks WHERE feedback_date <= ? ORDER BY feedback_date').all(`${month}-31`);
    const questions = db.prepare('SELECT main_category, weight_tenths FROM questions').all();
    return { completions, feedbacks, monthlyFeedbacks, questions };
  });
  const days = daysOfMonth(month);
  const counts = new Map(days.map((d) => [d, 0]));
  let extra = 0;
  for (const c of cdb.completions) {
    if (counts.has(c.completed_date)) counts.set(c.completed_date, counts.get(c.completed_date) + 1);
    if (c.was_extra) extra += 1;
  }
  const dailyCompletions = days.map((d) => ({ date: d, count: counts.get(d) || 0 }));
  const activeDays = days.filter((d) => (counts.get(d) || 0) > 0);
  let longestStreak = 0;
  let current = 0;
  for (let i = 0; i < activeDays.length; i += 1) {
    if (i === 0 || daysBetweenKeys(activeDays[i - 1], activeDays[i]) === 1) current += 1;
    else current = 1;
    if (current > longestStreak) longestStreak = current;
  }

  const states = Object.fromEntries(STATE_ORDER.map((k) => [k, 0]));
  const dailyFeedback = new Map();
  let deltaSum = 0;
  let oldSum = 0;
  let newSum = 0;
  let feedbackCount = 0;
  let improvedCount = 0;
  let worsenedCount = 0;
  let unchangedCount = 0;
  const halves = {
    first: { count: 0, sum: 0 },
    second: { count: 0, sum: 0 },
  };
  for (const f of cdb.feedbacks) {
    if (states[f.state] !== undefined) states[f.state] += 1;
    const delta = f.new_weight_tenths - f.old_weight_tenths;
    oldSum += f.old_weight_tenths;
    newSum += f.new_weight_tenths;
    if (delta < 0) improvedCount += 1;
    else if (delta > 0) worsenedCount += 1;
    else unchangedCount += 1;
    deltaSum += delta;
    feedbackCount += 1;
    const day = f.feedback_date.slice(8, 10) ? Number(f.feedback_date.slice(8, 10)) : 0;
    const half = day <= 15 ? halves.first : halves.second;
    half.count += 1;
    half.sum += delta;
    const d = dailyFeedback.get(f.feedback_date) || { date: f.feedback_date, count: 0, sum: 0 };
    d.count += 1;
    d.sum += delta;
    dailyFeedback.set(f.feedback_date, d);
  }
  const deltaAvgWeight = (sum, count) => (count ? round((sum / count) / 10, 3) : null);
  const feedbackTrend = [...dailyFeedback.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((d) => ({ date: d.date, count: d.count, avg_delta_weight: deltaAvgWeight(d.sum, d.count) }));
  const monthlyBuckets = new Map();
  for (const f of cdb.monthlyFeedbacks) {
    const key = String(f.feedback_date || '').slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(key) || key > month) continue;
    const delta = f.new_weight_tenths - f.old_weight_tenths;
    const b = monthlyBuckets.get(key) || {
      count: 0, deltaSum: 0, oldSum: 0, newSum: 0,
      improved: 0, worsened: 0, unchanged: 0,
    };
    b.count += 1;
    b.deltaSum += delta;
    b.oldSum += f.old_weight_tenths;
    b.newSum += f.new_weight_tenths;
    if (delta < 0) b.improved += 1;
    else if (delta > 0) b.worsened += 1;
    else b.unchanged += 1;
    monthlyBuckets.set(key, b);
  }
  const monthly = [...monthlyBuckets.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, b]) => ({
    month: key,
    feedback_count: b.count,
    avg_old_weight: round((b.oldSum / b.count) / 10, 2),
    avg_new_weight: round((b.newSum / b.count) / 10, 2),
    avg_delta_weight: deltaAvgWeight(b.deltaSum, b.count),
    relative_change_pct: b.oldSum > 0 ? round(((b.newSum - b.oldSum) / b.oldSum) * 100, 1) : null,
    improved_count: b.improved,
    worsened_count: b.worsened,
    unchanged_count: b.unchanged,
  }));

  const groups = new Map();
  for (const q of cdb.questions) {
    let path;
    try { path = JSON.parse(q.main_category); } catch { path = [String(q.main_category)]; }
    const key = JSON.stringify(path);
    const g = groups.get(key) || { category: path, category_label: path.join(' / '), question_count: 0, weight_sum: 0 };
    g.question_count += 1;
    g.weight_sum += q.weight_tenths;
    groups.set(key, g);
  }
  const knowledge = [...groups.values()].map((g) => ({
    category: g.category,
    category_label: g.category_label,
    question_count: g.question_count,
    avg_weight: round((g.weight_sum / g.question_count) / 10, 2),
  })).sort((a, b) => a.category_label.localeCompare(b.category_label, 'zh'));
  let weakest = null;
  for (const k of knowledge) {
    if (!weakest || k.avg_weight > weakest.avg_weight || (k.avg_weight === weakest.avg_weight && k.question_count > weakest.question_count)) weakest = k;
  }

  return {
    month,
    month_label: monthLabel(month),
    subject_name: subject.name,
    generated_at: now.toISOString(),
    daily_target: subject.daily_target,
    completion: {
      days: activeDays.length,
      total: cdb.completions.length,
      extra,
      longest_streak: longestStreak,
      daily_completions: dailyCompletions,
    },
    mastery: {
      feedback_count: feedbackCount,
      avg_old_weight: feedbackCount ? round((oldSum / feedbackCount) / 10, 2) : null,
      avg_new_weight: feedbackCount ? round((newSum / feedbackCount) / 10, 2) : null,
      avg_delta_weight: feedbackCount ? round((deltaSum / feedbackCount) / 10, 3) : null,
      relative_change_pct: feedbackCount && oldSum > 0 ? round(((newSum - oldSum) / oldSum) * 100, 1) : null,
      improved_count: improvedCount,
      worsened_count: worsenedCount,
      unchanged_count: unchangedCount,
      states,
      first_half: { count: halves.first.count, avg_delta_weight: deltaAvgWeight(halves.first.sum, halves.first.count) },
      second_half: { count: halves.second.count, avg_delta_weight: deltaAvgWeight(halves.second.sum, halves.second.count) },
      daily: feedbackTrend,
      monthly,
    },
    knowledge,
    weakest: weakest ? { category: weakest.category, category_label: weakest.category_label, avg_weight: weakest.avg_weight } : null,
  };
}

function allowedReportMonth(subject, month, today) {
  const cur = monthKeyOf(today);
  const prev = previousMonthKey(cur);
  if (month === cur && isLastDayOfMonth(today)) return true;
  if (month === prev && subjectCreatedMonth(subject) <= prev) return true;
  return false;
}

export async function generateReport(root, subjectId, month, { confirmOverLimit = false, skipAi = false, now = new Date() } = {}) {
  if (!monthKeyValid(month)) throw new AppError('REPORT_MONTH_INVALID', '月份格式不对。');
  const today = localDateKey(now);
  const subject = getSubject(root, subjectId);
  if (!allowedReportMonth(subject, month, today)) {
    throw new AppError('REPORT_NOT_AVAILABLE', '当前日期不能生成这个月份的报告。月报只能在当月最后一天或补问上月时生成。');
  }
  const lockKey = `gen:${root}:${subjectId}:${month}`;
  return withLock(lockKey, async () => {
    const existing = reportRow(root, subjectId, month);
    if (existing) return publicReport(existing);
    const snapshot = buildSnapshot(root, subject, month, now);
    let aiResult;
    if (skipAi) {
      aiResult = { status: 'skipped', summary: null, error: '本次选择不调用 AI，只保存本地统计。' };
    } else {
      const settings = loadSettings(root);
      aiResult = await callMonthlySummary(root, settings, snapshot, { confirmOverLimit, subjectId, now });
    }
    // It is possible another local request wrote the report while the AI call was in flight; never overwrite a successful one.
    const again = reportRow(root, subjectId, month);
    if (again) return publicReport(again);
    makeBackup(root, subjectId, 'report_generate');
    const generatedAt = now.toISOString();
    withDb(subjectDbPath(root, subjectId), (db) => {
      tx(db, () => {
        db.prepare(`INSERT INTO reports(month, generated_at, snapshot_json, ai_summary, ai_status, ai_error)
                    VALUES (?, ?, ?, ?, ?, ?)`).run(
          month, generatedAt, JSON.stringify(snapshot), aiResult.summary || null, aiResult.status, aiResult.error || null,
        );
      });
    });
    return publicReport(reportRow(root, subjectId, month));
  });
}

export async function retryReportAi(root, subjectId, month, { confirmOverLimit = false, now = new Date() } = {}) {
  if (!monthKeyValid(month)) throw new AppError('REPORT_MONTH_INVALID', '月份格式不对。');
  const lockKey = `retry:${root}:${subjectId}:${month}`;
  return withLock(lockKey, async () => {
    const row = reportRow(root, subjectId, month);
    if (!row) throw new AppError('REPORT_NOT_FOUND', '这份月报还没生成，不能重试 AI。', 404);
    if (row.ai_status === 'ok') return publicReport(row); // cached: never charge again
    const settings = loadSettings(root);
    const snapshot = JSON.parse(row.snapshot_json);
    const aiResult = await callMonthlySummary(root, settings, snapshot, { confirmOverLimit, subjectId, now });
    if (aiResult.status === 'not_configured') {
      throw new AppError('AI_NOT_CONFIGURED', '还没有配置模型 API 密钥，请先到设置里填写。', 400);
    }
    makeBackup(root, subjectId, 'report_retry_ai');
    withDb(subjectDbPath(root, subjectId), (db) => {
      tx(db, () => {
        db.prepare('UPDATE reports SET ai_summary = ?, ai_status = ?, ai_error = ? WHERE month = ?')
          .run(aiResult.summary || null, aiResult.status, aiResult.error || null, month);
      });
    });
    return publicReport(reportRow(root, subjectId, month));
  });
}

export function listReports(root, subjectId) {
  const rows = withDb(subjectDbPath(root, subjectId), (db) => db.prepare('SELECT month, generated_at, ai_status, ai_summary FROM reports ORDER BY month DESC').all());
  return rows.map((r) => ({ month: r.month, monthLabel: monthLabel(r.month), generatedAt: r.generated_at, aiStatus: r.ai_status, hasAi: Boolean(r.ai_summary) }));
}

export function getReport(root, subjectId, month) {
  if (!monthKeyValid(month)) throw new AppError('REPORT_MONTH_INVALID', '月份格式不对。');
  const row = reportRow(root, subjectId, month);
  if (!row) throw new AppError('REPORT_NOT_FOUND', '找不到这份月报。', 404);
  return publicReport(row);
}

export function reportGenerationAvailability(root, subjectId, now = new Date()) {
  const subject = getSubject(root, subjectId);
  return { today: localDateKey(now), ...costStatus(root, { now, settings: loadSettings(root) }), offer: getReportOffer(root, subject, localDateKey(now)) };
}
