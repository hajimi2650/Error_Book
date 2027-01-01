import { MAX_FEEDBACK_NOTE_LENGTH } from './config.mjs';
import {
  AppError, localDateKey, nowIso, newId, trimTo, formatWeight,
} from './util.mjs';
import {
  subjectDbPath, subjectImagesDir, withDb, tx,
} from './db.mjs';
import { getSubject } from './subjects.mjs';
import { isEligible, pickEligible, chooseWeighted } from './drawing.mjs';
import {
  STATES, STATE_ORDER, stateLabel, computeNewTenths,
} from './weights.mjs';
import { hydrateQuestion, getRecycleInfo } from './questions.mjs';
import { makeBackup } from './backups.mjs';
import { loadSettings, readApiKey } from './settings.mjs';
import { adjustFeedback } from './ai.mjs';

function readPendingDraw(db, today) {
  return db.prepare("SELECT * FROM daily_draws WHERE draw_date = ? AND status = 'pending' ORDER BY drawn_at DESC, rowid DESC LIMIT 1").get(today) || null;
}

function countDone(db, today) {
  return db.prepare('SELECT COUNT(*) AS c FROM completions WHERE completed_date = ?').get(today).c;
}

function countPendingFeedback(db) {
  return db.prepare(`SELECT COUNT(*) AS c FROM completions c LEFT JOIN feedbacks f ON f.completion_id = c.id WHERE f.id IS NULL`).get().c;
}

function expireStaleDraws(db, today) {
  db.prepare("UPDATE daily_draws SET status = 'expired' WHERE status = 'pending' AND draw_date < ?").run(today);
}

function eligibleRows(db, today, isolationDays) {
  const rows = db.prepare(`SELECT q.*, (SELECT MAX(c.completed_date) FROM completions c WHERE c.question_id = q.id) AS last_completed_date
                           FROM questions q`).all();
  return pickEligible(rows, today, isolationDays);
}

/** Create a pending draw when none exists today. A backup is taken only if the DB is actually changed. */
function ensureDraw(root, subjectId, today, now, { extra = false, randomU } = {}) {
  const dbPath = subjectDbPath(root, subjectId);
  const subject = getSubject(root, subjectId);
  const isolationDays = subject.isolation_days;
  const pre = withDb(dbPath, (db) => {
    if (readPendingDraw(db, today)) return { pending: true };
    const stale = db.prepare("SELECT COUNT(*) AS c FROM daily_draws WHERE status = 'pending' AND draw_date < ?").get(today).c;
    const eligible = eligibleRows(db, today, isolationDays);
    return { pending: false, stale, eligibleCount: eligible.length };
  });
  if (pre.pending) return { created: false, reason: 'pending' };
  if (!pre.eligibleCount && !pre.stale) return { created: false, reason: 'no_eligible' };
  makeBackup(root, subjectId, extra ? 'extra_draw' : 'draw');
  const result = withDb(dbPath, (db) => tx(db, () => {
    expireStaleDraws(db, today);
    const pending = readPendingDraw(db, today);
    if (pending) return { created: false, reason: 'pending', draw: pending };
    const eligible = eligibleRows(db, today, isolationDays);
    if (!eligible.length) return { created: false, reason: 'no_eligible' };
    const chosen = chooseWeighted(eligible, randomU);
    const id = newId('d');
    const drawnAt = now.toISOString();
    const info = {
      id,
      questionId: chosen.question.id,
      drawDate: today,
      drawnAt,
      status: 'pending',
      eligibleCount: chosen.eligibleCount,
      eligibleWeightSumTenths: chosen.eligibleWeightSumTenths,
      questionWeightTenths: chosen.questionWeightTenths,
      probability: chosen.probability,
      algorithm: chosen.algorithm,
    };
    db.prepare(`INSERT INTO daily_draws(id, question_id, draw_date, drawn_at, status, eligible_count, eligible_weight_sum_tenths, question_weight_tenths, probability, algorithm)
                VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`).run(
      info.id, info.questionId, today, drawnAt, info.eligibleCount, info.eligibleWeightSumTenths,
      info.questionWeightTenths, info.probability, info.algorithm,
    );
    return { created: true, draw: info };
  }));
  return result;
}

function drawPublic(draw) {
  return {
    id: draw.id,
    drawDate: draw.draw_date || draw.drawDate,
    drawnAt: draw.drawn_at || draw.drawnAt,
    status: draw.status || 'pending',
    eligibleCount: draw.eligible_count ?? draw.eligibleCount,
    eligibleWeightSumTenths: draw.eligible_weight_sum_tenths ?? draw.eligibleWeightSumTenths,
    questionWeightTenths: draw.question_weight_tenths ?? draw.questionWeightTenths,
    probability: draw.probability,
    algorithm: draw.algorithm,
  };
}

