'use strict';
/**
 * TR-001 · multi-strategy.js (Tavi) — Milestone 2
 *
 * Transparent MULTI-METHOD trade-quality evaluator. TR-001 does NOT rely on
 * Fair Value Gaps alone: five independent analysis methods are scored and
 * combined into one Composite Trade-Quality Score (0..100):
 *
 *   1. fvg         Fair Value Gap imbalance zones, proximity & mitigation
 *   2. structure   Market structure & trend: EMA 9/21/50 + swing BOS + HH/HL / LH/LL
 *   3. momentum    RSI 14 + MACD (12/26/9) histogram slope
 *   4. liquidity   Volume spike vs rolling average + swing liquidity sweeps
 *   5. volatility  ATR 14 stop/target placement + minimum reward:risk gate
 *
 * Hard invariants:
 *   - Zero lookahead: evaluateAt(bars, i) reads ONLY bars 0..i (it slices first).
 *     Swing pivots are only "confirmed" once their right-side bars are <= i.
 *   - Threshold policy: the pass/fail gate uses src/threshold.js, so the applied
 *     threshold is always within the 50..85 cap; legacy values > 85 are clamped
 *     to 85, flagged for review and never enable automation.
 *   - Signals only. This module never places orders (paper or otherwise).
 *
 * Zero dependencies. CommonJS + browser global (globalThis.Tr001MultiStrategy).
 */
