'use strict';
/**
 * TR-001 · position-sizing.js (Tavi)
 *
 * Risk-based position sizing for the simulated account.
 *
 *   riskBudget  = accountEquity * riskFraction            (riskFraction 0..1, e.g. 0.01 = 1%)
 *   riskPerUnit = |entry - stop| * instrumentMultiplier   (account currency lost per unit if stop is hit, before costs)
 *   rawSize     = riskBudget / riskPerUnit
 *   size        = floor(rawSize / sizeStep) * sizeStep     (always rounded DOWN so risk never exceeds budget)
 *
 * instrumentMultiplier is REQUIRED and explicit: account-currency P&L per
 * 1.0 price move per 1 unit (e.g. equities 1, ES futures 50, a 100,000-unit
 * FX standard lot quoted in the account currency 100000). The recovered
 * engine's "scale" is a synthetic price-scale factor, NOT a contract
 * multiplier, so callers must not pass it here by accident.
 *
 * Costs: optional costPerUnitReserve (commission + slippage per unit, round
 * trip, account currency) is added to riskPerUnit so the budget still holds
 * after costs. Default 0 (the legacy baseline is zero-cost).
 *
 * Fails closed: any invalid input or a computed size <= 0 / below minSize
 * returns { ok: false, size: 0, errors: [...] } and never a tradeable size.
 *
 * Zero dependencies. CommonJS + browser global (root.Tr001PositionSizing).
 */