export function getTodayState(root, subjectId, { now = new Date(), randomU } = {}) {
  const subject = getSubject(root, subjectId);
  const today = localDateKey(now);
  const dbPath = subjectDbPath(root, subjectId);
  const initial = withDb(dbPath, (db) => ({
    pending: readPendingDraw(db, today),
    done: countDone(db, today),
  }));
  if (!initial.pending && initial.done < subject.daily_target) {
    ensureDraw(root, subjectId, today, now, { extra: false, randomU });
  }
  const data = withDb(dbPath, (db) => {
    const pending = readPendingDraw(db, today);
    const done = countDone(db, today);
    const pendingFeedbackCount = countPendingFeedback(db);
    let question = null;
    if (pending) {
      const row = db.prepare('SELECT * FROM questions WHERE id = ?').get(pending.question_id);
      if (row) question = hydrateQuestion(db, subjectId, row, { today, isolationDays: subject.isolation_days });
    }
    return { pending, done, pendingFeedbackCount, question };
  });
  const atTarget = data.done >= subject.daily_target;
  const current = data.pending && data.question ? {
    question: data.question,
    draw: drawPublic(data.pending),
    extra: atTarget,
  } : null;
  return {
    date: today,
    subject: { id: subject.id, name: subject.name, dailyTarget: subject.daily_target },
    progress: { done: data.done, target: subject.daily_target },
    atTarget,
    completed: atTarget && !current,
    pendingFeedbackCount: data.pendingFeedbackCount,
    current,
    noEligible: !current && !atTarget,
    canDrawExtra: atTarget && !current,
  };
}

export function markDone(root, subjectId, { drawId = null, now = new Date() } = {}) {
  const subject = getSubject(root, subjectId);
  const today = localDateKey(now);
  const dbPath = subjectDbPath(root, subjectId);
  const pending = withDb(dbPath, (db) => readPendingDraw(db, today));
  if (!pending) throw new AppError('NO_CURRENT_QUESTION', '现在没有正在做的题，可能已经完成了。请刷新页面。', 409);
  if (drawId && drawId !== pending.id) throw new AppError('DRAW_MISMATCH', '当前题目已经变化，请刷新页面。', 409);
  makeBackup(root, subjectId, 'done');
  const completedAt = now.toISOString();
  const result = withDb(dbPath, (db) => tx(db, () => {
    const fresh = readPendingDraw(db, today);
    if (!fresh || fresh.id !== pending.id) throw new AppError('NO_CURRENT_QUESTION', '现在没有正在做的题，可能已经完成了。请刷新页面。', 409);
    const doneBefore = countDone(db, today);
    const target = subject.daily_target;
    const wasExtra = doneBefore + 1 > target ? 1 : 0;
    const completionId = newId('c');
    db.prepare("UPDATE daily_draws SET status = 'done' WHERE id = ?").run(fresh.id);
    db.prepare(`INSERT INTO completions(id, question_id, completed_date, completed_at, was_extra, target_at_completion)
                VALUES (?, ?, ?, ?, ?, ?)`).run(completionId, fresh.question_id, today, completedAt, wasExtra, target);
    return {
      completion: {
        id: completionId,
        questionId: fresh.question_id,
        completedDate: today,
        completedAt,
        wasExtra: Boolean(wasExtra),
        targetAtCompletion: target,
      },
      doneCount: doneBefore + 1,
      target,
    };
  }));
  return result;
}

export function drawExtra(root, subjectId, { now = new Date(), randomU } = {}) {
  const subject = getSubject(root, subjectId);
  const today = localDateKey(now);
  const dbPath = subjectDbPath(root, subjectId);
  const pre = withDb(dbPath, (db) => ({ pending: readPendingDraw(db, today), done: countDone(db, today) }));
  if (pre.pending) throw new AppError('CURRENT_QUESTION_EXISTS', '今天还有一道题没做完，先把当前这道做完。', 409);
  if (pre.done < subject.daily_target) throw new AppError('EXTRA_NOT_ALLOWED', '完成今日题量后才能「再抽一道」。', 409);
  const res = ensureDraw(root, subjectId, today, now, { extra: true, randomU });
  return { drawn: Boolean(res.created), reason: res.reason || null };
}

