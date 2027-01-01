import { AppError, clamp, isValidWeightTenths, roundHalfUpPositive } from './util.mjs';

export const WEIGHT_MIN_TENTHS = 5;
export const WEIGHT_MAX_TENTHS = 100;
export const AI_FACTOR_MIN_HUNDREDTHS = 95;
export const AI_FACTOR_MAX_HUNDREDTHS = 105;

export const STATES = {
  easy: {
    key: 'easy',
    label: '很顺',
    multiplierLabel: '×0.85',
    baseHundredths: 85,
    description: '不看提示，独立顺利做对',
  },
  ok: {
    key: 'ok',
    label: '基本会',
    multiplierLabel: '×0.95',
    baseHundredths: 95,
    description: '没看提示自己做出来，但有点慢或不太确定',
  },
  hint: {
    key: 'hint',
    label: '需要提示',
    multiplierLabel: '×1.10',
    baseHundredths: 110,
    description: '自己卡住，看了提示或解析后才明白/做出来',
  },
  lost: {
    key: 'lost',
    label: '完全不会',
    multiplierLabel: '×1.25',
    baseHundredths: 125,
    description: '没思路，或者看了提示也不懂',
  },
};

export const STATE_ORDER = ['easy', 'ok', 'hint', 'lost'];

export function stateLabel(key) { return STATES[key]?.label || key; }

/** Normalize a model/manual numeric weight (in human units) to integer tenths, clamped to 0.5-10.0. Returns null if not a finite number. */
export function suggestedTenthsFromNumber(value) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return null;
  return clamp(Math.round(n * 10), WEIGHT_MIN_TENTHS, WEIGHT_MAX_TENTHS);
}

export function validateManualTenths(value) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (!isValidWeightTenths(n)) {
    throw new AppError('WEIGHT_INVALID', '权重必须在 0.5～10.0 之间，步进 0.1。');
  }
  return n;
}

/** Validate AI factor (human units) and convert to integer hundredths; factor must be in [0.95, 1.05]. */
export function factorToHundredths(value) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < 0.95 || n > 1.05) return null;
  const h = Math.round(n * 100);
  if (h < AI_FACTOR_MIN_HUNDREDTHS || h > AI_FACTOR_MAX_HUNDREDTHS) return null;
  return h;
}

/**
 * oldTenths * baseMultiplier * aiFactor, rounded half-up to 0.1 weight, then clamped.
 * All intermediate values are integers so 5.0 * 0.95 reliably becomes 4.8.
 */
export function computeNewTenths(oldTenths, stateKey, factorHundredths = 100) {
  const state = STATES[stateKey];
  if (!state) throw new AppError('FEEDBACK_STATE_INVALID', '反馈状态无效。');
  if (!isValidWeightTenths(oldTenths)) throw new AppError('WEIGHT_INVALID', '原权重不合法。');
  if (!Number.isInteger(factorHundredths) || factorHundredths < 95 || factorHundredths > 105) {
    throw new AppError('AI_FACTOR_INVALID', 'AI 修正系数超出允许范围（0.95～1.05）。');
  }
  const numerator = oldTenths * state.baseHundredths * factorHundredths;
  return clamp(roundHalfUpPositive(numerator, 10000), WEIGHT_MIN_TENTHS, WEIGHT_MAX_TENTHS);
}

export function computeDefaultNewTenths(oldTenths, stateKey) {
  return computeNewTenths(oldTenths, stateKey, 100);
}

export function publicStates() {
  return STATE_ORDER.map((key) => ({ ...STATES[key] }));
}

export function weightPercent(tenths) {
  return clamp(((tenths - WEIGHT_MIN_TENTHS) / (WEIGHT_MAX_TENTHS - WEIGHT_MIN_TENTHS)) * 100, 0, 100);
}
