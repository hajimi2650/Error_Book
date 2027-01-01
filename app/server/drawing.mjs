import crypto from 'node:crypto';
import { addDaysKey, daysBetweenKeys } from './util.mjs';
import { DEFAULT_ISOLATION_DAYS, normalizeIsolationDays } from './config.mjs';

/**
 * An isolation setting of N days means the question can be drawn again from
 * day N+1 after its latest completion. N=3 reproduces the original rule
 * (completed Monday -> earliest Friday, date difference >= 4).
 */
export function isolationThresholdDays(isolationDays = DEFAULT_ISOLATION_DAYS) {
  return normalizeIsolationDays(isolationDays) + 1;
}

/** Freshly uploaded questions enter the pool the next calendar day. */
export function uploadedAndAvailable(question, today) {
  return Boolean(question.upload_date) && question.upload_date < today;
}

export function isEligible(question, lastCompletedDate, today, isolationDays = DEFAULT_ISOLATION_DAYS) {
  if (!uploadedAndAvailable(question, today)) return false;
  if (!lastCompletedDate) return true;
  const diff = daysBetweenKeys(lastCompletedDate, today);
  return diff !== null && diff >= isolationThresholdDays(isolationDays);
}

export function availabilityFor(question, lastCompletedDate, today, isolationDays = DEFAULT_ISOLATION_DAYS) {
  if (!uploadedAndAvailable(question, today)) {
    return { key: 'new_today', label: '明天才可抽', availableDate: addDaysKey(today, 1), daysLeft: 1 };
  }
  const threshold = isolationThresholdDays(isolationDays);
  if (lastCompletedDate) {
    const diff = daysBetweenKeys(lastCompletedDate, today);
    if (diff !== null && diff < threshold) {
      return {
        key: 'isolated',
        label: '隔离中',
        availableDate: addDaysKey(lastCompletedDate, threshold),
        daysLeft: threshold - diff,
      };
    }
  }
  return { key: 'available', label: '可抽', availableDate: null, daysLeft: 0 };
}

export function defaultRandomU() {
  // 48 random bits mapped to (0, 1); replace 0 with one tiny positive value.
  const n = crypto.randomBytes(6).readUIntBE(0, 6);
  return n === 0 ? 1 / 0x1000000000000 : n / 0x1000000000000;
}

/**
 * Efraimidis-Spirakis A-Res: assign each eligible question u^(1/w) and pick the maximum.
 * This is equivalent to drawing one proportional to weight without replacement.
 * eligible: [{ id, weight_tenths, ...question }]
 */
export function chooseWeighted(eligible, randomU = defaultRandomU) {
  if (!eligible.length) return null;
  const eligibleWeightSumTenths = eligible.reduce((sum, q) => sum + q.weight_tenths, 0);
  let best = null;
  let bestScore = -Infinity;
  for (const q of eligible) {
    const u = randomU();
    const score = Math.pow(u, 10 / q.weight_tenths); // weight human units = tenths / 10 => exponent = 1 / (tenths/10) = 10/tenths
    if (score > bestScore) {
      bestScore = score;
      best = q;
    }
  }
  return {
    question: best,
    eligibleCount: eligible.length,
    eligibleWeightSumTenths,
    questionWeightTenths: best.weight_tenths,
    probability: best.weight_tenths / eligibleWeightSumTenths,
    score: bestScore,
    algorithm: 'A-Res',
  };
}

export function pickEligible(rows, today, isolationDays = DEFAULT_ISOLATION_DAYS) {
  return rows.filter((q) => isEligible(q, q.last_completed_date || null, today, isolationDays));
}