const Tr001MultiStrategy = (() => {
  const thresholdMod = typeof require === 'function'
    ? require('./threshold.js')
    : globalThis.Tr001Threshold;

  const INTERFACE_VERSION = 'tr001-interfaces-v1';
  const STRATEGY_ID = 'multi-strategy-v1';

  const DEFAULT_WEIGHTS = Object.freeze({ fvg: 0.25, structure: 0.25, momentum: 0.20, liquidity: 0.15, volatility: 0.15 });
  const METHOD_NAMES = Object.freeze({
    fvg: 'Fair Value Gap',
    structure: 'Market Structure & Trend (EMA 9/21/50 + BOS)',
    momentum: 'Momentum & Mean Reversion (RSI 14 + MACD)',
    liquidity: 'Liquidity & Volume Confirmation',
    volatility: 'Volatility & Risk-Reward (ATR 14)'
  });
  const MIN_BARS = 30;
  const DEFAULTS = Object.freeze({
    pivotLeft: 2,
    pivotRight: 2,
    volumeLookback: 20,
    volumeSpikeRatio: 1.5,
    atrPeriod: 14,
    stopAtrMultiple: 1.5,
    targetRMultiple: 2,
    minRiskReward: 1.5,
    minConfluence: 2,
    fvgLookback: 30
  });

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const round2 = n => Math.round(n * 100) / 100;
  const finite = n => typeof n === 'number' && Number.isFinite(n);
  const positive = n => finite(n) && n > 0;

  /** Accept contract bars ({timestampUtc|timestamp, open, high, low, close, volume}) or [o,h,l,c(,v)] tuples. */
  function normalizeBar(raw, idx) {
    let b;
    if (Array.isArray(raw)) b = { open: raw[0], high: raw[1], low: raw[2], close: raw[3], volume: raw[4] };
    else if (raw && typeof raw === 'object') b = raw;
    else throw Error('Invalid bar at index ' + idx);
    const { open, high, low, close } = b;
    if (![open, high, low, close].every(positive) || low > Math.min(open, close) || high < Math.max(open, close)) {
      throw Error('Invalid OHLC at index ' + idx);
    }
    const volume = b.volume === undefined || b.volume === null ? 0 : b.volume;
    if (!finite(volume) || volume < 0) throw Error('Invalid volume at index ' + idx);
    return { timestampUtc: b.timestampUtc ?? b.timestamp ?? null, open, high, low, close, volume };
  }

  // ---------- indicators (each value at index k depends only on inputs 0..k) ----------
  function ema(values, period) {
    const out = new Array(values.length).fill(null);
    if (values.length < period) return out;
    let sum = 0;
    for (let i = 0; i < period; i++) sum += values[i];
    let prev = sum / period;
    out[period - 1] = prev;
    const k = 2 / (period + 1);
    for (let i = period; i < values.length; i++) { prev = values[i] * k + prev * (1 - k); out[i] = prev; }
    return out;
  }

  function rsi(closes, period = 14) {
    const out = new Array(closes.length).fill(null);
    if (closes.length <= period) return out;
    let gain = 0, loss = 0;
    for (let i = 1; i <= period; i++) { const d = closes[i] - closes[i - 1]; if (d > 0) gain += d; else loss -= d; }
    let ag = gain / period, al = loss / period;
    const val = () => (al === 0 ? (ag === 0 ? 50 : 100) : 100 - 100 / (1 + ag / al));
    out[period] = val();
    for (let i = period + 1; i < closes.length; i++) {
      const d = closes[i] - closes[i - 1];
      ag = (ag * (period - 1) + Math.max(d, 0)) / period;
      al = (al * (period - 1) + Math.max(-d, 0)) / period;
      out[i] = val();
    }
    return out;
  }

  function macd(closes, fast = 12, slow = 26, signalPeriod = 9) {
    const ef = ema(closes, fast), es = ema(closes, slow);
    const line = closes.map((_, i) => (ef[i] !== null && es[i] !== null ? ef[i] - es[i] : null));
    const firstIdx = line.findIndex(v => v !== null);
    const signal = new Array(closes.length).fill(null);
    const hist = new Array(closes.length).fill(null);
    if (firstIdx >= 0) {
      const sig = ema(line.slice(firstIdx), signalPeriod);
      sig.forEach((v, j) => { signal[firstIdx + j] = v; });
      for (let i = 0; i < closes.length; i++) if (line[i] !== null && signal[i] !== null) hist[i] = line[i] - signal[i];
    }
    return { line, signal, hist };
  }

  function atr(bars, period = 14) {
    const out = new Array(bars.length).fill(null);
    if (!bars.length) return out;
    const tr = bars.map((b, i) => i === 0 ? b.high - b.low
      : Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close)));
    if (bars.length < period) return out;
    let prev = tr.slice(0, period).reduce((a, v) => a + v, 0) / period;
    out[period - 1] = prev;
    for (let i = period; i < bars.length; i++) { prev = (prev * (period - 1) + tr[i]) / period; out[i] = prev; }
    return out;
  }

  /**
   * Confirmed swing pivots. A pivot at k is only reported with confirmedAt = k + right,
   * and callers must filter confirmedAt <= i, so no future bar beyond i is ever used.
   */
  function findSwings(bars, left = 2, right = 2) {
    const highs = [], lows = [];
    for (let k = left; k + right < bars.length; k++) {
      let isHigh = true, isLow = true;
      for (let j = k - left; j <= k + right; j++) {
        if (j === k) continue;
        if (bars[j].high >= bars[k].high) isHigh = false;
        if (bars[j].low <= bars[k].low) isLow = false;
      }
      if (isHigh) highs.push({ index: k, price: bars[k].high, confirmedAt: k + right });
      if (isLow) lows.push({ index: k, price: bars[k].low, confirmedAt: k + right });
    }
    return { highs, lows };
  }

  /** All three-candle Fair Value Gaps whose third candle is at index <= bars.length-1. */
  function findFvgs(bars) {
    const zones = [];
    for (let j = 2; j < bars.length; j++) {
      const a = bars[j - 2], c = bars[j];
      let zone = null;
      if (c.low > a.high) zone = { type: 'bullish', lower: a.high, upper: c.low, formedAt: j };
      else if (c.high < a.low) zone = { type: 'bearish', lower: c.high, upper: a.low, formedAt: j };
      if (!zone) continue;
      zone.mitigated = false; zone.touched = false; zone.mitigatedAt = null;
      for (let k = j + 1; k < bars.length; k++) {
        const b = bars[k];
        if (zone.type === 'bullish') {
          if (b.low <= zone.upper) zone.touched = true;
          if (b.low <= zone.lower) { zone.mitigated = true; zone.mitigatedAt = k; break; }
        } else {
          if (b.high >= zone.lower) zone.touched = true;
          if (b.high >= zone.upper) { zone.mitigated = true; zone.mitigatedAt = k; break; }
        }
      }
      zones.push(zone);
    }
    return zones;
  }

  const method = (id, bias, score, weight, reason, extra = {}) => ({
    id, name: METHOD_NAMES[id], bias, score: round2(clamp(score, 0, 100)), weight, reason, ...extra
  });

  // ---------- method 1: Fair Value Gap ----------
  function analyzeFvg(bars, atrNow, cfg) {
    const i = bars.length - 1, close = bars[i].close;
    const zones = findFvgs(bars).filter(z => z.formedAt >= i - cfg.fvgLookback);
    const open = zones.filter(z => !z.mitigated);
    const tol = positive(atrNow) ? atrNow : close * 0.002;
    let best = null;
    for (const z of open) {
      let prox;
      if (close >= z.lower && close <= z.upper) prox = 1;            // price inside the zone
      else {
        const dist = close > z.upper ? close - z.upper : z.lower - close;
        // Bullish zones act as support from above; bearish zones as resistance from below.
        const correctSide = z.type === 'bullish' ? close > z.upper : close < z.lower;
        prox = correctSide ? clamp(1 - dist / (2 * tol), 0, 1) * 0.85 : 0.1;
      }
      const recency = clamp(1 - (i - z.formedAt) / (cfg.fvgLookback + 1), 0.3, 1);
      const s = 100 * (0.35 + 0.65 * prox) * recency * (z.touched ? 0.9 : 1);
      if (!best || s > best.s) best = { z, s, prox };
    }
    if (!best) {
      return method('fvg', 'neutral', 0, cfg.weights.fvg, zones.length
        ? 'All recent Fair Value Gaps are mitigated; no active imbalance.'
        : 'No Fair Value Gap detected in the recent window.', { zones });
    }
    const bias = best.z.type === 'bullish' ? 'bullish' : 'bearish';
    const where = best.prox === 1 ? 'price is inside the zone' : 'price is ' + (best.prox > 0.3 ? 'near' : 'away from') + ' the zone';
    return method('fvg', bias, best.s, cfg.weights.fvg,
      best.z.type + ' FVG [' + round2(best.z.lower) + ', ' + round2(best.z.upper) + '] formed ' + (i - best.z.formedAt) +
      ' bar(s) ago, unmitigated; ' + where + '.', { zones, activeZone: best.z });
  }

  // ---------- method 2: market structure & trend ----------
  function analyzeStructure(bars, ind, cfg) {
    const i = bars.length - 1, close = bars[i].close;
    const e9 = ind.ema9[i], e21 = ind.ema21[i], e50 = ind.ema50[i];
    const swings = findSwings(bars, cfg.pivotLeft, cfg.pivotRight);
    const sh = swings.highs.filter(p => p.confirmedAt <= i);
    const sl = swings.lows.filter(p => p.confirmedAt <= i);
    let bull = 0, bear = 0;
    const notes = [];
    if (e9 !== null && e21 !== null && e50 !== null) {
      if (e9 > e21 && e21 > e50) { bull += 40; notes.push('EMA 9 > 21 > 50 (uptrend alignment)'); }
      else if (e9 < e21 && e21 < e50) { bear += 40; notes.push('EMA 9 < 21 < 50 (downtrend alignment)'); }
      else if (e9 > e21) { bull += 15; notes.push('EMA 9 above EMA 21 (mixed)'); }
      else if (e9 < e21) { bear += 15; notes.push('EMA 9 below EMA 21 (mixed)'); }
      if (close > e50) bull += 10; else if (close < e50) bear += 10;
    } else if (e9 !== null && e21 !== null) {
      if (e9 > e21) { bull += 20; notes.push('EMA 9 above EMA 21'); } else if (e9 < e21) { bear += 20; notes.push('EMA 9 below EMA 21'); }
    }
    let hhhl = 'undetermined';
    if (sh.length >= 2 && sl.length >= 2) {
      const hh = sh.at(-1).price > sh.at(-2).price, hl = sl.at(-1).price > sl.at(-2).price;
      const lh = sh.at(-1).price < sh.at(-2).price, ll = sl.at(-1).price < sl.at(-2).price;
      if (hh && hl) { bull += 25; hhhl = 'higher highs & higher lows'; }
      else if (lh && ll) { bear += 25; hhhl = 'lower highs & lower lows'; }
      else hhhl = 'mixed swings';
      notes.push('Swing structure: ' + hhhl);
    }
    let bos = null;
    // Break of structure: close beyond the most recent confirmed swing formed BEFORE this bar.
    const lastHigh = [...sh].reverse().find(p => p.index < i);
    const lastLow = [...sl].reverse().find(p => p.index < i);
    if (lastHigh && close > lastHigh.price) { bull += 25; bos = 'bullish'; notes.push('Bullish BOS: close above swing high ' + round2(lastHigh.price)); }
    else if (lastLow && close < lastLow.price) { bear += 25; bos = 'bearish'; notes.push('Bearish BOS: close below swing low ' + round2(lastLow.price)); }
    const bias = bull - bear >= 15 ? 'bullish' : bear - bull >= 15 ? 'bearish' : 'neutral';
    const score = bias === 'bullish' ? bull : bias === 'bearish' ? bear : Math.max(bull, bear) * 0.5;
    return method('structure', bias, score, cfg.weights.structure, notes.join('; ') || 'Not enough history for trend/structure.',
      { swingHighs: sh, swingLows: sl, bos, structureLabel: hhhl, ema: { ema9: e9, ema21: e21, ema50: e50 } });
  }

  // ---------- method 3: momentum & mean reversion ----------
  function analyzeMomentum(bars, ind, cfg) {
    const i = bars.length - 1;
    const r = ind.rsi[i], h = ind.macd.hist[i], hp = ind.macd.hist[i - 1];
    if (r === null || r === undefined || h === null || h === undefined || hp === null || hp === undefined) {
      return method('momentum', 'neutral', 0, cfg.weights.momentum, 'Not enough history for RSI 14 / MACD.');
    }
    const slope = h - hp;
    let bull = 0, bear = 0;
    const notes = ['RSI 14 = ' + round2(r), 'MACD histogram ' + (slope > 0 ? 'rising' : slope < 0 ? 'falling' : 'flat')];
    if (r <= 30) { bull += 45; notes.push('oversold (mean-reversion up)'); }
    else if (r >= 70) { bear += 45; notes.push('overbought (mean-reversion down)'); }
    else if (r >= 55) bull += 35;
    else if (r <= 45) bear += 35;
    if (h > 0) bull += 20; else if (h < 0) bear += 20;
    if (slope > 0) bull += 25; else if (slope < 0) bear += 25;
    // Overbought with rising momentum is not a short; oversold with falling momentum is not a long.
    if (r >= 70 && slope > 0) bear *= 0.5;
    if (r <= 30 && slope < 0) bull *= 0.5;
    const bias = bull - bear >= 15 ? 'bullish' : bear - bull >= 15 ? 'bearish' : 'neutral';
    const score = bias === 'bullish' ? bull : bias === 'bearish' ? bear : Math.max(bull, bear) * 0.5;
    return method('momentum', bias, score, cfg.weights.momentum, notes.join('; ') + '.', { rsi: r, macdHist: h, macdSlope: slope });
  }

  // ---------- method 4: liquidity & volume ----------
  function analyzeLiquidity(bars, cfg) {
    const i = bars.length - 1, b = bars[i];
    const notes = [];
    let bull = 0, bear = 0, ratio = null;
    if (i >= cfg.volumeLookback) {
      let sum = 0;
      for (let k = i - cfg.volumeLookback; k < i; k++) sum += bars[k].volume;
      const avg = sum / cfg.volumeLookback;
      if (avg > 0) {
        ratio = b.volume / avg;
        notes.push('Volume ' + round2(ratio) + 'x its ' + cfg.volumeLookback + '-bar average');
        if (ratio >= cfg.volumeSpikeRatio) {
          if (b.close > b.open) { bull += 40; notes.push('bullish volume spike'); }
          else if (b.close < b.open) { bear += 40; notes.push('bearish volume spike'); }
        } else if (ratio >= 1.1) {
          if (b.close > b.open) bull += 15; else if (b.close < b.open) bear += 15;
        }
      } else notes.push('No volume data');
    } else notes.push('Not enough volume history');
    const swings = findSwings(bars, cfg.pivotLeft, cfg.pivotRight);
    // Liquidity levels must be confirmed before the current bar.
    const priorLow = [...swings.lows].reverse().find(p => p.confirmedAt < i);
    const priorHigh = [...swings.highs].reverse().find(p => p.confirmedAt < i);
    let sweep = null;
    // Look for a sweep on the current or previous bar (recent stop run).
    for (let k = Math.max(1, i - 1); k <= i && !sweep; k++) {
      const c = bars[k];
      const lo = [...swings.lows].reverse().find(p => p.confirmedAt < k);
      const hi = [...swings.highs].reverse().find(p => p.confirmedAt < k);
      if (lo && c.low < lo.price && c.close > lo.price) sweep = { side: 'sell-side', level: lo.price, index: k };
      else if (hi && c.high > hi.price && c.close < hi.price) sweep = { side: 'buy-side', level: hi.price, index: k };
    }
    if (sweep && sweep.side === 'sell-side') { bull += 50; notes.push('Sell-side liquidity sweep below ' + round2(sweep.level) + ' and reclaim (bullish)'); }
    else if (sweep && sweep.side === 'buy-side') { bear += 50; notes.push('Buy-side liquidity sweep above ' + round2(sweep.level) + ' and rejection (bearish)'); }
    const bias = bull - bear >= 15 ? 'bullish' : bear - bull >= 15 ? 'bearish' : 'neutral';
    const score = bias === 'bullish' ? bull : bias === 'bearish' ? bear : Math.max(bull, bear) * 0.5;
    return method('liquidity', bias, score, cfg.weights.liquidity, notes.join('; ') + '.', {
      volumeRatio: ratio, sweep,
      liquidityLevels: { swingHigh: priorHigh ? priorHigh.price : null, swingLow: priorLow ? priorLow.price : null }
    });
  }

  // ---------- method 5: volatility & risk-reward ----------
  function buildPlan(bars, direction, atrNow, structure, cfg, digits) {
    const i = bars.length - 1, entry = bars[i].close;
    const round = p => Number(p.toFixed(digits));
    if (!positive(atrNow) || !direction) return null;
    const buf = 0.25 * atrNow;
    let stop;
    if (direction === 'Long') {
      const lows = structure.swingLows.filter(p => p.price < entry);
      const swing = lows.length ? lows.at(-1).price - buf : -Infinity;
      stop = Math.max(entry - cfg.stopAtrMultiple * atrNow, swing > 0 ? swing : -Infinity);
      if (entry - stop < 0.5 * atrNow) stop = entry - 0.5 * atrNow; // never a meaninglessly tight stop
    } else {
      const highs = structure.swingHighs.filter(p => p.price > entry);
      const swing = highs.length ? highs.at(-1).price + buf : Infinity;
      stop = Math.min(entry + cfg.stopAtrMultiple * atrNow, swing);
      if (stop - entry < 0.5 * atrNow) stop = entry + 0.5 * atrNow;
    }
    const risk = Math.abs(entry - stop);
    const target = direction === 'Long' ? entry + cfg.targetRMultiple * risk : entry - cfg.targetRMultiple * risk;
    stop = round(stop);
    const rr = Math.abs(entry - stop) > 0 ? Math.abs(target - entry) / Math.abs(entry - stop) : 0;
    return { entry: round(entry), stop, target: round(target), riskReward: round2(rr), atr: atrNow };
  }

  function analyzeVolatility(bars, atrNow, plan, cfg) {
    const i = bars.length - 1, close = bars[i].close;
    if (!positive(atrNow)) return method('volatility', 'neutral', 0, cfg.weights.volatility, 'Not enough history for ATR 14.', { plan: null });
    const atrPct = atrNow / close * 100;
    let score = 50;
    const notes = ['ATR 14 = ' + round2(atrNow) + ' (' + round2(atrPct) + '% of price)'];
    if (atrPct < 0.02) { score -= 30; notes.push('volatility too low for a clean setup'); }
    else if (atrPct > 5) { score -= 20; notes.push('volatility unusually high'); }
    else score += 10;
    let bias = 'neutral';
    if (plan) {
      notes.push('plan R:R ' + plan.riskReward.toFixed(2) + ' (minimum ' + cfg.minRiskReward + ')');
      if (plan.riskReward >= cfg.minRiskReward) score += 40; else { score -= 30; notes.push('below minimum R:R'); }
    }
    return method('volatility', bias, score, cfg.weights.volatility, notes.join('; ') + '.', { plan, atr: atrNow, atrPct });
  }

  function resolveConfig(options) {
    const cfg = { ...DEFAULTS, ...options };
    cfg.weights = { ...DEFAULT_WEIGHTS, ...(options.weights || {}) };
    const sum = Object.values(cfg.weights).reduce((a, v) => a + v, 0);
    if (!(sum > 0)) throw Error('weights must sum to a positive number');
    for (const k of Object.keys(cfg.weights)) cfg.weights[k] = cfg.weights[k] / sum;
    cfg.digits = Number.isInteger(options.digits) ? options.digits : null; // null => auto from price scale
    return cfg;
  }

  /**
   * Evaluate multi-method trade quality at bar index (default: last bar).
   * Uses strictly bars[0..index].
   */
  function evaluateAt(bars, index, options = {}) {
    if (!Array.isArray(bars) || !bars.length) throw Error('bars must be a non-empty array');
    const i = index === undefined || index === null ? bars.length - 1 : index;
    if (!Number.isInteger(i) || i < 0 || i >= bars.length) throw Error('index out of range');
    const cfg = resolveConfig(options);
    const hist = bars.slice(0, i + 1).map(normalizeBar);
    const policy = thresholdMod.normalizeThresholdSetting(
      options.threshold !== undefined ? options.threshold : thresholdMod.DEFAULT_THRESHOLD,
      { autoExecute: options.autoExecute === true });
    const threshold = policy.threshold;
    const n = hist.length, last = hist[n - 1];
    const closes = hist.map(b => b.close);
    const ind = { ema9: ema(closes, 9), ema21: ema(closes, 21), ema50: ema(closes, 50), rsi: rsi(closes, 14), macd: macd(closes), atr: atr(hist, cfg.atrPeriod) };
    const atrNow = ind.atr[n - 1];

    const fvg = analyzeFvg(hist, atrNow, cfg);
    const structure = analyzeStructure(hist, ind, cfg);
    const momentum = analyzeMomentum(hist, ind, cfg);
    const liquidity = analyzeLiquidity(hist, cfg);

    // Direction from the four directional methods (weighted vote). Volatility confirms quality, not direction.
    const directional = [fvg, structure, momentum, liquidity];
    let vote = 0;
    for (const m of directional) vote += (m.bias === 'bullish' ? 1 : m.bias === 'bearish' ? -1 : 0) * m.score * m.weight;
    const direction = vote > 1e-9 ? 'Long' : vote < -1e-9 ? 'Short' : null;
    const want = direction === 'Long' ? 'bullish' : direction === 'Short' ? 'bearish' : null;

    const digits = cfg.digits !== null ? cfg.digits : (last.close < 20 ? 5 : 2);
    const plan = buildPlan(hist, direction, atrNow, structure, cfg, digits);
    const volatility = analyzeVolatility(hist, atrNow, plan, cfg);
    if (plan && direction) volatility.bias = want; // confirms the chosen direction when R:R is acceptable
    if (plan && plan.riskReward < cfg.minRiskReward) volatility.bias = 'neutral';

    const methods = [fvg, structure, momentum, liquidity, volatility];
    let composite = 0, confluence = 0, opposing = 0;
    for (const m of methods) {
      let aligned;
      if (!want) aligned = 0;
      else if (m.bias === want) aligned = m.score;
      else if (m.bias === 'neutral') aligned = m.id === 'volatility' ? m.score * 0.5 : m.score * 0.3;
      else aligned = 0;
      m.contribution = round2(aligned * m.weight);
      m.aligned = Boolean(want && m.bias === want);
      composite += aligned * m.weight;
      if (m.aligned && m.id !== 'volatility') confluence++;
      if (want && m.bias !== 'neutral' && m.bias !== want) opposing++;
    }
    composite = round2(clamp(composite, 0, 100));

    const rejectedReasons = [];
    if (n < MIN_BARS) rejectedReasons.push('INSUFFICIENT_HISTORY: need at least ' + MIN_BARS + ' completed bars, have ' + n);
    if (!direction) rejectedReasons.push('NO_DIRECTION: methods give no net directional bias');
    if (composite < threshold) rejectedReasons.push('BELOW_THRESHOLD: composite ' + composite + ' < threshold ' + threshold);
    if (confluence < cfg.minConfluence) rejectedReasons.push('LOW_CONFLUENCE: ' + confluence + ' directional method(s) agree, need ' + cfg.minConfluence);
    if (!plan) rejectedReasons.push('NO_PLAN: ATR stop/target unavailable');
    else if (plan.riskReward < cfg.minRiskReward) rejectedReasons.push('LOW_RISK_REWARD: ' + plan.riskReward + ' < ' + cfg.minRiskReward);
    if (policy.requiresUserReview) rejectedReasons.push('THRESHOLD_REVIEW_REQUIRED: stored threshold was legacy/invalid; clamped to ' + threshold);
    const passed = rejectedReasons.length === 0;
    const autoOk = passed && policy.autoExecute === true;

    return Object.freeze({
      interfaceVersion: INTERFACE_VERSION,
      strategyId: STRATEGY_ID,
      barIndex: i,
      barsUsed: n,
      signalTimestampUtc: last.timestampUtc,
      direction,
      compositeScore: composite,
      score: composite,
      threshold,
      thresholdPolicy: Object.freeze({ ...policy }),
      confluenceCount: confluence,
      opposingCount: opposing,
      methods: Object.freeze(methods.map(m => Object.freeze({ ...m }))),
      plan: plan ? Object.freeze({ stop: plan.stop, target: plan.target }) : null,
      entryReference: plan ? plan.entry : last.close,
      riskReward: plan ? plan.riskReward : null,
      atr: positive(atrNow) ? atrNow : null,
      passed,
      rejectedReasons: Object.freeze(rejectedReasons),
      decision: passed ? (autoOk ? 'Auto paper order' : 'Review') : 'Skip',
      autoExecuteEnabled: policy.autoExecute === true,
      overlays: Object.freeze({
        fvgZones: Object.freeze((fvg.zones || []).map(z => Object.freeze({ ...z }))),
        swingHighs: Object.freeze(structure.swingHighs.map(p => Object.freeze({ ...p }))),
        swingLows: Object.freeze(structure.swingLows.map(p => Object.freeze({ ...p }))),
        liquidityLevels: Object.freeze({ ...liquidity.liquidityLevels }),
        bos: structure.bos
      })
    });
  }

  /** Indicator series for charting (causal; value k uses bars 0..k). */
  function indicatorSeries(bars) {
    const hist = bars.map(normalizeBar);
    const closes = hist.map(b => b.close);
    return { ema9: ema(closes, 9), ema21: ema(closes, 21), ema50: ema(closes, 50), rsi: rsi(closes, 14), atr: atr(hist, 14), macd: macd(closes) };
  }

  /**
   * Scan completed bars and collect detected signals (direction present and composite >= minScore).
   * Each signal at bar i is evaluated with bars 0..i only.
   */
  function scanSignals(bars, options = {}) {
    const minScore = options.minScore ?? 50;
    const out = [];
    let prevDir = null;
    for (let i = MIN_BARS - 1; i < bars.length; i++) {
      const r = evaluateAt(bars, i, options);
      if (r.direction && r.compositeScore >= minScore) {
        if (r.direction !== prevDir || options.includeConsecutive) out.push(r);
        prevDir = r.direction;
      } else prevDir = null;
    }
    return out;
  }

  return {
    INTERFACE_VERSION, STRATEGY_ID, DEFAULT_WEIGHTS, METHOD_NAMES, MIN_BARS, DEFAULTS,
    normalizeBar, ema, rsi, macd, atr, findSwings, findFvgs,
    evaluateAt, indicatorSeries, scanSignals
  };
})();
if (typeof module !== 'undefined') module.exports = Tr001MultiStrategy;
if (typeof globalThis !== 'undefined') globalThis.Tr001MultiStrategy = Tr001MultiStrategy;
