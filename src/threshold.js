'use strict';
/**
 * TR-001 · threshold.js (Tavi)
 *
 * Score threshold alignment. The recovered FVG engine's reachable scores are
 * 0 (no gap) or 50..85, so any threshold above 85 can never trigger an
 * automatic paper order. This module caps the threshold at 85 for both the UI
 * and validation, and migrates legacy stored settings explicitly.
 *
 * Zero dependencies. CommonJS + browser global (root.Tr001Threshold), matching
 * the recovered engine.js style.
 *
 * Safety rule: this module NEVER turns automatic execution on. Legacy
 * out-of-range settings (86..100) force autoExecute to false and require user
 * review before automation can be re-enabled by an explicit user action.
 */
const Tr001Threshold = (() => {
  const MIN_THRESHOLD = 50;
  const MAX_THRESHOLD = 85;
  const MAX_SCORE = 85;
  const DEFAULT_THRESHOLD = 70;
  /** Highest integer the legacy UI (index.html max="100") / engine allowed. */
  const LEGACY_MAX_THRESHOLD = 100;

  const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));

  /** Bounds for the threshold <input> (UI) so the control itself cannot exceed 85. */
  function uiThresholdBounds() {
    return { min: MIN_THRESHOLD, max: MAX_THRESHOLD, step: 1, defaultValue: DEFAULT_THRESHOLD };
  }

  /** True when value is an integer within 50..85. */
  function isValidThreshold(value) {
    return Number.isInteger(value) && value >= MIN_THRESHOLD && value <= MAX_THRESHOLD;
  }

  /**
   * Validate a (new) threshold from the UI or a caller. Throws like the
   * recovered engine, but with the 85 cap.
   */
  function validateThreshold(value) {
    if (!isValidThreshold(value)) {
      throw Error(`Use a threshold from ${MIN_THRESHOLD} to ${MAX_THRESHOLD}.`);
    }
    return value;
  }

  /**
   * Clamp a raw numeric threshold into 50..85 (used for slider/UI display).
   * Non-finite input falls back to the default.
   */
  function clampThreshold(value) {
    const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    if (!Number.isFinite(n)) return DEFAULT_THRESHOLD;
    return clamp(Math.round(n), MIN_THRESHOLD, MAX_THRESHOLD);
  }

  function parseStored(raw) {
    if (raw === null || raw === undefined) return { present: false, value: undefined };
    if (typeof raw === 'object' && !Array.isArray(raw)) {
      // Stored settings object, e.g. { threshold: 90, autoExecute: true }.
      return { present: true, value: raw.threshold, storedAuto: raw.autoExecute ?? raw.auto };
    }
    if (typeof raw === 'string') {
      const text = raw.trim();
      if (text === '') return { present: false, value: undefined };
      if (text.startsWith('{')) {
        try {
          const obj = JSON.parse(text);
          if (obj && typeof obj === 'object') return { present: true, value: obj.threshold, storedAuto: obj.autoExecute ?? obj.auto };
        } catch (_) { /* fall through to numeric parse */ }
      }
      return { present: true, value: Number(text) };
    }
    return { present: true, value: raw };
  }

  /**
   * Normalize a stored/legacy threshold setting.
   *
   * @param {*} rawSetting number | numeric string | stored object/JSON | null/undefined
   * @param {{autoExecute?: boolean}} [options] current automation flag (defaults to stored flag, else false)
   * @returns {{
   *   threshold:number, original:*, autoExecute:boolean,
   *   wasLegacyOutOfRange:boolean, requiresUserReview:boolean,
   *   migrated:boolean, reason:string|null, source:'default'|'stored'
   * }}
   */
  function normalizeThresholdSetting(rawSetting, options = {}) {
    const parsed = parseStored(rawSetting);
    const requestedAuto = options && typeof options.autoExecute === 'boolean'
      ? options.autoExecute
      : parsed.storedAuto === true; // only an explicit stored true counts; never inferred
    const base = {
      original: parsed.present ? (typeof rawSetting === 'object' ? rawSetting.threshold : rawSetting) : null,
      source: parsed.present ? 'stored' : 'default'
    };

    if (!parsed.present) {
      return { ...base, threshold: DEFAULT_THRESHOLD, autoExecute: requestedAuto === true,
        wasLegacyOutOfRange: false, requiresUserReview: false, migrated: false, reason: null };
    }

    const value = parsed.value;

    if (Number.isInteger(value) && value >= MIN_THRESHOLD && value <= MAX_THRESHOLD) {
      return { ...base, threshold: value, autoExecute: requestedAuto === true,
        wasLegacyOutOfRange: false, requiresUserReview: false, migrated: false, reason: null };
    }

    if (Number.isInteger(value) && value > MAX_THRESHOLD && value <= LEGACY_MAX_THRESHOLD) {
      // Legacy setting the old 50..100 UI allowed. Clamp and disable automation
      // explicitly so a previously unreachable threshold cannot start firing
      // automatic orders once it becomes reachable at 85.
      return { ...base, threshold: MAX_THRESHOLD, autoExecute: false,
        wasLegacyOutOfRange: true, requiresUserReview: true, migrated: true,
        reason: `LEGACY_THRESHOLD_ABOVE_MAX_SCORE: stored threshold ${value} exceeds the maximum score ${MAX_SCORE}; clamped to ${MAX_THRESHOLD} and automatic execution disabled pending user review.` };
    }

    // Invalid / corrupt stored value (non-integer, NaN, < 50, > 100, wrong type).
    return { ...base, threshold: DEFAULT_THRESHOLD, autoExecute: false,
      wasLegacyOutOfRange: false, requiresUserReview: true, migrated: true,
      reason: `INVALID_STORED_THRESHOLD: stored threshold is not an integer from ${MIN_THRESHOLD} to ${LEGACY_MAX_THRESHOLD}; reset to default ${DEFAULT_THRESHOLD} and automatic execution disabled pending user review.` };
  }

  return {
    MIN_THRESHOLD, MAX_THRESHOLD, MAX_SCORE, DEFAULT_THRESHOLD, LEGACY_MAX_THRESHOLD,
    uiThresholdBounds, isValidThreshold, validateThreshold, clampThreshold, normalizeThresholdSetting
  };
})();
if (typeof module !== 'undefined') module.exports = Tr001Threshold;
if (typeof globalThis !== 'undefined') globalThis.Tr001Threshold = Tr001Threshold;
