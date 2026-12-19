'use strict';
/**
 * TR-001 · fvg-adapter.js (Tavi)
 *
 * Bridges the Fair Value Gap (FVG) engine (engine.js) and the 85-cap threshold
 * policy (threshold.js) to Ace's completed-bar replay engine (replay-ledger.js).
 *
 * Hard invariants:
 *   - Strictly zero lookahead: evaluates ONLY the completed bars passed in
 *     completedHistory ([0..i]); never reads future bars or partial intrabar state.
 *   - Safe threshold normalization: any legacy setting above 85 (or invalid)
 *     clamps to 85, flags requiresUserReview = true, and forces autoExecute = false.
 *   - Opt-in automation: autoExecute defaults to false.
 *
 * Zero dependencies. CommonJS + browser global (globalThis.Tr001FvgAdapter).
 */
const Tr001FvgAdapter = (() => {
  const INTERFACE_VERSION = 'tr001-interfaces-v1';

  const thresholdMod = typeof require === 'function'
    ? require('./threshold.js')
    : globalThis.Tr001Threshold;

  function resolveEngine(explicitEngine) {
    if (explicitEngine && typeof explicitEngine.analyze === 'function') return explicitEngine;
    if (typeof globalThis !== 'undefined' && globalThis.Trading && typeof globalThis.Trading.analyze === 'function') {
      return globalThis.Trading;
    }
    if (typeof require === 'function') {
      try {
        const demoEngine = require('../demo/engine.js');
        if (demoEngine && typeof demoEngine.analyze === 'function') return demoEngine;
      } catch (_) { /* fall through */ }
    }
    throw Error('FVG adapter requires an engine with an analyze() function.');
  }

  /**
   * Create a completed-bar evaluator compatible with replay-ledger.js runReplay({ evaluate }).
   *
   * @param {object} [options]
   * @param {object} [options.engine] FVG engine module exposing analyze()
   * @param {number|string|object} [options.threshold=70] raw or stored threshold setting (50..85; legacy >85 disables auto)
   * @param {boolean} [options.autoExecute=false] explicit opt-in for automatic paper execution
   * @param {boolean} [options.newsEvent=false] static simulated news-event flag
   * @param {(bar:object, history:readonly object[])=>boolean} [options.newsEventAtBar] optional per-bar news gate (completed history only)
   * @param {number} [options.scale=1] FVG engine synthetic price scale for stop/target calculation
   * @param {number} [options.digits=2] price rounding precision
   * @param {number} [options.lookbackBars=6] trailing completed-bar window passed to engine.analyze (>= 4)
   * @param {boolean} [options.emitNoGap=false] if true, emits Skip SignalResult even when score === 0
   */
  function createFvgEvaluator(options = {}) {
    const engine = resolveEngine(options.engine);
    const lookbackBars = options.lookbackBars ?? 6;
    if (!Number.isInteger(lookbackBars) || lookbackBars < 4) {
      throw Error('lookbackBars must be an integer >= 4.');
    }
    const scale = options.scale ?? 1;
    const digits = options.digits ?? 2;
    if (typeof scale !== 'number' || !Number.isFinite(scale) || scale <= 0) {
      throw Error('scale must be a finite number > 0.');
    }
    if (!Number.isInteger(digits) || digits < 0 || digits > 8) {
      throw Error('digits must be an integer between 0 and 8.');
    }

    const policy = thresholdMod.normalizeThresholdSetting(
      options.threshold !== undefined ? options.threshold : thresholdMod.DEFAULT_THRESHOLD,
      { autoExecute: options.autoExecute === true }
    );
    const effectiveThreshold = policy.threshold;
    const effectiveAuto = policy.autoExecute === true;
    const staticNews = Boolean(options.newsEvent);
    const newsEventAtBar = typeof options.newsEventAtBar === 'function' ? options.newsEventAtBar : null;
    const emitNoGap = Boolean(options.emitNoGap);

    function evaluate(completedHistory) {
      if (!Array.isArray(completedHistory) || completedHistory.length < lookbackBars) {
        return null;
      }
      const windowBars = completedHistory.slice(-lookbackBars);
      const latest = windowBars[windowBars.length - 1];
      const candles = windowBars.map(bar => [bar.open, bar.high, bar.low, bar.close]);
      const newsBlocked = staticNews || Boolean(newsEventAtBar && newsEventAtBar(latest, completedHistory));

      const analysis = engine.analyze(
        candles,
        effectiveAuto,
        effectiveThreshold,
        newsBlocked,
        scale,
        digits
      );

      if (!emitNoGap && analysis.score === 0) {
        return null;
      }

      // Enforce safe decision gating: never emit 'Auto paper order' unless policy allows it.
      const decision = (!effectiveAuto && analysis.decision === 'Auto paper order')
        ? 'Review'
        : analysis.decision;

      return Object.freeze({
        interfaceVersion: INTERFACE_VERSION,
        barIndex: completedHistory.length - 1,
        signalTimestampUtc: latest.closeTime,
        decision,
        score: analysis.score,
        threshold: effectiveThreshold,
        autoExecuteEnabled: effectiveAuto,
        requiresUserReview: policy.requiresUserReview,
        newsBlocked,
        direction: analysis.direction ?? null,
        entryReference: analysis.entry ?? null,
        gap: analysis.gap ? Object.freeze([...analysis.gap]) : null,
        plan: analysis.plan ? Object.freeze({ stop: analysis.plan.stop, target: analysis.plan.target }) : null,
        reasons: Object.freeze([...(analysis.reasons || [])])
      });
    }

    evaluate.policy = Object.freeze({ ...policy });
    return evaluate;
  }

  return { INTERFACE_VERSION, createFvgEvaluator };
})();

if (typeof module !== 'undefined') module.exports = Tr001FvgAdapter;
if (typeof globalThis !== 'undefined') globalThis.Tr001FvgAdapter = Tr001FvgAdapter;
