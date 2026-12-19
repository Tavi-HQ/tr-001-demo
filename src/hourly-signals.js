'use strict';
/**
 * TR-001 · hourly-signals.js (Tavi) — Hourly On-the-Hour (:00) Signal Refresh.
 *
 * Every hour on the hour the multi-strategy engine is re-evaluated on the latest released
 * candles and the result is stamped as that hour's FRESH signal. Prior-hour signals are
 * re-checked against the price path since they were issued: still-valid ones stay listed
 * below the fresh signal as "STILL VALID · <hour>"; ones whose stop or target was hit
 * (or older than the 6-hour retention window) are dropped.
 *
 * Pure, deterministic, zero DOM dependency, zero network I/O.
 * Signals never auto-execute: selecting an hourly signal only previews it.
 * CommonJS + browser global (globalThis.Tr001HourlySignals).
 */
const Tr001HourlySignals = (() => {
  const HOUR_MS = 3600000;
  const MAX_HOURLY_SNAPSHOTS = 6;      // retention window: current hour + up to 5 prior hours
  const STORAGE_PREFIX = 'tr001.hourlySignals.v1.';
  const STORAGE_VERSION = 1;

  function finite(n) { return typeof n === 'number' && Number.isFinite(n); }

  function getHourBucketMs(nowMs) {
    const t = finite(nowMs) ? nowMs : Date.now();
    return Math.floor(t / HOUR_MS) * HOUR_MS;
  }
  function getNextHourMs(nowMs) { return getHourBucketMs(nowMs) + HOUR_MS; }

  function formatCountdown(ms) {
    const total = Math.max(0, Math.ceil((finite(ms) ? ms : 0) / 1000));
    const m = Math.floor(total / 60);
    const s = total % 60;
    return m > 0 ? m + 'm ' + s + 's' : s + 's';
  }

  function shouldRefreshHourlySignals(lastCycleHourMs, nowMs) {
    if (lastCycleHourMs === null || lastCycleHourMs === undefined || !finite(lastCycleHourMs)) return true;
    return getHourBucketMs(nowMs) > lastCycleHourMs;
  }

  /** Local-time top-of-hour label, e.g. "8:00 PM". */
  function formatHourLabel(ms, locale) {
    if (!finite(ms)) return '—';
    try {
      return new Date(ms).toLocaleTimeString(locale || undefined, { hour: 'numeric', minute: '2-digit' }).replace(/\u202f/g, ' ');
    } catch (_) {
      const d = new Date(ms); let h = d.getHours(); const ap = h >= 12 ? 'PM' : 'AM'; h = h % 12 || 12;
      return h + ':00 ' + ap;
    }
  }

  function scheduleText(cycleHourMs, nowMs) {
    const next = getNextHourMs(nowMs);
    const updated = finite(cycleHourMs) ? 'Updated ' + formatHourLabel(cycleHourMs) : 'Waiting for first hourly signal';
    return 'Hourly signals (:00) · ' + updated + ' · Next refresh in ' + formatCountdown(next - nowMs) + ' (' + formatHourLabel(next) + ')';
  }

  function plain(x) { return x === undefined ? undefined : JSON.parse(JSON.stringify(x)); }

  /** Build one hourly snapshot from a multi-strategy evaluation of the latest released completed bar. */
  function createHourlySnapshot({ evaluation, symbol, timeframe = '1m', sessionMode = 'market', nowMs = Date.now(), cycleHourMs } = {}) {
    if (!evaluation) return null;
    const hour = finite(cycleHourMs) ? cycleHourMs : getHourBucketMs(nowMs);
    const sig = plain(evaluation);
    return {
      cycleHourMs: hour,
      cycleHourUtc: new Date(hour).toISOString(),
      createdAtMs: nowMs,
      symbol, timeframe, sessionMode,
      signal: {
        ...sig,
        id: 'hourly-' + symbol + '-' + timeframe + '-' + hour,
        cycleHourMs: hour,
        hourly: true
      }
    };
  }

  function barOpenMs(b) {
    if (!b) return NaN;
    if (finite(b.timeMs)) return b.timeMs;
    if (finite(b.time)) return b.time * 1000;
    return Date.parse(b.timestampUtc || b.timestamp || '');
  }

  /**
   * Still valid = has a direction + stop + target, within the retention window, and neither the
   * stop nor the target has been touched by any released bar after the signal's bar (or by the
   * current released price).
   */
  function checkPriorSignalValidity(snapshot, { bars = [], lastPrice = null, currentHourMs, timeframeMs = 60000 } = {}) {
    if (!snapshot || !snapshot.signal) return { valid: false, reason: 'NO_SIGNAL' };
    const age = currentHourMs - snapshot.cycleHourMs;
    if (!(age > 0)) return { valid: false, reason: 'NOT_PRIOR' };
    if (age >= MAX_HOURLY_SNAPSHOTS * HOUR_MS) return { valid: false, reason: 'EXPIRED' };
    const s = snapshot.signal;
    const stop = s.plan ? s.plan.stop : null;
    const target = s.plan ? s.plan.target : null;
    if (!s.direction || !finite(stop) || !finite(target)) return { valid: false, reason: 'NO_PLAN' };
    const long = s.direction === 'Long';
    const sigBarOpen = Date.parse(s.signalTimestampUtc || '');
    for (const b of bars || []) {
      const open = barOpenMs(b);
      // Only bars strictly after the bar the signal was evaluated on.
      if (finite(sigBarOpen) && finite(open) && open <= sigBarOpen) continue;
      const hi = Number(b.high), lo = Number(b.low);
      if (long ? (finite(lo) && lo <= stop) : (finite(hi) && hi >= stop)) return { valid: false, reason: 'STOP_HIT' };
      if (long ? (finite(hi) && hi >= target) : (finite(lo) && lo <= target)) return { valid: false, reason: 'TARGET_HIT' };
    }
    if (finite(lastPrice)) {
      if (long ? lastPrice <= stop : lastPrice >= stop) return { valid: false, reason: 'STOP_HIT' };
      if (long ? lastPrice >= target : lastPrice <= target) return { valid: false, reason: 'TARGET_HIT' };
    }
    return { valid: true, reason: null };
  }

  function sortNewestFirst(list) {
    return (list || []).filter(x => x && finite(x.cycleHourMs)).slice().sort((a, b) => b.cycleHourMs - a.cycleHourMs);
  }

  /**
   * Hourly rollover: put the fresh snapshot for the current hour at the top (never duplicating the
   * same hour) and keep only still-valid prior-hour snapshots below it.
   */
  function rolloverHourlyHistory(history, freshSnapshot, ctx = {}) {
    const current = freshSnapshot ? freshSnapshot.cycleHourMs : ctx.currentHourMs;
    const seen = new Set();
    const kept = [];
    for (const h of sortNewestFirst(history)) {
      if (h.cycleHourMs >= current || seen.has(h.cycleHourMs)) continue;
      seen.add(h.cycleHourMs);
      if (checkPriorSignalValidity(h, { ...ctx, currentHourMs: current }).valid) kept.push(h);
    }
    const out = freshSnapshot ? [freshSnapshot, ...kept] : kept;
    return out.slice(0, MAX_HOURLY_SNAPSHOTS);
  }

  /** Annotate for display: current hour = FRESH, prior kept hours = STILL VALID. */
  function decorateHourlyHistory(history, nowMs) {
    const current = getHourBucketMs(nowMs);
    return sortNewestFirst(history).map(h => {
      const isCurrent = h.cycleHourMs === current;
      const label = formatHourLabel(h.cycleHourMs);
      return {
        ...h,
        cycleStatus: isCurrent ? 'fresh' : 'still-valid',
        cycleBadge: (isCurrent ? 'FRESH · ' : 'STILL VALID · ') + label,
        cycleDetail: isCurrent ? 'CURRENT HOUR · FRESH' : 'STILL VALID',
        signal: { ...h.signal, cycleStatus: isCurrent ? 'fresh' : 'still-valid' }
      };
    });
  }

  function storageKey(sessionMode, symbol, timeframe) {
    return STORAGE_PREFIX + (sessionMode || 'market') + '.' + symbol + '.' + (timeframe || '1m');
  }
  function loadHourlyHistory(storage, sessionMode, symbol, timeframe) {
    if (!storage) return [];
    try {
      const raw = storage.getItem(storageKey(sessionMode, symbol, timeframe));
      if (!raw) return [];
      const obj = JSON.parse(raw);
      if (!obj || obj.version !== STORAGE_VERSION || !Array.isArray(obj.history)) return [];
      return sortNewestFirst(obj.history.filter(h => h && h.signal && h.symbol === symbol)).slice(0, MAX_HOURLY_SNAPSHOTS);
    } catch (_) { return []; }
  }
  function saveHourlyHistory(storage, sessionMode, symbol, timeframe, history, nowMs = Date.now()) {
    if (!storage) return false;
    try {
      storage.setItem(storageKey(sessionMode, symbol, timeframe), JSON.stringify({
        version: STORAGE_VERSION, savedAtMs: nowMs, history: sortNewestFirst(history).slice(0, MAX_HOURLY_SNAPSHOTS)
      }));
      return true;
    } catch (_) { return false; }
  }

  /**
   * Reconcile saved history with "now":
   *  - current hour already saved  → restore it unchanged (mid-hour reload);
   *  - otherwise, if an evaluation is available → create this hour's fresh snapshot and roll over;
   *  - otherwise (bars not loaded yet) → leave history as is, pending = true.
   */
  function reconcileHourlyHistory({ history = [], evaluation = null, symbol, timeframe = '1m', sessionMode = 'market', nowMs = Date.now(), bars = [], lastPrice = null, timeframeMs = 60000 } = {}) {
    const current = getHourBucketMs(nowMs);
    const sorted = sortNewestFirst(history).filter(h => h.cycleHourMs <= current);
    const hasCurrent = sorted.some(h => h.cycleHourMs === current);
    if (hasCurrent) return { history: sorted, refreshed: false, restored: true, cycleHourMs: current };
    if (!evaluation) return { history: sorted, refreshed: false, restored: false, pending: true, cycleHourMs: sorted.length ? sorted[0].cycleHourMs : null };
    const fresh = createHourlySnapshot({ evaluation, symbol, timeframe, sessionMode, nowMs, cycleHourMs: current });
    const next = rolloverHourlyHistory(sorted, fresh, { bars, lastPrice, currentHourMs: current, timeframeMs });
    return { history: next, refreshed: true, restored: false, cycleHourMs: current };
  }

  return {
    HOUR_MS, MAX_HOURLY_SNAPSHOTS, STORAGE_PREFIX,
    getHourBucketMs, getNextHourMs, formatCountdown, shouldRefreshHourlySignals,
    formatHourLabel, scheduleText,
    createHourlySnapshot, checkPriorSignalValidity, rolloverHourlyHistory, decorateHourlyHistory,
    storageKey, loadHourlyHistory, saveHourlyHistory, reconcileHourlyHistory
  };
})();
if (typeof module !== 'undefined') module.exports = Tr001HourlySignals;
if (typeof globalThis !== 'undefined') globalThis.Tr001HourlySignals = Tr001HourlySignals;
