'use strict';
/**
 * TR-001 · risk-drawdown.js (Tavi)
 *
 * Daily realized P&L, configurable daily loss lock, and dual drawdown tracking.
 *
 * Closed-trade drawdown vs marked-to-market equity drawdown are tracked
 * SEPARATELY:
 *   - closedTrade*: derived only from realized balance after closed trades
 *     (balance = startingBalance + cumulative realized P&L incl. costs).
 *   - equity* / markedToMarket*: derived from equity = realized balance +
 *     unrealized P&L, sampled on every mark (bar close / quote) and every
 *     closed trade. Includes open adverse excursion.
 *
 * Daily loss lock:
 *   - The trading day is the UTC date (YYYY-MM-DD) of the event timestamp by
 *     default; an optional sessionDateOf(timestampUtc) lets a caller supply a
 *     session calendar later.
 *   - dailyRealizedPnl accumulates realized (net-of-cost) P&L of trades closed
 *     on that day.
 *   - The lock triggers when dailyRealizedPnl <= -dailyLossLimit (reaches or
 *     exceeds the limit). Once locked, new entries are blocked for the rest of
 *     that trading day. Open positions are NOT force-closed by this module.
 *   - A new trading day resets dailyRealizedPnl and the lock.
 *
 * Realized P&L input: pass net realized P&L. If a FillRecord-style record is
 * given ({ grossPnl, commission, slippageCost }), net = grossPnl - commission -
 * slippageCost is computed so costs are never double counted.
 *
 * Zero dependencies. CommonJS + browser global (root.Tr001RiskDrawdown).
 */
