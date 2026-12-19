'use strict';
/**
 * TR-001 · delayed-market-session.js (Tavi) — Milestone 2 (Delayed Market Paper Timeline)
 *
 * Unified delayed-cutoff session engine for Market (Paper) mode.
 *
 * Hard invariants:
 *   1. Target 20 seconds behind exchange time where permitted (default targetDelayMs = 20000).
 *   2. Honor longer native provider delays without adding a second delay:
 *        effectiveDelayMs = max(targetDelayMs, providerNativeDelayMs)
 *        additionalDelayMs = max(0, targetDelayMs - providerNativeDelayMs)
 *   3. Single unified cutoff clock (cutoffMs = nowMs - effectiveDelayMs) gates ALL of:
 *        - chart history (only REST bars with openMs + intervalMs <= cutoffMs)
 *        - live ticks & candle rollovers (ticks with timeMs > cutoffMs stay buffered)
 *        - multi-strategy signals (completed bars <= cutoffMs only)
 *        - simulated fills (manual or opt-in auto)
 *        - stop-loss & take-profit exit checks
 *        - $5,000 virtual account P&L, drawdown, and daily loss lock
 *   4. Pause all simulated fills when feed is disconnected, stale, or warming up the delay buffer.
 *   5. Strictly isolate synthetic data from Market (Paper) sessions — reject simulated seeds/ticks
 *      with zero silent substitution.
 *
 * Pure, deterministic, zero DOM dependency, zero network I/O.
 * CommonJS + browser global (globalThis.Tr001DelayedSession).
 */