function parseCats(text) {
  try {
    const v = JSON.parse(text);
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}

function thumbUrl(subjectId, fileName) {
  return fileName ? `/api/subjects/${encodeURIComponent(subjectId)}/images/${encodeURIComponent(fileName)}` : null;
}

export function getReviewData(root, subjectId, { now = new Date() } = {}) {
  getSubject(root, subjectId);
  const today = localDateKey(now);
  return withDb(subjectDbPath(root, subjectId), (db) => {
    const base = `SELECT c.id AS completion_id, c.question_id, c.completed_date, c.completed_at, c.was_extra, c.target_at_completion,
                         q.source, q.main_category, q.error_reason, q.weight_tenths,
                         (SELECT file_name FROM images i WHERE i.question_id = q.id ORDER BY i.sort_order, i.id LIMIT 1) AS thumb,
                         f.id AS feedback_id, f.state, f.note, f.ai_reason, f.old_weight_tenths, f.new_weight_tenths, f.feedback_date, f.submitted_at
                  FROM completions c
                  JOIN questions q ON q.id = c.question_id
                  LEFT JOIN feedbacks f ON f.completion_id = c.id`;
    const pendingRows = db.prepare(`${base} WHERE f.id IS NULL ORDER BY c.completed_at ASC, c.rowid ASC`).all();
    const todayRows = db.prepare(`${base} WHERE c.completed_date = ? ORDER BY c.completed_at ASC, c.rowid ASC`).all(today);
    const map = (r, withFeedback = false) => ({
      completionId: r.completion_id,
      questionId: r.question_id,
      completedDate: r.completed_date,
      completedAt: r.completed_at,
      wasExtra: Boolean(r.was_extra),
      source: r.source,
      mainCategory: parseCats(r.main_category),
      errorReason: r.error_reason,
      weightTenths: r.weight_tenths,
      weight: r.weight_tenths / 10,
      thumbnailUrl: thumbUrl(subjectId, r.thumb),
      ...(withFeedback ? {
        feedbackId: r.feedback_id,
        state: r.state || null,
        stateLabel: r.state ? stateLabel(r.state) : null,
        note: r.note || '',
        aiReason: r.ai_reason || null,
        oldWeightTenths: r.old_weight_tenths,
        newWeightTenths: r.new_weight_tenths,
        oldWeight: r.old_weight_tenths === null || r.old_weight_tenths === undefined ? null : r.old_weight_tenths / 10,
        newWeight: r.new_weight_tenths === null || r.new_weight_tenths === undefined ? null : r.new_weight_tenths / 10,
        feedbackDate: r.feedback_date || null,
        submittedAt: r.submitted_at || null,
      } : {}),
    });
    return {
      today,
      pending: pendingRows.map((r) => map(r)),
      todayItems: todayRows.map((r) => map(r, true)),
    };
  });
}

function validateFeedbackInput(items) {
  if (!Array.isArray(items) || !items.length) throw new AppError('FEEDBACK_REQUIRED', '请至少选择一道题来提交反馈。');
  if (items.length > 100) throw new AppError('FEEDBACK_TOO_MANY', '一次最多提交 100 道题的反馈。');
  const seen = new Set();
  const out = [];
  for (const raw of items) {
    if (!raw || typeof raw.completionId !== 'string' || !raw.completionId) throw new AppError('FEEDBACK_INVALID', '反馈缺少完成记录。');
    if (seen.has(raw.completionId)) throw new AppError('FEEDBACK_INVALID', '同一道完成记录在一次提交里重复了。');
    seen.add(raw.completionId);
    if (!STATES[raw.state]) throw new AppError('FEEDBACK_STATE_INVALID', '请为每道题选择四档反馈之一（很顺/基本会/需要提示/完全不会）。');
    const note = typeof raw.note === 'string' ? trimTo(raw.note, MAX_FEEDBACK_NOTE_LENGTH) : '';
    out.push({ completionId: raw.completionId, state: raw.state, note });
  }
  return out;
}

function baseReason(state, note, aiStatus, aiReason) {
  let reason = `反馈「${stateLabel(state)}」`;
  if (note) reason += `：${trimTo(note, 80)}`;
  if (aiReason) reason += `；AI补充：${trimTo(aiReason, 60)}`;
  else if (aiStatus === 'fallback') reason += '；AI未调整，按四档默认';
  else if (aiStatus === 'not_configured') reason += '；未配置AI，按四档默认';
  else if (aiStatus === 'skipped') reason += '；本次未调用AI，按四档默认';
  return reason;
}

export async function submitFeedback(root, subjectId, { items, confirmOverLimit = false, skipAi = false, now = new Date() } = {}) {
  getSubject(root, subjectId);
  const submitted = validateFeedbackInput(items);
  const dbPath = subjectDbPath(root, subjectId);
  const ids = submitted.map((i) => i.completionId);
  const placeholders = ids.map(() => '?').join(',');

  const loadContext = () => withDb(dbPath, (db) => {
    const rows = db.prepare(`SELECT c.*, q.weight_tenths AS current_weight_tenths, q.source, f.id AS feedback_id
                             FROM completions c JOIN questions q ON q.id = c.question_id
                             LEFT JOIN feedbacks f ON f.completion_id = c.id
                             WHERE c.id IN (${placeholders})`).all(...ids);
    return rows;
  });
  const context = loadContext();
  if (context.length !== submitted.length) throw new AppError('COMPLETION_NOT_FOUND', '有一条完成记录不存在，可能题目已被删除。请刷新页面。', 404);
  if (context.some((r) => r.feedback_id)) throw new AppError('FEEDBACK_ALREADY_SUBMITTED', '这些题里有一道已经提交过反馈了，请刷新待复盘列表。', 409);
  const rowById = new Map(context.map((r) => [r.id, r]));
  const ordered = [...submitted].sort((a, b) => String(rowById.get(a.completionId).completed_at).localeCompare(String(rowById.get(b.completionId).completed_at)) || a.completionId.localeCompare(b.completionId));

  const settings = loadSettings(root);
  const apiKey = readApiKey(root);
  let aiResult;
  if (skipAi) {
    aiResult = { status: 'skipped', factors: null, message: '本次未调用 AI，按四档基础乘数更新权重。' };
  } else if (!apiKey) {
    aiResult = { status: 'not_configured', factors: null, message: '还没有配置模型 API 密钥，本次按四档基础乘数更新权重。' };
  } else {
    aiResult = await adjustFeedback(root, settings, ordered.map((i) => ({ id: i.completionId, state: i.state, note: i.note })), {
      confirmOverLimit, subjectId, now,
    });
  }

  // The AI call may take a few seconds. Re-read current weights and pending state in the write transaction.
  makeBackup(root, subjectId, 'feedback');
  const nowText = now.toISOString();
  const feedbackDate = localDateKey(now);
  const applied = withDb(dbPath, (db) => tx(db, () => {
    const freshRows = db.prepare(`SELECT c.*, q.weight_tenths AS current_weight_tenths, q.source, f.id AS feedback_id
                                  FROM completions c JOIN questions q ON q.id = c.question_id
                                  LEFT JOIN feedbacks f ON f.completion_id = c.id
                                  WHERE c.id IN (${placeholders})`).all(...ids);
    if (freshRows.length !== submitted.length) throw new AppError('COMPLETION_NOT_FOUND', '有一条完成记录不存在，可能题目已被删除。', 404);
    if (freshRows.some((r) => r.feedback_id)) throw new AppError('FEEDBACK_ALREADY_SUBMITTED', '这些题里有一道已经提交过反馈了，可能刚刚重复提交了。', 409);
    const freshById = new Map(freshRows.map((r) => [r.id, r]));
    const weightByQuestion = new Map(freshRows.map((r) => [r.question_id, r.current_weight_tenths]));
    const outItems = [];
    for (const item of ordered) {
      const completion = freshById.get(item.completionId);
      const stateDef = STATES[item.state];
      const aiFactor = aiResult.factors?.get?.(item.completionId);
      const factorHundredths = aiFactor?.factorHundredths ?? 100;
      const aiReason = aiFactor?.reason || null;
      const oldTenths = weightByQuestion.get(completion.question_id);
      const newTenths = computeNewTenths(oldTenths, item.state, factorHundredths);
      weightByQuestion.set(completion.question_id, newTenths);
      const feedbackId = newId('fb');
      const weightEventId = newId('we');
      const reason = baseReason(item.state, item.note, aiResult.status, aiReason);
      db.prepare(`INSERT INTO feedbacks(id, completion_id, question_id, state, note, base_multiplier_hundredths, ai_factor_hundredths,
                  ai_reason, old_weight_tenths, new_weight_tenths, feedback_date, submitted_at, weight_event_id)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        feedbackId, completion.id, completion.question_id, item.state, item.note, stateDef.baseHundredths,
        factorHundredths, aiReason, oldTenths, newTenths, feedbackDate, nowText, weightEventId,
      );
      db.prepare(`INSERT INTO weight_events(id, question_id, old_tenths, new_tenths, reason, kind, ref_id, created_at)
                  VALUES (?, ?, ?, ?, ?, 'feedback', ?, ?)`).run(
        weightEventId, completion.question_id, oldTenths, newTenths, reason, feedbackId, nowText,
      );
      db.prepare('UPDATE questions SET weight_tenths = ?, updated_at = ? WHERE id = ?').run(newTenths, nowText, completion.question_id);
      outItems.push({
        completionId: completion.id,
        questionId: completion.question_id,
        state: item.state,
        stateLabel: stateDef.label,
        note: item.note,
        factorHundredths,
        aiReason,
        oldWeightTenths: oldTenths,
        newWeightTenths: newTenths,
        oldWeight: oldTenths / 10,
        newWeight: newTenths / 10,
        weightEventId,
      });
    }
    return outItems;
  }));
  return {
    items: applied,
    aiStatus: aiResult.status,
    aiMessage: aiResult.message || null,
  };
}