const Tr001RiskDrawdown = (() => {
  const round8 = n => Number(n.toFixed(8));
  const UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?Z$/;

  function assertUtc(ts) {
    if (typeof ts !== 'string' || !UTC_RE.test(ts) || Number.isNaN(Date.parse(ts))) {
      throw Error(`Timestamp must be a UTC ISO-8601 string ending in Z, got: ${String(ts)}`);
    }
    return ts;
  }
  const utcDateOf = ts => assertUtc(ts).slice(0, 10);
  const isFiniteNum = n => typeof n === 'number' && Number.isFinite(n);

  function netRealized(trade) {
    if (isFiniteNum(trade)) return trade;
    if (!trade || typeof trade !== 'object') throw Error('Closed trade must be a number or an object.');
    if (isFiniteNum(trade.realizedPnl)) return trade.realizedPnl; // already net
    if (isFiniteNum(trade.grossPnl)) {
      const commission = trade.commission ?? 0;
      const slippageCost = trade.slippageCost ?? 0;
      if (!isFiniteNum(commission) || !isFiniteNum(slippageCost) || commission < 0 || slippageCost < 0) {
        throw Error('commission and slippageCost must be finite numbers >= 0.');
      }
      return trade.grossPnl - commission - slippageCost;
    }
    if (isFiniteNum(trade.pnl)) return trade.pnl; // legacy engine closePaperOrder().pnl (zero-cost)
    throw Error('Closed trade needs realizedPnl, grossPnl, or pnl.');
  }

  /**
   * @param {object} options
   * @param {number} options.startingBalance e.g. 5000
   * @param {number|null} [options.dailyLossLimit] positive account-currency amount; null disables the lock
   * @param {(ts:string)=>string} [options.sessionDateOf] maps UTC timestamp to trading-day key
   */
  function createRiskTracker(options = {}) {
    const { startingBalance, dailyLossLimit = null } = options;
    if (!isFiniteNum(startingBalance) || startingBalance <= 0) throw Error('startingBalance must be a finite number > 0.');
    if (dailyLossLimit !== null && (!isFiniteNum(dailyLossLimit) || dailyLossLimit <= 0)) {
      throw Error('dailyLossLimit must be null or a finite number > 0.');
    }
    const sessionDateOf = options.sessionDateOf ?? utcDateOf;

    const s = {
      balance: startingBalance,
      closedTradePeak: startingBalance,
      maxClosedTradeDrawdown: 0,
      maxClosedTradeDrawdownPct: 0,
      equity: startingBalance,
      equityPeak: startingBalance,
      maxMarkedToMarketDrawdown: 0,
      maxMarkedToMarketDrawdownPct: 0,
      unrealizedPnl: 0,
      sessionDate: null,
      dailyRealizedPnl: 0,
      dailyLossLocked: false,
      lockEvents: [],
      closedTrades: 0,
      lastTimestampMs: null
    };

    function checkOrder(ts) {
      assertUtc(ts);
      const ms = Date.parse(ts);
      if (s.lastTimestampMs !== null && ms < s.lastTimestampMs) {
        throw Error('Events must be recorded in non-decreasing timestamp order.');
      }
      s.lastTimestampMs = ms;
    }

    function rollDay(ts) {
      const day = sessionDateOf(ts);
      if (s.sessionDate !== day) {
        s.sessionDate = day;
        s.dailyRealizedPnl = 0;
        s.dailyLossLocked = false;
      }
    }

    function updateEquityMarks() {
      s.equity = round8(s.balance + s.unrealizedPnl);
      s.equityPeak = Math.max(s.equityPeak, s.equity);
      const dd = round8(s.equityPeak - s.equity);
      const pct = s.equityPeak > 0 ? (dd / s.equityPeak) * 100 : 0;
      // Dollar and percentage maxima are tracked independently: they can occur
      // at different peaks (e.g. a 10% dip early, a larger dollar dip later).
      if (dd > s.maxMarkedToMarketDrawdown) s.maxMarkedToMarketDrawdown = dd;
      if (pct > s.maxMarkedToMarketDrawdownPct) s.maxMarkedToMarketDrawdownPct = pct;
    }

    /** Record unrealized P&L of the open position at a mark (bar close). Use 0 when flat. */
    function markToMarket(timestampUtc, unrealizedPnl) {
      checkOrder(timestampUtc);
      if (!isFiniteNum(unrealizedPnl)) throw Error('unrealizedPnl must be a finite number.');
      rollDay(timestampUtc);
      s.unrealizedPnl = unrealizedPnl;
      updateEquityMarks();
      return snapshot();
    }

    /** Record a closed trade's realized P&L (net of costs). Position becomes flat. */
    function recordClosedTrade(timestampUtc, trade) {
      checkOrder(timestampUtc);
      const pnl = netRealized(trade);
      if (!isFiniteNum(pnl)) throw Error('Realized P&L must be a finite number.');
      rollDay(timestampUtc);

      s.balance = round8(s.balance + pnl);
      s.closedTrades += 1;
      s.closedTradePeak = Math.max(s.closedTradePeak, s.balance);
      const dd = round8(s.closedTradePeak - s.balance);
      const pct = s.closedTradePeak > 0 ? (dd / s.closedTradePeak) * 100 : 0;
      // Dollar and percentage maxima are tracked independently (see above).
      if (dd > s.maxClosedTradeDrawdown) s.maxClosedTradeDrawdown = dd;
      if (pct > s.maxClosedTradeDrawdownPct) s.maxClosedTradeDrawdownPct = pct;

      s.dailyRealizedPnl = round8(s.dailyRealizedPnl + pnl);
      if (dailyLossLimit !== null && !s.dailyLossLocked && s.dailyRealizedPnl <= -dailyLossLimit) {
        s.dailyLossLocked = true;
        s.lockEvents.push({ sessionDate: s.sessionDate, timestampUtc, dailyRealizedPnl: s.dailyRealizedPnl, dailyLossLimit });
      }

      s.unrealizedPnl = 0;
      updateEquityMarks();
      return snapshot();
    }

    /** Ask before opening a new position at timestampUtc. Rolls the day first. */
    function canOpenNewEntry(timestampUtc) {
      assertUtc(timestampUtc);
      const day = sessionDateOf(timestampUtc);
      const lockedToday = s.sessionDate === day ? s.dailyLossLocked : false;
      return { allowed: !lockedToday, reason: lockedToday ? 'DAILY_LOSS_LOCK' : null, sessionDate: day };
    }

    function snapshot() {
      const closedDd = round8(s.closedTradePeak - s.balance);
      const mtmDd = round8(s.equityPeak - s.equity);
      return {
        closedTradeBalance: s.balance,
        closedTradePeak: s.closedTradePeak,
        closedTradeDrawdown: closedDd,
        closedTradeDrawdownPct: s.closedTradePeak > 0 ? (closedDd / s.closedTradePeak) * 100 : 0,
        maxClosedTradeDrawdown: s.maxClosedTradeDrawdown,
        maxClosedTradeDrawdownPct: s.maxClosedTradeDrawdownPct,
        equity: s.equity,
        unrealizedPnl: s.unrealizedPnl,
        equityPeak: s.equityPeak,
        markedToMarketDrawdown: mtmDd,
        markedToMarketDrawdownPct: s.equityPeak > 0 ? (mtmDd / s.equityPeak) * 100 : 0,
        maxMarkedToMarketDrawdown: s.maxMarkedToMarketDrawdown,
        maxMarkedToMarketDrawdownPct: s.maxMarkedToMarketDrawdownPct,
        closedTrades: s.closedTrades
      };
    }

    function dailyRiskState() {
      return {
        sessionDateUtc: s.sessionDate,
        dailyRealizedPnl: s.dailyRealizedPnl,
        dailyLossLimit,
        dailyLossLocked: s.dailyLossLocked,
        newEntriesAllowed: !s.dailyLossLocked,
        lockEvents: s.lockEvents.map(e => ({ ...e }))
      };
    }

    /**
     * Full internal tracker state (deep copy) so a paper account can be carried into a NEW session
     * (e.g. timeframe/symbol/mode switch) without resetting balance, peaks, drawdown, or daily locks.
     */
    function exportState() {
      return { ...s, lockEvents: s.lockEvents.map(e => ({ ...e })) };
    }

    function importState(state) {
      if (!state || typeof state !== 'object') throw Error('risk state must be an object.');
      for (const k of Object.keys(s)) {
        if (state[k] === undefined) throw Error('risk state is missing field: ' + k);
      }
      for (const k of ['balance', 'closedTradePeak', 'maxClosedTradeDrawdown', 'maxClosedTradeDrawdownPct',
        'equity', 'equityPeak', 'maxMarkedToMarketDrawdown', 'maxMarkedToMarketDrawdownPct', 'unrealizedPnl', 'dailyRealizedPnl', 'closedTrades']) {
        if (!isFiniteNum(state[k])) throw Error('risk state field must be finite: ' + k);
      }
      if (state.lastTimestampMs !== null && !isFiniteNum(state.lastTimestampMs)) throw Error('risk state lastTimestampMs must be null or finite.');
      if (!Array.isArray(state.lockEvents)) throw Error('risk state lockEvents must be an array.');
      for (const k of Object.keys(s)) s[k] = state[k];
      s.lockEvents = state.lockEvents.map(e => ({ ...e }));
      s.dailyLossLocked = Boolean(state.dailyLossLocked);
    }

    return { markToMarket, recordClosedTrade, canOpenNewEntry, snapshot, dailyRiskState, exportState, importState };
  }

  return { createRiskTracker };
})();
if (typeof module !== 'undefined') module.exports = Tr001RiskDrawdown;
if (typeof globalThis !== 'undefined') globalThis.Tr001RiskDrawdown = Tr001RiskDrawdown;