const Tr001DelayedSession = (() => {
  const Feed = typeof require === 'function' ? require('./live-feed.js') : globalThis.Tr001LiveFeed;
  const MS = typeof require === 'function' ? require('./multi-strategy.js') : globalThis.Tr001MultiStrategy;
  const Threshold = typeof require === 'function' ? require('./threshold.js') : globalThis.Tr001Threshold;
  const Sizing = typeof require === 'function' ? require('./position-sizing.js') : globalThis.Tr001PositionSizing;
  const Risk = typeof require === 'function' ? require('./risk-drawdown.js') : globalThis.Tr001RiskDrawdown;

  const SIZE_STEP = Object.freeze({ crypto: 0.0001, stocks: 0.01, forex: 1, futures: 0.01 });
  const iso = ms => (typeof ms === 'number' && Number.isFinite(ms)) ? new Date(ms).toISOString().replace('.000Z', 'Z') : null;
  const finite = n => typeof n === 'number' && Number.isFinite(n);

  let nextSessionSeq = 1;

  function createDelayedMarketSession(config = {}) {
    const symInfo = Feed.getSymbol(config.symbol || 'BTC-USD');
    const tfInfo = Feed.getTimeframe(config.timeframe || '1m');
    const startingBalance = finite(config.startingBalance) && config.startingBalance > 0 ? config.startingBalance : 5000;
    const dailyLossLimit = config.dailyLossLimit === null ? null : (finite(config.dailyLossLimit) && config.dailyLossLimit > 0 ? config.dailyLossLimit : 150);
    const drawdownLockPct = finite(config.drawdownLockPct) && config.drawdownLockPct > 0 ? config.drawdownLockPct : 10;
    const riskFraction = finite(config.riskFraction) && config.riskFraction > 0 && config.riskFraction < 1 ? config.riskFraction : 0.01;
    const staleThresholdMs = finite(config.staleThresholdMs) && config.staleThresholdMs > 0 ? config.staleThresholdMs : Feed.DEFAULT_STALE_THRESHOLD_MS;
    const maxBars = finite(config.maxBars) && config.maxBars >= 50 ? config.maxBars : 600;
    const targetDelayMs = finite(config.targetDelayMs) && config.targetDelayMs >= 0 ? config.targetDelayMs : Feed.TARGET_DELAY_MS;

    const policyNorm = Threshold.normalizeThresholdSetting({
      threshold: config.threshold !== undefined ? config.threshold : Threshold.DEFAULT_THRESHOLD,
      autoExecute: Boolean(config.autoExecute)
    });

    // sessionMode 'market' (default) = real delayed-cutoff Market (Paper): synthetic data strictly rejected.
    // sessionMode 'simulated-demo' = explicit, isolated Simulated Demo Stream for unconnected non-crypto assets.
    const sessionMode = config.sessionMode === undefined ? 'market' : config.sessionMode;
    if (sessionMode !== 'market' && sessionMode !== 'simulated-demo') throw Error("sessionMode must be 'market' or 'simulated-demo'.");
    const isSimulatedDemo = sessionMode === 'simulated-demo';
    if (isSimulatedDemo && symInfo.assetClass === 'crypto') throw Error('Simulated Demo Stream is only for non-crypto assets without a connected live provider; crypto uses real Market (Paper).');
    const sessionId = (isSimulatedDemo ? 'sd-' : 'mp-') + (nextSessionSeq++);
    let threshold = policyNorm.threshold;
    let autoExecute = policyNorm.autoExecute;
    let providerId = config.providerId || (isSimulatedDemo ? 'simulated-demo' : 'none');
    let providerLabel = config.providerLabel || (isSimulatedDemo ? 'Simulated Demo Stream' : 'No ' + Feed.ASSET_CLASSES[symInfo.assetClass].label + ' provider');
    let rightsNote = config.rightsNote || Feed.getProviderMetadata(providerId).rightsNote;
    let delayPolicy = Feed.computeDelayPolicy({ targetDelayMs, providerNativeDelayMs: config.providerNativeDelayMs ?? 0 });

    let candleState = Feed.createCandleState({ bars: [], timeframe: tfInfo.id, maxBars, allCompleted: true });
    let pendingTicks = [];
    let tickSeq = 0;

    let connectionState = 'disconnected'; // 'connected' | 'reconnecting' | 'disconnected'
    let statusDetail = 'Awaiting market data connection.';
    let lastReceivedWallMs = null;
    let lastReleasedExchangeMs = null;
    let hasReleasedLiveTick = false;
    let hasReceivedStreamTick = false;
    let lastNowMs = null;
    let cutoffMs = null;
    let feedHealth = 'disconnected'; // 'connected' | 'buffering' | 'stale' | 'disconnected'
    let fillsPaused = true;
    let fillsPausedReason = 'Feed disconnected — simulated fills paused.';

    let evaluation = null;
    let signals = [];
    let lastEvalCompleted = -1;
    let lastAutoSignalBarIndex = -1;
    let pendingAutoOrder = null;

    let balance = startingBalance;
    let risk = Risk.createRiskTracker({ startingBalance, dailyLossLimit });
    let openPositions = [];
    let nextPositionSeq = 1;
    let trades = [];
    let lastMarkMs = 0;

    function latestPosition() {
      return openPositions.length ? openPositions[openPositions.length - 1] : null;
    }

    function positionNotional(p) {
      if (finite(p.notionalUsd) && p.notionalUsd > 0) return p.notionalUsd;
      return Math.round(p.size * p.entry * p.multiplier * 1e8) / 1e8;
    }

    function allocatedNotional() {
      let sum = 0;
      for (const p of openPositions) sum += positionNotional(p);
      return Math.round(sum * 1e8) / 1e8;
    }

    function availableBalance() {
      return Math.max(0, Math.round((balance - allocatedNotional()) * 1e8) / 1e8);
    }

    function positionUnrealizedAt(p, px) {
      if (!p || px === null || p.symbol !== symInfo.symbol) return 0;
      return (px - p.entry) * (p.direction === 'Long' ? 1 : -1) * p.size * p.multiplier;
    }

    function enrichPosition(p, px) {
      const notional = positionNotional(p);
      const un = Math.round(positionUnrealizedAt(p, px) * 1e8) / 1e8;
      const pct = notional > 0 ? Math.round((un / notional) * 10000) / 100 : 0;
      return {
        ...p,
        side: p.direction,
        entryPrice: p.entry,
        qty: p.size,
        notional,
        unrealizedPnl: un,
        unrealizedPct: pct
      };
    }

    let droppedFutureSeedBars = 0;
    let rejectedSyntheticTicks = 0;
    let pausedFillAttempts = 0;
    let destroyed = false;

    // ---- paper account persistence across timeframe / symbol / mode switches ----
    // A session's paper ACCOUNT (balance, realized P&L, daily P&L, peaks, drawdown, loss locks,
    // trade history, open position) can be exported and handed to the next session of the SAME
    // account bucket ('market' or 'simulated-demo'). Buckets never mix.
    function exportAccountState() {
      const latest = latestPosition();
      return {
        version: 2,
        sessionMode,
        startingBalance,
        dailyLossLimit,
        drawdownLockPct,
        balance,
        position: latest ? { ...latest } : null,
        openPositions: openPositions.map(p => { const c = { ...p }; delete c.catchUpFromMs; return c; }),
        nextPositionSeq,
        trades: trades.map(t => ({ ...t })),
        lastMarkMs,
        riskState: risk.exportState()
      };
    }

    function restoreAccountState(acct) {
      if (!acct || typeof acct !== 'object') throw Error('accountState must be an object.');
      if (acct.sessionMode !== sessionMode) {
        throw Error('Account bucket mismatch: cannot restore a ' + acct.sessionMode + ' account into a ' + sessionMode + ' session.');
      }
      if (acct.startingBalance !== startingBalance) throw Error('accountState startingBalance does not match session startingBalance.');
      if (!finite(acct.balance)) throw Error('accountState.balance must be finite.');
      if (!Array.isArray(acct.trades)) throw Error('accountState.trades must be an array.');
      risk.importState(acct.riskState);
      balance = acct.balance;
      const normPos = (p, i) => {
        const openedMs = finite(p.openedAtMs) ? p.openedAtMs : (p.openedAt ? Date.parse(p.openedAt) : NaN);
        return {
          ...p,
          id: p.id || ('pos-' + (i + 1)),
          num: finite(p.num) ? p.num : (i + 1),
          stop: finite(p.stop) && p.stop > 0 ? p.stop : null,
          target: finite(p.target) && p.target > 0 ? p.target : null,
          openedAtMs: finite(openedMs) ? openedMs : null,
          lastEvaluatedMs: finite(p.lastEvaluatedMs) ? p.lastEvaluatedMs : (finite(openedMs) ? openedMs : null),
          // Baseline for the away catch-up: live ticks released after reload must not skip the missed bars.
          catchUpFromMs: finite(p.lastEvaluatedMs) ? p.lastEvaluatedMs : (finite(openedMs) ? openedMs : null),
          reason: p.reason || p.source || 'Manual paper order'
        };
      };
      if (Array.isArray(acct.openPositions)) {
        openPositions = acct.openPositions.map(normPos);
      } else if (acct.position) {
        openPositions = [normPos(acct.position, 0)];
      } else {
        openPositions = [];
      }
      nextPositionSeq = finite(acct.nextPositionSeq) && acct.nextPositionSeq > openPositions.length
        ? acct.nextPositionSeq
        : (openPositions.reduce((m, p) => Math.max(m, finite(p.num) ? p.num : 0), 0) + 1);
      trades = acct.trades.map(t => ({ ...t }));
      lastMarkMs = finite(acct.lastMarkMs) ? acct.lastMarkMs : 0;
    }

    if (config.accountState !== undefined && config.accountState !== null) restoreAccountState(config.accountState);

    function allBars() { return Feed.allBars(candleState); }
    function completedBars() { return Feed.completedBars(candleState); }
    function lastPrice() {
      const b = allBars();
      return b.length ? b[b.length - 1].close : null;
    }

    function unrealizedAt(px) {
      if (!openPositions.length || px === null) return 0;
      let total = 0;
      for (const p of openPositions) total += positionUnrealizedAt(p, px);
      return total;
    }

    function gatedLedgerTs(eventMs) {
      const cap = cutoffMs !== null ? cutoffMs : eventMs;
      const clamped = Math.min(eventMs, cap);
      const t = Math.max(clamped, lastMarkMs);
      // Never exceed cutoffMs if cutoffMs is set
      const finalMs = cutoffMs !== null ? Math.min(t, cutoffMs) : t;
      lastMarkMs = Math.max(lastMarkMs, finalMs);
      return iso(lastMarkMs);
    }

    function markLedger(eventMs, px) {
      if (!finite(eventMs)) return;
      try {
        risk.markToMarket(gatedLedgerTs(eventMs), unrealizedAt(px));
      } catch (_) { /* non-decreasing guard */ }
    }

    function computeHealth(nowMs) {
      const cMs = nowMs - delayPolicy.effectiveDelayMs;
      if (connectionState !== 'connected') {
        return {
          feedHealth: 'disconnected',
          fillsPaused: true,
          fillsPausedReason: connectionState === 'reconnecting'
            ? 'Feed reconnecting — simulated fills paused.'
            : 'Feed disconnected — simulated fills paused.'
        };
      }
      if (lastReceivedWallMs === null || (nowMs - lastReceivedWallMs) > staleThresholdMs) {
        return {
          feedHealth: 'stale',
          fillsPaused: true,
          fillsPausedReason: 'Feed stale (no fresh exchange update within ' + Math.round(staleThresholdMs / 1000) + 's) — simulated fills paused.'
        };
      }
      if (!hasReleasedLiveTick && pendingTicks.length > 0) {
        return {
          feedHealth: 'buffering',
          fillsPaused: true,
          fillsPausedReason: 'Buffering ' + Math.round(delayPolicy.effectiveDelayMs / 1000) + 's delay window — simulated fills paused until delayed ticks release.'
        };
      }
      if (lastReleasedExchangeMs === null || (cMs - lastReleasedExchangeMs) > staleThresholdMs) {
        if (pendingTicks.length > 0) {
          return {
            feedHealth: 'buffering',
            fillsPaused: true,
            fillsPausedReason: 'Buffering ' + Math.round(delayPolicy.effectiveDelayMs / 1000) + 's delay window — simulated fills paused until delayed ticks release.'
          };
        }
        return {
          feedHealth: 'stale',
          fillsPaused: true,
          fillsPausedReason: 'Feed stale (released data behind cutoff by > ' + Math.round(staleThresholdMs / 1000) + 's) — simulated fills paused.'
        };
      }
      return {
        feedHealth: 'connected',
        fillsPaused: false,
        fillsPausedReason: null
      };
    }

    function updateHealth(nowMs) {
      const h = computeHealth(nowMs);
      feedHealth = h.feedHealth;
      fillsPaused = h.fillsPaused;
      fillsPausedReason = h.fillsPausedReason;
    }

    function evaluateSignals() {
      const done = completedBars();
      if (!done.length) {
        evaluation = null;
        signals = [];
        lastEvalCompleted = 0;
        return;
      }
      const opts = { threshold, digits: symInfo.digits };
      evaluation = MS.evaluateAt(done, done.length - 1, opts);
      const rawSignals = MS.scanSignals(done, { ...opts, minScore: 50 });
      signals = rawSignals.slice(-12).reverse().map(s => ({
        ...s,
        id: symInfo.symbol + '-' + tfInfo.id + '-' + s.barIndex,
        releasedCutoffUtc: iso(cutoffMs)
      }));
      lastEvalCompleted = done.length;

      if (autoExecute && evaluation && evaluation.passed && evaluation.plan && evaluation.barIndex > lastAutoSignalBarIndex) {
        lastAutoSignalBarIndex = evaluation.barIndex;
        if (!openPositions.length) {
          pendingAutoOrder = {
            direction: evaluation.direction,
            stop: evaluation.plan.stop,
            target: evaluation.plan.target,
            sourceLabel: 'Auto signal (bar ' + evaluation.barIndex + ', score ' + evaluation.compositeScore.toFixed(1) + ')'
          };
        }
      }
    }

    // Manual paper orders may opt in (allowReleasedPriceWhilePaused) to fill at the LAST RELEASED,
    // cutoff-gated price (e.g. the real Coinbase REST delayed candle close) while the 20s delay buffer
    // is still warming up, or while the stream is still connecting right after history loaded.
    // Never while stale or after a lost connection, and never with synthetic substitution.
    function pausedManualFillAllowed() {
      if (!fillsPaused) return true;
      if (lastPrice() === null) return false;
      if (feedHealth === 'buffering') return true;
      // Still connecting after the delayed history loaded (never streamed yet): last released candle close is usable.
      return feedHealth === 'disconnected' && !hasReceivedStreamTick;
    }

    function floorToStep(v, step) {
      const n = Math.floor(v / step + 1e-9) * step;
      return Math.round(n * 1e8) / 1e8;
    }

    function openInternal(direction, stop, target, sourceLabel, fillPrice, eventMs, amountUsd) {
      if (!finite(fillPrice) || fillPrice <= 0) return { ok: false, code: 'NO_PRICE', reason: 'No released price available yet.' };
      const ts = gatedLedgerTs(eventMs);
      const gate = risk.canOpenNewEntry(ts);
      if (!gate.allowed) return { ok: false, code: 'DAILY_LOSS_LOCK', reason: 'Blocked: daily loss lock is active (' + gate.reason + ').' };
      const snap = risk.snapshot();
      if (snap.markedToMarketDrawdownPct >= drawdownLockPct) {
        return { ok: false, code: 'DRAWDOWN_LOCK', reason: 'Blocked: drawdown lock (' + snap.markedToMarketDrawdownPct.toFixed(2) + '% >= ' + drawdownLockPct + '%).' };
      }
      const bracket = direction === 'Long' ? stop < fillPrice && fillPrice < target : target < fillPrice && fillPrice < stop;
      if (![stop, target].every(v => finite(v) && v > 0) || !bracket) {
        return { ok: false, code: 'INVALID_BRACKET', reason: 'Current released price is outside the stop/target bracket.' };
      }
      const avail = availableBalance();
      let size, riskAtStop, notionalUsd = null;
      if (amountUsd !== undefined && amountUsd !== null) {
        // User-chosen dollar amount (notional exposure): qty = amount / (price * multiplier), floored to size step.
        const amt = typeof amountUsd === 'string' && amountUsd.trim() !== '' ? Number(amountUsd) : amountUsd;
        if (!finite(amt) || amt <= 0) return { ok: false, code: 'INVALID_AMOUNT', reason: 'Enter a dollar amount greater than $0.' };
        if (amt > avail + 1e-9) return { ok: false, code: 'AMOUNT_EXCEEDS_BALANCE', reason: 'Amount $' + amt.toFixed(2) + ' is more than your available paper balance of $' + avail.toFixed(2) + '.' };
        // Dollar-amount orders use a fine step for futures so typical amounts ($250-$5,000) can size a
        // fractional paper contract (0.01 ES is ~ $4,000+ notional; 0.01 NQ exceeds the $5,000 balance).
        const step = symInfo.assetClass === 'futures' ? 0.000001 : SIZE_STEP[symInfo.assetClass];
        const unitValue = fillPrice * symInfo.multiplier;
        size = floorToStep(amt / unitValue, step);
        if (!(size > 0)) {
          return { ok: false, code: 'AMOUNT_TOO_SMALL', reason: 'Amount $' + amt.toFixed(2) + ' is too small for ' + symInfo.symbol + ': the minimum size step costs about $' + (step * unitValue).toFixed(2) + '.' };
        }
        notionalUsd = Math.round(size * unitValue * 1e8) / 1e8;
        riskAtStop = Math.round(Math.abs(fillPrice - stop) * size * symInfo.multiplier * 1e8) / 1e8;
      } else {
        const sizing = Sizing.sizePosition({
          accountEquity: avail > 0 ? avail : balance, riskFraction, entry: fillPrice, stop, direction,
          instrumentMultiplier: symInfo.multiplier, sizeStep: SIZE_STEP[symInfo.assetClass]
        });
        if (!sizing.ok) return { ok: false, code: 'SIZING_REJECTED', reason: 'Sizing rejected: ' + sizing.errors.map(e => e.code).join(', ') };
        size = sizing.size;
        const legacyNotional = Math.round(size * fillPrice * symInfo.multiplier * 1e8) / 1e8;
        if (openPositions.length > 0 && legacyNotional > avail + 1e-9) {
          return { ok: false, code: 'AMOUNT_EXCEEDS_BALANCE', reason: 'Order notional $' + legacyNotional.toFixed(2) + ' exceeds available paper buying power of $' + avail.toFixed(2) + '.' };
        }
        riskAtStop = sizing.riskAtStop;
      }
      const num = nextPositionSeq++;
      const pos = {
        id: 'pos-' + num,
        num,
        symbol: symInfo.symbol,
        direction,
        side: direction,
        entry: fillPrice,
        entryPrice: fillPrice,
        stop,
        target,
        size,
        qty: size,
        multiplier: symInfo.multiplier,
        riskAtStop,
        notionalUsd,
        notional: notionalUsd,
        openedAt: ts,
        openedCutoffUtc: iso(cutoffMs),
        openedAtMs: Date.parse(ts),
        lastEvaluatedMs: Date.parse(ts),
        reason: sourceLabel,
        source: sourceLabel
      };
      openPositions.push(pos);
      markLedger(eventMs, fillPrice);
      return { ok: true, position: enrichPosition(pos, fillPrice) };
    }

    function closeInternal(exitPrice, reason, eventMs, positionId) {
      if (!openPositions.length) return { ok: false, code: 'NO_POSITION', reason: 'No open paper position.' };
      const idx = positionId !== undefined && positionId !== null
        ? openPositions.findIndex(p => p.id === positionId)
        : openPositions.length - 1;
      if (idx === -1) return { ok: false, code: 'NO_POSITION', reason: 'Open position not found.' };
      const p = openPositions[idx];
      const pnl = Math.round(((exitPrice - p.entry) * (p.direction === 'Long' ? 1 : -1) * p.size * p.multiplier) * 1e8) / 1e8;
      const ts = gatedLedgerTs(eventMs);
      risk.recordClosedTrade(ts, pnl);
      balance = Math.round((balance + pnl) * 1e8) / 1e8;
      const trade = { ...p, exit: exitPrice, pnl, reason, closedAt: ts, closedCutoffUtc: iso(cutoffMs) };
      trades.unshift(trade);
      openPositions.splice(idx, 1);
      return { ok: true, trade };
    }

    function checkExitsAt(price, eventMs) {
      if (!openPositions.length || fillsPaused) return [];
      const closed = [];
      const snapshot = openPositions.slice();
      for (const p of snapshot) {
        if (p.symbol !== symInfo.symbol) continue;
        const hasStop = finite(p.stop) && p.stop > 0;
        const hasTarget = finite(p.target) && p.target > 0;
        let res = null;
        if (p.direction === 'Long') {
          if (hasStop && price <= p.stop) { res = closeInternal(p.stop, 'Stop-loss triggered', eventMs, p.id); }
          else if (hasTarget && price >= p.target) { res = closeInternal(p.target, 'Take-profit reached', eventMs, p.id); }
        } else {
          if (hasStop && price >= p.stop) { res = closeInternal(p.stop, 'Stop-loss triggered', eventMs, p.id); }
          else if (hasTarget && price <= p.target) { res = closeInternal(p.target, 'Take-profit reached', eventMs, p.id); }
        }
        if (res) closed.push(res);
        else if (finite(eventMs)) p.lastEvaluatedMs = Math.max(finite(p.lastEvaluatedMs) ? p.lastEvaluatedMs : 0, eventMs);
      }
      return closed;
    }

    function updateOpenPositionLevels({ positionId, stop, target, clearStop = false, clearTarget = false } = {}) {
      if (destroyed) return { ok: false, code: 'SESSION_DESTROYED', reason: 'Session has been destroyed.' };
      if (!openPositions.length) return { ok: false, code: 'NO_POSITION', reason: 'No open paper position.' };
      const p = positionId !== undefined && positionId !== null
        ? openPositions.find(x => x.id === positionId)
        : latestPosition();
      if (!p) return { ok: false, code: 'NO_POSITION', reason: 'Open position not found.' };
      // Optional No-SL / No-TP: passing null (or clearStop/clearTarget) removes that level.
      const wantClearStop = clearStop === true || stop === null;
      const wantClearTarget = clearTarget === true || target === null;
      const curStop = finite(p.stop) && p.stop > 0 ? p.stop : null;
      const curTarget = finite(p.target) && p.target > 0 ? p.target : null;
      const newStop = wantClearStop ? null : (stop !== undefined ? Number(stop) : curStop);
      const newTarget = wantClearTarget ? null : (target !== undefined ? Number(target) : curTarget);
      if (newStop !== null && (!finite(newStop) || newStop <= 0)) {
        return { ok: false, code: 'INVALID_LEVEL', reason: 'Stop Loss must be a positive price.' };
      }
      if (newTarget !== null && (!finite(newTarget) || newTarget <= 0)) {
        return { ok: false, code: 'INVALID_LEVEL', reason: 'Take Profit must be a positive price.' };
      }
      const refPrice = (p.symbol === symInfo.symbol && lastPrice() !== null) ? lastPrice() : p.entry;
      if (p.direction === 'Long') {
        if (stop !== undefined && stop !== null && newStop >= refPrice) {
          return { ok: false, code: 'INVALID_LEVEL', reason: 'Long Stop Loss must stay below the current price.' };
        }
        if (target !== undefined && target !== null && newTarget <= refPrice) {
          return { ok: false, code: 'INVALID_LEVEL', reason: 'Long Take Profit must stay above the current price.' };
        }
        if (newStop !== null && newTarget !== null && !(newStop < newTarget)) {
          return { ok: false, code: 'INVALID_LEVEL', reason: 'Long Stop Loss must be below Take Profit.' };
        }
      } else {
        if (stop !== undefined && stop !== null && newStop <= refPrice) {
          return { ok: false, code: 'INVALID_LEVEL', reason: 'Short Stop Loss must stay above the current price.' };
        }
        if (target !== undefined && target !== null && newTarget >= refPrice) {
          return { ok: false, code: 'INVALID_LEVEL', reason: 'Short Take Profit must stay below the current price.' };
        }
        if (newStop !== null && newTarget !== null && !(newTarget < newStop)) {
          return { ok: false, code: 'INVALID_LEVEL', reason: 'Short Take Profit must be below Stop Loss.' };
        }
      }
      p.stop = newStop;
      p.target = newTarget;
      p.riskAtStop = newStop !== null ? Math.round(Math.abs(p.entry - newStop) * p.size * p.multiplier * 1e8) / 1e8 : null;
      return { ok: true, position: enrichPosition(p, lastPrice()) };
    }

    function insertPendingTick(tick) {
      const item = { ...tick, seq: ++tickSeq };
      // Maintain ascending (timeMs, seq) order
      let idx = pendingTicks.length;
      while (idx > 0 && pendingTicks[idx - 1].timeMs > item.timeMs) idx--;
      pendingTicks.splice(idx, 0, item);
    }

    function seedHistory(seed = {}, nowMs = Date.now()) {
      if (destroyed) return { ok: false, code: 'SESSION_DESTROYED', reason: 'Session has been destroyed.' };
      if (!finite(nowMs)) throw Error('nowMs must be a finite number.');
      if (seed.simulated === true && !isSimulatedDemo) {
        rejectedSyntheticTicks++;
        return { ok: false, code: 'SYNTHETIC_ISOLATED', reason: 'Synthetic data cannot be loaded into a Market (Paper) session.' };
      }
      if (isSimulatedDemo && seed.simulated !== true) {
        return { ok: false, code: 'REAL_DATA_ISOLATED', reason: 'Real market data cannot be loaded into a Simulated Demo Stream session.' };
      }
      if (seed.providerId) providerId = seed.providerId;
      if (seed.providerLabel) providerLabel = seed.providerLabel;
      if (seed.rightsNote) rightsNote = seed.rightsNote;
      if (finite(seed.providerNativeDelayMs) && seed.providerNativeDelayMs >= 0) {
        delayPolicy = Feed.computeDelayPolicy({ targetDelayMs, providerNativeDelayMs: seed.providerNativeDelayMs });
      }
      lastNowMs = nowMs;
      cutoffMs = nowMs - delayPolicy.effectiveDelayMs;

      const { admitted, droppedCount } = Feed.filterBarsByCutoff(seed.bars || [], cutoffMs, tfInfo.ms);
      droppedFutureSeedBars += droppedCount;

      const existing = allBars();
      if (!existing.length) {
        candleState = Feed.createCandleState({ bars: admitted, timeframe: tfInfo.id, maxBars, allCompleted: true });
      } else if (admitted.length) {
        // Reconnect backfill: append only strictly newer completed bars without mutating released history
        const lastExistingOpenMs = Date.parse(existing[existing.length - 1].timestampUtc);
        const newer = admitted.filter(b => Date.parse(b.timestampUtc) > lastExistingOpenMs);
        if (newer.length) {
          const mergedCompleted = candleState.active
            ? [...candleState.completed, candleState.active, ...newer]
            : [...candleState.completed, ...newer];
          candleState = Feed.createCandleState({ bars: mergedCompleted, timeframe: tfInfo.id, maxBars, allCompleted: true });
        }
      }

      if (candleState.completed.length) {
        const lastBar = candleState.completed[candleState.completed.length - 1];
        const barCloseMs = Date.parse(lastBar.timestampUtc) + tfInfo.ms;
        const safeCloseMs = Math.min(barCloseMs, cutoffMs);
        if (lastReleasedExchangeMs === null || safeCloseMs > lastReleasedExchangeMs) {
          lastReleasedExchangeMs = safeCloseMs;
        }
      }

      evaluateSignals();
      updateHealth(nowMs);
      return { ok: true, admittedCount: admitted.length, droppedCount, cutoffMs };
    }

    function setConnectionStatus(st = {}, nowMs = Date.now()) {
      if (destroyed) return getStatus();
      if (!finite(nowMs)) throw Error('nowMs must be a finite number.');
      if (st.providerId) providerId = st.providerId;
      if (st.providerLabel) providerLabel = st.providerLabel;
      if (st.rightsNote) rightsNote = st.rightsNote;
      if (finite(st.providerNativeDelayMs) && st.providerNativeDelayMs >= 0) {
        delayPolicy = Feed.computeDelayPolicy({ targetDelayMs, providerNativeDelayMs: st.providerNativeDelayMs });
      }
      if (st.detail) statusDetail = st.detail;

      if (st.kind === 'simulated' && isSimulatedDemo) {
        connectionState = 'connected';
        hasReceivedStreamTick = true;
        if (lastReceivedWallMs === null) lastReceivedWallMs = nowMs;
        statusDetail = st.detail || 'Simulated Demo Stream running (not live market data).';
      } else if (st.kind === 'simulated') {
        rejectedSyntheticTicks++;
        connectionState = 'disconnected';
        statusDetail = 'Synthetic stream rejected — isolated from Market (Paper).';
      } else if (st.kind === 'live' || st.kind === 'connected') {
        connectionState = 'connected';
        if (lastReceivedWallMs === null) lastReceivedWallMs = nowMs;
      } else if (st.kind === 'reconnecting') {
        connectionState = 'reconnecting';
      } else if (st.kind === 'disconnected' || st.kind === 'snapshot') {
        connectionState = 'disconnected';
      }
      return advanceClock(nowMs);
    }

    function ingestTick(rawTick, nowMs = Date.now()) {
      if (destroyed) return { ok: false, code: 'SESSION_DESTROYED' };
      if (!finite(nowMs)) throw Error('nowMs must be a finite number.');
      if (rawTick && rawTick.simulated === true && !isSimulatedDemo) {
        rejectedSyntheticTicks++;
        return { ok: false, code: 'SYNTHETIC_ISOLATED', reason: 'Synthetic ticks are rejected in Market (Paper) mode.' };
      }
      if (isSimulatedDemo && (!rawTick || rawTick.simulated !== true)) {
        return { ok: false, code: 'REAL_DATA_ISOLATED', reason: 'Unlabeled/real ticks are not mixed into a Simulated Demo Stream session.' };
      }
      const tick = Feed.normalizeTick(rawTick);
      if (!tick) return { ok: false, code: 'INVALID_TICK' };

      if (rawTick.provider) providerId = rawTick.provider;
      if (finite(rawTick.nativeDelayMs) && rawTick.nativeDelayMs >= 0) {
        delayPolicy = Feed.computeDelayPolicy({ targetDelayMs, providerNativeDelayMs: rawTick.nativeDelayMs });
      }

      lastReceivedWallMs = nowMs;
      connectionState = 'connected';
      hasReceivedStreamTick = true;
      insertPendingTick(tick);
      const st = advanceClock(nowMs);
      return { ok: true, buffered: tick.timeMs > st.cutoffMs, cutoffMs: st.cutoffMs, status: st };
    }

    function heartbeat(nowMs = Date.now()) {
      if (destroyed) return getStatus();
      if (!finite(nowMs)) throw Error('nowMs must be a finite number.');
      if (connectionState === 'connected') lastReceivedWallMs = nowMs;
      return advanceClock(nowMs);
    }

    function advanceClock(nowMs = Date.now()) {
      if (destroyed) return getStatus();
      if (!finite(nowMs)) throw Error('nowMs must be a finite number.');
      lastNowMs = nowMs;
      cutoffMs = nowMs - delayPolicy.effectiveDelayMs;
      updateHealth(nowMs);

      // Drain buffered ticks whose exchange timestamp <= cutoffMs in strict chronological order
      let releasedCount = 0;
      while (pendingTicks.length > 0 && pendingTicks[0].timeMs <= cutoffMs) {
        const tick = pendingTicks.shift();
        candleState = Feed.applyTick(candleState, tick);
        if (lastReleasedExchangeMs === null || tick.timeMs > lastReleasedExchangeMs) {
          lastReleasedExchangeMs = tick.timeMs;
        }
        hasReleasedLiveTick = true;
        releasedCount++;
        updateHealth(nowMs);

        if (completedBars().length !== lastEvalCompleted) {
          evaluateSignals();
        }

        if (!fillsPaused) {
          if (pendingAutoOrder && !openPositions.length) {
            const ord = pendingAutoOrder;
            pendingAutoOrder = null;
            openInternal(ord.direction, ord.stop, ord.target, ord.sourceLabel, tick.price, tick.timeMs);
          }
          checkExitsAt(tick.price, tick.timeMs);
        }
        markLedger(tick.timeMs, tick.price);
      }

      // Clock rollover strictly at cutoffMs (NEVER nowMs) when feed is connected
      if (feedHealth === 'connected' && candleState.active) {
        const before = candleState.rollovers;
        candleState = Feed.rollByClock(candleState, cutoffMs, false);
        if (candleState.rollovers !== before) {
          evaluateSignals();
        }
      }

      updateHealth(nowMs);
      return getStatus();
    }

    function openPaperOrder({ direction, stop, target, sourceLabel = 'Manual paper order', amountUsd, allowReleasedPriceWhilePaused = false } = {}, nowMs = lastNowMs ?? Date.now()) {
      if (destroyed) return { ok: false, code: 'SESSION_DESTROYED', reason: 'Session has been destroyed.' };
      if (finite(nowMs)) advanceClock(nowMs);
      let usedReleasedPriceWhilePaused = false;
      if (fillsPaused) {
        if (allowReleasedPriceWhilePaused && pausedManualFillAllowed()) {
          usedReleasedPriceWhilePaused = true;
        } else {
          pausedFillAttempts++;
          return { ok: false, code: 'FILLS_PAUSED', reason: fillsPausedReason };
        }
      }
      const px = lastPrice();
      const eventMs = lastReleasedExchangeMs !== null ? Math.min(lastReleasedExchangeMs, cutoffMs) : cutoffMs;
      const res = openInternal(direction, stop, target, sourceLabel, px, eventMs, amountUsd);
      if (res.ok) res.filledAtLastReleasedPrice = usedReleasedPriceWhilePaused;
      return res;
    }

    function closePaperOrder({ positionId, closeAll = false, reason = 'Manual close', allowReleasedPriceWhilePaused = false } = {}, nowMs = lastNowMs ?? Date.now()) {
      if (destroyed) return { ok: false, code: 'SESSION_DESTROYED', reason: 'Session has been destroyed.' };
      if (finite(nowMs)) advanceClock(nowMs);
      let usedReleasedPriceWhilePaused = false;
      if (fillsPaused) {
        if (allowReleasedPriceWhilePaused && openPositions.length && pausedManualFillAllowed()) {
          usedReleasedPriceWhilePaused = true;
        } else {
          pausedFillAttempts++;
          return { ok: false, code: 'FILLS_PAUSED', reason: fillsPausedReason };
        }
      }
      const px = lastPrice();
      if (px === null) return { ok: false, code: 'NO_PRICE', reason: 'No released price available.' };
      const eventMs = lastReleasedExchangeMs !== null ? Math.min(lastReleasedExchangeMs, cutoffMs) : cutoffMs;
      if (closeAll) {
        if (!openPositions.length) return { ok: false, code: 'NO_POSITION', reason: 'No open paper position.' };
        const closedTrades = [];
        const targets = openPositions.filter(p => p.symbol === symInfo.symbol);
        const list = targets.length ? targets : openPositions.slice();
        for (const p of list) {
          const r = closeInternal(px, reason, eventMs, p.id);
          if (r.ok) closedTrades.push(r.trade);
        }
        return {
          ok: true,
          trades: closedTrades,
          trade: closedTrades[0] || null,
          filledAtLastReleasedPrice: usedReleasedPriceWhilePaused
        };
      }
      const res = closeInternal(px, reason, eventMs, positionId);
      if (res.ok && usedReleasedPriceWhilePaused) res.filledAtLastReleasedPrice = true;
      return res;
    }

    function setThreshold(rawThreshold) {
      threshold = Threshold.clampThreshold(rawThreshold);
      evaluateSignals();
      return threshold;
    }

    function getStatus() {
      const asOfMs = lastReleasedExchangeMs !== null ? lastReleasedExchangeMs : cutoffMs;
      const actualLagMs = (lastNowMs !== null && asOfMs !== null) ? Math.max(0, lastNowMs - asOfMs) : null;
      const sourceKind = isSimulatedDemo ? (feedHealth === 'connected' ? 'simulated-demo' : (feedHealth === 'buffering' ? 'buffering' : (feedHealth === 'stale' ? 'stale' : 'disconnected')))
        : feedHealth === 'connected' ? 'live'
        : feedHealth === 'buffering' ? 'buffering'
        : feedHealth === 'stale' ? 'stale'
        : (connectionState === 'reconnecting' ? 'reconnecting' : 'disconnected');
      return Object.freeze({
        sessionId,
        mode: isSimulatedDemo ? 'simulated-demo' : 'market-paper',
        sessionMode,
        simulated: isSimulatedDemo,
        symbol: symInfo.symbol,
        assetClass: symInfo.assetClass,
        timeframe: tfInfo.id,
        providerId,
        providerLabel,
        sourceKind,
        sourceBadge: isSimulatedDemo && sourceKind === 'simulated-demo'
          ? Feed.SIMULATED_DEMO_BADGE
          : Feed.describeSource({ kind: sourceKind, assetClass: symInfo.assetClass, providerLabel }),
        statusDetail,
        connectionState,
        feedHealth,
        fillsPaused,
        fillsPausedReason,
        targetDelayMs: delayPolicy.targetDelayMs,
        providerNativeDelayMs: delayPolicy.providerNativeDelayMs,
        effectiveDelayMs: delayPolicy.effectiveDelayMs,
        additionalDelayMs: delayPolicy.additionalDelayMs,
        honorsLongerProviderDelay: delayPolicy.honorsLongerProviderDelay,
        nowMs: lastNowMs,
        cutoffMs,
        cutoffUtc: iso(cutoffMs),
        asOfMs,
        asOfUtc: iso(asOfMs),
        actualLagMs,
        actualLagSec: actualLagMs !== null ? Number((actualLagMs / 1000).toFixed(1)) : null,
        bufferedTickCount: pendingTicks.length,
        droppedFutureSeedBars,
        rejectedSyntheticTicks,
        pausedFillAttempts,
        rightsNote
      });
    }

    function getSnapshot() {
      const px = lastPrice();
      const un = unrealizedAt(px);
      const snap = risk.snapshot();
      const daily = risk.dailyRiskState();
      const enriched = openPositions.map(p => enrichPosition(p, px));
      const latest = enriched.length ? enriched[enriched.length - 1] : null;
      return {
        status: getStatus(),
        bars: allBars(),
        completedBars: completedBars(),
        activeBar: candleState.active ? { ...candleState.active } : null,
        lastPrice: px,
        evaluation,
        signals: signals.slice(),
        ledger: {
          startingBalance,
          balance,
          allocatedNotional: allocatedNotional(),
          availableBalance: availableBalance(),
          realizedPnl: Math.round((balance - startingBalance) * 1e8) / 1e8,
          unrealizedPnl: Math.round(un * 1e8) / 1e8,
          equity: Math.round((balance + un) * 1e8) / 1e8,
          position: latest,
          openPosition: latest,
          openPositions: enriched,
          trades: trades.slice(),
          riskSnapshot: snap,
          dailyRisk: daily,
          drawdownLocked: snap.markedToMarketDrawdownPct >= drawdownLockPct
        }
      };
    }

    /**
     * "While you were away" chronological catch-up.
     * Replays missed bars (real Coinbase history for crypto, deterministic simulated bars for the
     * Simulated Demo Stream) in strict chronological order and checks every open position's stop/target
     * against each bar's low/high. Conservative tie-break: if stop AND target are both touched inside
     * the same candle, the stop fills first. Positions without SL/TP simply stay open.
     * Only bars fully released by the delayed cutoff (bar close <= cutoffMs) are evaluated.
     * A position only evaluates bars that OPENED strictly after its lastEvaluatedMs (never re-checks
     * price action from before it was opened / last evaluated).
     * Exit checks here are intentionally NOT gated by fillsPaused: the bars are released history.
     */
    function reconcileAwayBars({ bars = [], nowMs = Date.now(), intervalMs } = {}) {
      if (destroyed) return { ok: false, code: 'SESSION_DESTROYED', reason: 'Session has been destroyed.' };
      if (!finite(nowMs)) throw Error('nowMs must be a finite number.');
      const tfMs = finite(intervalMs) && intervalMs > 0 ? intervalMs : tfInfo.ms;
      const cutoff = nowMs - delayPolicy.effectiveDelayMs;
      const summary = {
        ok: true,
        sessionMode,
        symbol: symInfo.symbol,
        intervalMs: tfMs,
        nowMs,
        cutoffMs: cutoff,
        barsChecked: 0,
        droppedUnreleasedBars: 0,
        firstBarMs: null,
        lastBarCloseMs: null,
        awayFromMs: null,
        awayMs: 0,
        closed: [],
        stillOpen: []
      };
      const norm = [];
      for (const b of Array.isArray(bars) ? bars : []) {
        if (!b || typeof b !== 'object') continue;
        const openMs = finite(b.timeMs) ? b.timeMs : Date.parse(b.timestampUtc || b.timestamp);
        if (!finite(openMs)) continue;
        if (![b.open, b.high, b.low, b.close].every(v => finite(v) && v > 0)) continue;
        norm.push({ openMs, open: b.open, high: b.high, low: b.low, close: b.close });
      }
      norm.sort((a, b) => a.openMs - b.openMs);
      const dedup = [];
      for (const b of norm) {
        if (dedup.length && dedup[dedup.length - 1].openMs === b.openMs) dedup[dedup.length - 1] = b;
        else dedup.push(b);
      }
      const released = [];
      for (const b of dedup) {
        if (b.openMs + tfMs > cutoff) { summary.droppedUnreleasedBars++; continue; }
        released.push(b);
      }

      const tracked = openPositions.filter(p => p.symbol === symInfo.symbol);
      const lastEvals = tracked.map(p => finite(p.lastEvaluatedMs) ? p.lastEvaluatedMs : (finite(p.openedAtMs) ? p.openedAtMs : null)).filter(v => v !== null);
      if (lastEvals.length) summary.awayFromMs = Math.min(...lastEvals);

      if (released.length) {
        summary.firstBarMs = released[0].openMs;
        for (const bar of released) {
          const barCloseMs = bar.openMs + tfMs;
          summary.barsChecked++;
          summary.lastBarCloseMs = barCloseMs;
          const snapshot = openPositions.slice();
          for (const p of snapshot) {
            if (p.symbol !== symInfo.symbol) continue;
            if (!openPositions.includes(p)) continue;
            const lastEval = finite(p.catchUpFromMs) ? p.catchUpFromMs : (finite(p.lastEvaluatedMs) ? p.lastEvaluatedMs : (finite(p.openedAtMs) ? p.openedAtMs : -Infinity));
            if (!(bar.openMs >= lastEval)) continue;
            const stop = finite(p.stop) && p.stop > 0 ? p.stop : null;
            const target = finite(p.target) && p.target > 0 ? p.target : null;
            let stopHit = false, targetHit = false;
            if (p.direction === 'Long') {
              stopHit = stop !== null && bar.low <= stop;
              targetHit = target !== null && bar.high >= target;
            } else {
              stopHit = stop !== null && bar.high >= stop;
              targetHit = target !== null && bar.low <= target;
            }
            if (stopHit || targetHit) {
              const useStop = stopHit; // conservative: stop first when both touched
              const exitPrice = useStop ? stop : target;
              const eventMs = Math.min(barCloseMs, cutoff);
              const res = closeInternal(exitPrice, useStop ? 'Stop-loss triggered while away' : 'Take-profit reached while away', eventMs, p.id);
              if (res.ok) {
                summary.closed.push({
                  id: p.id,
                  num: p.num,
                  symbol: p.symbol,
                  side: p.direction,
                  direction: p.direction,
                  entry: p.entry,
                  exit: exitPrice,
                  exitKind: useStop ? 'SL' : 'TP',
                  bothTouchedSameCandle: stopHit && targetHit,
                  pnl: res.trade.pnl,
                  notional: positionNotional(p),
                  barOpenMs: bar.openMs,
                  barCloseMs,
                  closedAtMs: eventMs,
                  closedAt: res.trade.closedAt,
                  reason: res.trade.reason
                });
              }
            } else {
              p.lastEvaluatedMs = Math.max(finite(p.lastEvaluatedMs) ? p.lastEvaluatedMs : 0, barCloseMs);
              if (finite(p.catchUpFromMs)) p.catchUpFromMs = Math.max(p.catchUpFromMs, barCloseMs);
            }
          }
        }
      }

      // Mark remaining open positions to the current released price.
      const px = lastPrice();
      const markMs = lastReleasedExchangeMs !== null ? Math.min(lastReleasedExchangeMs, cutoff) : cutoff;
      if (px !== null) markLedger(markMs, px);
      for (const p of openPositions) {
        const e = enrichPosition(p, px);
        summary.stillOpen.push({
          id: p.id, num: p.num, symbol: p.symbol, side: p.direction, direction: p.direction,
          entry: p.entry, stop: p.stop ?? null, target: p.target ?? null,
          livePrice: p.symbol === symInfo.symbol ? px : null,
          unrealizedPnl: e.unrealizedPnl, unrealizedPct: e.unrealizedPct,
          lastEvaluatedMs: p.lastEvaluatedMs ?? null
        });
      }
      if (summary.awayFromMs !== null) summary.awayMs = Math.max(0, nowMs - summary.awayFromMs);
      for (const p of openPositions) delete p.catchUpFromMs;
      summary.balance = balance;
      summary.realizedPnl = Math.round((balance - startingBalance) * 1e8) / 1e8;
      return summary;
    }

    function reset() {
      candleState = Feed.createCandleState({ bars: [], timeframe: tfInfo.id, maxBars, allCompleted: true });
      pendingTicks = [];
      tickSeq = 0;
      connectionState = 'disconnected';
      statusDetail = 'Session reset.';
      lastReceivedWallMs = null;
      lastReleasedExchangeMs = null;
      hasReleasedLiveTick = false;
      hasReceivedStreamTick = false;
      lastNowMs = null;
      cutoffMs = null;
      feedHealth = 'disconnected';
      fillsPaused = true;
      fillsPausedReason = 'Feed disconnected — simulated fills paused.';
      evaluation = null;
      signals = [];
      lastEvalCompleted = -1;
      lastAutoSignalBarIndex = -1;
      pendingAutoOrder = null;
      balance = startingBalance;
      risk = Risk.createRiskTracker({ startingBalance, dailyLossLimit });
      openPositions = [];
      nextPositionSeq = 1;
      trades = [];
      lastMarkMs = 0;
      droppedFutureSeedBars = 0;
      rejectedSyntheticTicks = 0;
      pausedFillAttempts = 0;
    }

    function destroy() {
      reset();
      destroyed = true;
    }

    return {
      sessionId,
      seedHistory,
      setConnectionStatus,
      ingestTick,
      heartbeat,
      advanceClock,
      openPaperOrder,
      closePaperOrder,
      updateOpenPositionLevels,
      reconcileAwayBars,
      setThreshold,
      getStatus,
      getSnapshot,
      exportAccountState,
      reset,
      destroy
    };
  }

  const ACCOUNT_BUCKETS = Object.freeze(['market', 'simulated-demo']);
  const cloneAccount = a => (a === null || a === undefined) ? null : JSON.parse(JSON.stringify(a));

  /**
   * In-memory store holding TWO strictly separate paper accounts:
   *   - 'market'         : real delayed-cutoff Market (Paper) sessions (e.g. BTC-USD via Coinbase)
   *   - 'simulated-demo' : explicit Simulated Demo Stream sessions (e.g. SPY / ES without a live feed)
   * Each bucket keeps its own balance, realized losses, drawdown, and risk locks. Offline Replay
   * never touches this store.
   */
  function createPaperAccountStore() {
    const buckets = { market: null, 'simulated-demo': null };
    function check(bucket) {
      if (!ACCOUNT_BUCKETS.includes(bucket)) throw Error("account bucket must be 'market' or 'simulated-demo'.");
    }
    return {
      save(bucket, accountState) {
        check(bucket);
        if (accountState === null || accountState === undefined) return;
        if (accountState.sessionMode !== bucket) {
          throw Error('Refusing to store a ' + accountState.sessionMode + ' account in the ' + bucket + ' bucket.');
        }
        buckets[bucket] = cloneAccount(accountState);
      },
      load(bucket) {
        check(bucket);
        return cloneAccount(buckets[bucket]);
      },
      has(bucket) {
        check(bucket);
        return buckets[bucket] !== null;
      },
      clear(bucket) {
        check(bucket);
        buckets[bucket] = null;
      }
    };
  }


  // ------------------------------------------------------------------------------------------
  // Browser persistence (localStorage) — versioned keys, safe JSON parse, strict bucket isolation.
  // ------------------------------------------------------------------------------------------
  const PERSIST_VERSION = 1;
  const PERSIST_PREFIX = 'tr001.persist.v' + PERSIST_VERSION + '.';
  const PERSIST_KEYS = Object.freeze({
    account: bucket => PERSIST_PREFIX + 'account.' + bucket,
    prefs: PERSIST_PREFIX + 'prefs',
    drawings: symbol => PERSIST_PREFIX + 'drawings.' + symbol,
    sim: symbol => PERSIST_PREFIX + 'sim.' + symbol
  });

  function safeStorage(storage) {
    if (storage) return storage;
    try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch (_) { return null; }
  }
  function readJson(storage, key) {
    const st = safeStorage(storage);
    if (!st) return null;
    try {
      const raw = st.getItem(key);
      if (raw === null || raw === undefined || raw === '') return null;
      return JSON.parse(raw);
    } catch (_) { return null; }
  }
  function writeJson(storage, key, value) {
    const st = safeStorage(storage);
    if (!st) return false;
    try { st.setItem(key, JSON.stringify(value)); return true; } catch (_) { return false; }
  }
  function removeKey(storage, key) {
    const st = safeStorage(storage);
    if (!st) return false;
    try { st.removeItem(key); return true; } catch (_) { return false; }
  }
  function checkBucket(bucket) {
    if (!ACCOUNT_BUCKETS.includes(bucket)) throw Error("account bucket must be 'market' or 'simulated-demo'.");
  }

  /** Validate a persisted account payload; returns the account state or null (never throws). */
  function validatePersistedAccount(payload, bucket) {
    if (!payload || typeof payload !== 'object') return null;
    if (payload.persistVersion !== PERSIST_VERSION) return null;
    if (payload.bucket !== bucket) return null;
    const a = payload.account;
    if (!a || typeof a !== 'object') return null;
    if (a.sessionMode !== bucket) return null;
    if (!finite(a.balance) || !Array.isArray(a.trades)) return null;
    if (!a.riskState || typeof a.riskState !== 'object') return null;
    if (a.openPositions !== undefined && !Array.isArray(a.openPositions)) return null;
    return a;
  }

  function savePersistedAccount(bucket, accountState, storage, nowMs = Date.now()) {
    checkBucket(bucket);
    if (!accountState || typeof accountState !== 'object') return false;
    if (accountState.sessionMode !== bucket) return false; // never cross buckets
    const snap = accountState.riskState || {};
    return writeJson(storage, PERSIST_KEYS.account(bucket), {
      persistVersion: PERSIST_VERSION,
      bucket,
      savedAtMs: nowMs,
      // Flat mirror of the headline account fields (account below is authoritative on restore).
      balance: accountState.balance,
      realizedPnl: finite(accountState.balance) && finite(accountState.startingBalance) ? Math.round((accountState.balance - accountState.startingBalance) * 1e8) / 1e8 : null,
      dailyPnl: finite(snap.dailyRealizedPnl) ? snap.dailyRealizedPnl : null,
      peakEquity: finite(snap.equityPeak) ? snap.equityPeak : null,
      dailyLocked: Boolean(snap.dailyLossLocked),
      nextPositionId: accountState.nextPositionSeq,
      openPositions: Array.isArray(accountState.openPositions) ? accountState.openPositions : [],
      trades: accountState.trades,
      account: cloneAccount(accountState)
    });
  }

  function loadPersistedAccount(bucket, storage) {
    checkBucket(bucket);
    return cloneAccount(validatePersistedAccount(readJson(storage, PERSIST_KEYS.account(bucket)), bucket));
  }

  function persistedAccountMeta(bucket, storage) {
    checkBucket(bucket);
    const p = readJson(storage, PERSIST_KEYS.account(bucket));
    if (!validatePersistedAccount(p, bucket)) return null;
    return { savedAtMs: finite(p.savedAtMs) ? p.savedAtMs : null };
  }

  function clearPersistedAccount(bucket, storage) {
    checkBucket(bucket);
    return removeKey(storage, PERSIST_KEYS.account(bucket));
  }

  const PREF_ASSET_CLASSES = ['crypto', 'stocks', 'forex', 'futures'];
  const PREF_TIMEFRAMES = ['1m', '5m', '15m', '1h'];
  function loadPrefs(storage) {
    const p = readJson(storage, PERSIST_KEYS.prefs);
    if (!p || typeof p !== 'object' || p.persistVersion !== PERSIST_VERSION) return null;
    const out = {};
    if (PREF_ASSET_CLASSES.includes(p.assetClass)) out.assetClass = p.assetClass;
    if (typeof p.symbol === 'string' && /^[A-Z0-9-]{1,16}$/.test(p.symbol)) out.symbol = p.symbol;
    if (PREF_TIMEFRAMES.includes(p.timeframe)) out.timeframe = p.timeframe;
    if (finite(p.threshold)) out.threshold = p.threshold;
    if (finite(p.amount) && p.amount > 0) out.amount = p.amount;
    if (finite(p.lastSeenMs)) out.lastSeenMs = p.lastSeenMs;
    return out;
  }
  function savePrefs(prefs, storage) {
    const prev = readJson(storage, PERSIST_KEYS.prefs);
    const base = prev && typeof prev === 'object' && prev.persistVersion === PERSIST_VERSION ? prev : {};
    return writeJson(storage, PERSIST_KEYS.prefs, { ...base, ...prefs, persistVersion: PERSIST_VERSION });
  }

  function sanitizeDrawings(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const d of list) {
      if (!d || typeof d !== 'object') continue;
      if (d.type === 'hline' && finite(d.price)) out.push({ type: 'hline', price: d.price });
      else if ((d.type === 'trendline' || d.type === 'zone') && d.p1 && d.p2 &&
        [d.p1.time, d.p1.price, d.p2.time, d.p2.price].every(finite)) {
        out.push({ type: d.type, p1: { time: d.p1.time, price: d.p1.price }, p2: { time: d.p2.time, price: d.p2.price } });
      }
    }
    return out;
  }
  function loadDrawings(symbol, storage) {
    const p = readJson(storage, PERSIST_KEYS.drawings(symbol));
    if (!p || typeof p !== 'object' || p.persistVersion !== PERSIST_VERSION || p.symbol !== symbol) return [];
    return sanitizeDrawings(p.drawings);
  }
  function saveDrawings(symbol, drawings, storage) {
    return writeJson(storage, PERSIST_KEYS.drawings(symbol), { persistVersion: PERSIST_VERSION, symbol, drawings: sanitizeDrawings(drawings) });
  }

  function loadSimState(symbol, storage) {
    const p = readJson(storage, PERSIST_KEYS.sim(symbol));
    if (!p || typeof p !== 'object' || p.persistVersion !== PERSIST_VERSION || p.symbol !== symbol) return null;
    if (!finite(p.lastMs) || !finite(p.lastPrice) || p.lastPrice <= 0) return null;
    return { symbol, lastMs: p.lastMs, lastPrice: p.lastPrice, seed: finite(p.seed) ? p.seed : 7, savedAtMs: finite(p.savedAtMs) ? p.savedAtMs : null };
  }
  function saveSimState(symbol, st, storage, nowMs = Date.now()) {
    if (!st || !finite(st.lastMs) || !finite(st.lastPrice) || st.lastPrice <= 0) return false;
    return writeJson(storage, PERSIST_KEYS.sim(symbol), {
      persistVersion: PERSIST_VERSION, symbol, lastMs: st.lastMs, lastPrice: st.lastPrice,
      seed: finite(st.seed) ? st.seed : 7, savedAtMs: nowMs
    });
  }

  return {
    createDelayedMarketSession, createPaperAccountStore, ACCOUNT_BUCKETS, SIZE_STEP,
    PERSIST_VERSION, PERSIST_KEYS,
    savePersistedAccount, loadPersistedAccount, persistedAccountMeta, clearPersistedAccount,
    loadPrefs, savePrefs, loadDrawings, saveDrawings, loadSimState, saveSimState
  };
})();
if (typeof module !== 'undefined') module.exports = Tr001DelayedSession;
if (typeof globalThis !== 'undefined') globalThis.Tr001DelayedSession = Tr001DelayedSession;
