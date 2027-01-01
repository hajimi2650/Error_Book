import crypto from 'node:crypto';
import { addDaysKey, daysBetweenKeys } from './util.mjs';

export const ISOLATION_DAYS = 4; // completed Monday -> earliest Friday (date difference >= 4)

/** Freshly uploaded questions enter the pool the next calendar day. */
export function uploadedAndAvailable(question, today) {
  return Boolean(question.upload_date) && question.upload_date < today;
}

export function isEligible(question, lastCompletedDate, today) {
  if (!uploadedAndAvailable(question, today)) return false;
  if (!lastCompletedDate) return true;
  const diff = daysBetweenKeys(lastCompletedDate, today);
  return diff !== null && diff >= ISOLATION_DAYS;
}

export function availabilityFor(question, lastCompletedDate, today) {
  if (!uploadedAndAvailable(question, today)) {
    return { key: 'new_today', label: '明天才可抽', availableDate: addDaysKey(today, 1), daysLeft: 1 };
  }
  if (lastCompletedDate) {
    const diff = daysBetweenKeys(lastCompletedDate, today);
    if (diff !== null && diff < ISOLATION_DAYS) {
      return {
        key: 'isolated',
        label: '隔离中',
        availableDate: addDaysKey(lastCompletedDate, ISOLATION_DAYS),
        daysLeft: ISOLATION_DAYS - diff,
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

export function pickEligible(rows, today) {
  return rows.filter((q) => isEligible(q, q.last_completed_date || null, today));
}