const Tr001PositionSizing = (() => {
  const CODES = Object.freeze({
    INVALID_INPUT: 'INVALID_INPUT',
    INVALID_EQUITY: 'INVALID_EQUITY',
    INVALID_RISK_FRACTION: 'INVALID_RISK_FRACTION',
    INVALID_ENTRY: 'INVALID_ENTRY',
    INVALID_STOP: 'INVALID_STOP',
    ZERO_STOP_DISTANCE: 'ZERO_STOP_DISTANCE',
    STOP_ON_WRONG_SIDE: 'STOP_ON_WRONG_SIDE',
    INVALID_DIRECTION: 'INVALID_DIRECTION',
    MISSING_MULTIPLIER: 'MISSING_MULTIPLIER',
    INVALID_MULTIPLIER: 'INVALID_MULTIPLIER',
    INVALID_SIZE_STEP: 'INVALID_SIZE_STEP',
    INVALID_MIN_SIZE: 'INVALID_MIN_SIZE',
    INVALID_MAX_SIZE: 'INVALID_MAX_SIZE',
    INVALID_MAX_NOTIONAL: 'INVALID_MAX_NOTIONAL',
    INVALID_COST_RESERVE: 'INVALID_COST_RESERVE',
    SIZE_ROUNDS_TO_ZERO: 'SIZE_ROUNDS_TO_ZERO',
    SIZE_BELOW_MINIMUM: 'SIZE_BELOW_MINIMUM'
  });

  const isPos = n => typeof n === 'number' && Number.isFinite(n) && n > 0;
  const isNonNeg = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  const round8 = n => Number(n.toFixed(8));

  function decimalsOf(step) {
    const text = String(step);
    if (text.includes('e-')) return Number(text.split('e-')[1]);
    const dot = text.indexOf('.');
    return dot === -1 ? 0 : text.length - dot - 1;
  }

  /** Floor value to a multiple of step, guarding against binary floating point error. */
  function floorToStep(value, step) {
    const ratio = value / step;
    const nearest = Math.round(ratio);
    const units = Math.abs(ratio - nearest) < 1e-9 ? nearest : Math.floor(ratio);
    return Number((units * step).toFixed(Math.min(12, decimalsOf(step) + 2)));
  }

  function fail(errors) {
    return { ok: false, size: 0, errors, riskBudget: null, riskPerUnit: null, rawSize: null,
      riskAtStop: null, cappedBy: [] };
  }

  /**
   * @param {object} input see INTERFACES.md PositionSizingInput
   * @returns {object} PositionSizingResult
   */
  function sizePosition(input) {
    if (!input || typeof input !== 'object') return fail([{ code: CODES.INVALID_INPUT, message: 'Sizing input must be an object.' }]);
    const {
      accountEquity, entry, stop, direction,
      instrumentMultiplier, sizeStep = 1, minSize = 0, maxSize, maxNotional,
      costPerUnitReserve = 0
    } = input;
    // Accept riskFraction (0..1) or riskPercent (0..100]; exactly one is required.
    let riskFraction = input.riskFraction;
    if (riskFraction === undefined && input.riskPercent !== undefined) {
      riskFraction = typeof input.riskPercent === 'number' ? input.riskPercent / 100 : NaN;
    }
    if (input.riskFraction !== undefined && input.riskPercent !== undefined) {
      return fail([{ code: CODES.INVALID_RISK_FRACTION, message: 'Provide riskFraction or riskPercent, not both.' }]);
    }

    const errors = [];
    if (!isPos(accountEquity)) errors.push({ code: CODES.INVALID_EQUITY, message: 'accountEquity must be a finite number > 0.' });
    if (!isPos(riskFraction) || riskFraction > 1) errors.push({ code: CODES.INVALID_RISK_FRACTION, message: 'Risk must be > 0 and <= 100% of equity (riskFraction <= 1).' });
    if (!isPos(entry)) errors.push({ code: CODES.INVALID_ENTRY, message: 'entry must be a finite price > 0.' });
    if (!isPos(stop)) errors.push({ code: CODES.INVALID_STOP, message: 'stop must be a finite price > 0.' });
    if (instrumentMultiplier === undefined || instrumentMultiplier === null) {
      errors.push({ code: CODES.MISSING_MULTIPLIER, message: 'instrumentMultiplier is required and must be explicit.' });
    } else if (!isPos(instrumentMultiplier)) {
      errors.push({ code: CODES.INVALID_MULTIPLIER, message: 'instrumentMultiplier must be a finite number > 0.' });
    }
    if (!isPos(sizeStep)) errors.push({ code: CODES.INVALID_SIZE_STEP, message: 'sizeStep must be a finite number > 0.' });
    if (!isNonNeg(minSize)) errors.push({ code: CODES.INVALID_MIN_SIZE, message: 'minSize must be a finite number >= 0.' });
    if (maxSize !== undefined && !isPos(maxSize)) errors.push({ code: CODES.INVALID_MAX_SIZE, message: 'maxSize must be a finite number > 0.' });
    if (maxNotional !== undefined && !isPos(maxNotional)) errors.push({ code: CODES.INVALID_MAX_NOTIONAL, message: 'maxNotional must be a finite number > 0.' });
    if (!isNonNeg(costPerUnitReserve)) errors.push({ code: CODES.INVALID_COST_RESERVE, message: 'costPerUnitReserve must be a finite number >= 0.' });
    if (direction !== undefined && direction !== 'Long' && direction !== 'Short') {
      errors.push({ code: CODES.INVALID_DIRECTION, message: "direction must be 'Long' or 'Short' when provided." });
    }
    if (errors.length) return fail(errors);

    const distance = Math.abs(entry - stop);
    if (distance === 0) return fail([{ code: CODES.ZERO_STOP_DISTANCE, message: 'Stop equals entry; risk per unit is zero, so size is undefined.' }]);
    if ((direction === 'Long' && stop > entry) || (direction === 'Short' && stop < entry)) {
      return fail([{ code: CODES.STOP_ON_WRONG_SIDE, message: 'Stop must be below entry for Long and above entry for Short.' }]);
    }

    const riskBudget = accountEquity * riskFraction;
    const riskPerUnit = distance * instrumentMultiplier + costPerUnitReserve;
    const rawSize = riskBudget / riskPerUnit;
    let size = floorToStep(rawSize, sizeStep);
    const cappedBy = [];

    if (maxSize !== undefined && size > maxSize) {
      size = floorToStep(maxSize, sizeStep);
      cappedBy.push('maxSize');
    }
    if (maxNotional !== undefined) {
      const notionalPerUnit = entry * instrumentMultiplier;
      const maxByNotional = floorToStep(maxNotional / notionalPerUnit, sizeStep);
      if (size > maxByNotional) {
        size = maxByNotional;
        cappedBy.push('maxNotional');
      }
    }

    const summary = {
      riskBudget: round8(riskBudget), riskPerUnit: round8(riskPerUnit), rawSize: round8(rawSize), cappedBy
    };
    if (!(size > 0)) {
      return { ...fail([{ code: CODES.SIZE_ROUNDS_TO_ZERO, message: 'Computed size is zero after rounding down to sizeStep / caps; no trade.' }]), ...summary };
    }
    if (minSize > 0 && size < minSize) {
      return { ...fail([{ code: CODES.SIZE_BELOW_MINIMUM, message: `Computed size ${size} is below minSize ${minSize}; no trade (never round up past the risk budget).` }]), ...summary };
    }
    return {
      ok: true, size, errors: [], ...summary,
      riskAtStop: round8(size * riskPerUnit),
      notional: round8(size * entry * instrumentMultiplier)
    };
  }

  return { CODES, sizePosition, floorToStep };
})();
if (typeof module !== 'undefined') module.exports = Tr001PositionSizing;
if (typeof globalThis !== 'undefined') globalThis.Tr001PositionSizing = Tr001PositionSizing;
