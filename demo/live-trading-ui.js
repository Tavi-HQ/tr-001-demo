'use strict';
/**
 * TR-001 · live-trading-ui.js (Tavi) — Milestone 2 (Delayed Market Paper Timeline)
 * Browser controller for the Market (Paper) chart panel in demo/index.html:
 *   - Mode toggle: Market (Paper) vs Offline Replay (isolated synthetic replay)
 *   - Unified delayed-cutoff session via Tr001DelayedSession:
 *       * Targets 20s behind exchange time (honors longer native provider delays without double-delay)
 *       * Gates chart history, ticks, signals, fills, stops, targets, and $5,000 P&L to the same cutoff
 *       * Displays source, as-of time, actual lag, feed health, and fills-paused indicator
 *       * Pauses fills on stale/disconnected/buffering feeds
 *       * Zero silent synthetic substitution in Market (Paper)
 *
 * Safety: 100% simulated paper execution. Signals never auto-execute; clicking a signal only
 * highlights it on the chart. Paper orders require the explicit "Place paper order" button.
 * Market data only — no broker connection, no API keys.
 */
(() => {
  if (typeof document === 'undefined') return;
  const $ = id => document.getElementById(id);
  const panel = $('live-market');
  if (!panel) return;

  const Feed = globalThis.Tr001LiveFeed;
  const MS = globalThis.Tr001MultiStrategy;
  const Threshold = globalThis.Tr001Threshold;
  const DelayedSession = globalThis.Tr001DelayedSession;
  const Hourly = globalThis.Tr001HourlySignals;
  if (!Feed || !MS || !Threshold || !DelayedSession) return;

  const START_BALANCE = 5000;
  const DAILY_LOSS_LIMIT = 150;
  const DRAWDOWN_LOCK_PCT = 10;

  const ui = {
    mode: 'live',
    tab: 'ai',
    assetClass: 'crypto',
    symbol: 'BTC-USD',
    timeframe: '1m',
    threshold: Threshold.DEFAULT_THRESHOLD,
    session: null,
    sessionMode: 'market',
    simTimer: null,
    simTicker: null,
    stream: null,
    selected: null,
    generation: 0,
    lastCompletedCount: -1,
    chart: null,
    tvLoadedKey: null,
    // Two strictly separate in-memory paper accounts: 'market' and 'simulated-demo'.
    // Survives timeframe, symbol, asset-class, and Offline Replay switches.
    accounts: DelayedSession.createPaperAccountStore(),
    drawingsBySymbol: {},
    hiddenAtMs: null,
    hiddenForMs: 0,
    prevSavedAtMs: { market: null, 'simulated-demo': null },
    catchupBusy: false,
    awayBanner: null,
    // Hourly on-the-hour (:00) signal feed: newest-first hourly snapshots for the current symbol.
    hourlyHistory: [],
    hourlyKey: null,
    hourlyCycleMs: null,
    hourlyBusy: false
  };

  // ---------- localStorage persistence (versioned, safe parse, separate market / simulated-demo buckets) ----------
  const store = (() => { try { return window.localStorage; } catch (_) { return null; } })();
  const DS = DelayedSession;
  function applyPendingReset(bucket) {
    if (!freshBuckets.has(bucket)) return;
    freshBuckets.delete(bucket);
    ui.accounts.clear(bucket);
  }
  function restoreAccountsFromStorage() {
    for (const b of ['market', 'simulated-demo']) {
      try { const m = DS.persistedAccountMeta(b, store); if (m) ui.prevSavedAtMs[b] = m.savedAtMs; } catch (_) {}
    }
    for (const bucket of ['market', 'simulated-demo']) {
      try {
        const acct = DS.loadPersistedAccount(bucket, store);
        if (!acct) continue;
        // Dry-restore into a throwaway session so a damaged payload can never break startup.
        const probe = DelayedSession.createDelayedMarketSession(bucket === 'market'
          ? { symbol: 'BTC-USD', sessionMode: 'market', accountState: acct }
          : { symbol: 'SPY', sessionMode: 'simulated-demo', targetDelayMs: 0, accountState: acct });
        probe.destroy();
        ui.accounts.save(bucket, acct);
      } catch (_) { /* corrupt/mismatched payload ignored */ }
    }
  }
  function saveAccountBucket(bucket, acct, nowMs = Date.now()) {
    if (!acct) return;
    try { DS.savePersistedAccount(bucket, acct, store, nowMs); } catch (_) { /* ignore */ }
  }
  function savePrefsNow() {
    const amt = readAmountSafe();
    const prefs = { assetClass: ui.assetClass, symbol: ui.symbol, timeframe: ui.timeframe, threshold: ui.threshold, lastSeenMs: Date.now() };
    if (Number.isFinite(amt) && amt > 0) prefs.amount = amt;
    try { DS.savePrefs(prefs, store); } catch (_) { /* ignore */ }
  }
  function readAmountSafe() {
    const el = $('qt-amount') || $('ledger-amount');
    if (!el) return NaN;
    return Number(String(el.value).trim());
  }
  function saveSimStateNow() {
    if (!ui.session || ui.sessionMode !== 'simulated-demo') return;
    const snap = ui.session.getSnapshot();
    if (!snap || !Number.isFinite(snap.lastPrice)) return;
    try { DS.saveSimState(ui.symbol, { lastMs: Date.now(), lastPrice: snap.lastPrice, seed: 7 }, store); } catch (_) { /* ignore */ }
  }
  function persistAll() {
    if (ui.session && typeof ui.session.exportAccountState === 'function') {
      const acct = ui.session.exportAccountState();
      ui.accounts.save(ui.sessionMode, acct);
      saveAccountBucket(ui.sessionMode, acct);
    }
    saveSimStateNow();
    savePrefsNow();
    if (ui.chart && typeof ui.chart.getDrawings === 'function') {
      const d = ui.chart.getDrawings();
      ui.drawingsBySymbol[ui.symbol] = d;
      try { DS.saveDrawings(ui.symbol, d, store); } catch (_) { /* ignore */ }
    }
  }

  const sym = () => Feed.getSymbol(ui.symbol);
  const fmtP = p => Number.isFinite(p) ? p.toFixed(sym().digits) : '—';
  const fmtMoney = n => (n < 0 ? '-$' : '$') + Math.abs(n).toFixed(2);
  const fmtUtcShort = isoStr => isoStr ? isoStr.replace('T', ' ').replace('Z', ' UTC') : '—';

  // ---------- chart ----------

  function currentSnapshot() {
    return ui.session ? ui.session.getSnapshot() : null;
  }

  function currentOverlay(snap) {
    const pos = snap && snap.ledger.position;
    if (pos && pos.symbol === ui.symbol) {
      return { entry: pos.entry, stop: pos.stop, target: pos.target, direction: pos.direction, barIndex: null };
    }
    if (ui.selected) {
      const s = ui.selected;
      return { entry: s.entryReference, stop: s.plan ? s.plan.stop : null, target: s.plan ? s.plan.target : null, direction: s.direction, barIndex: s.barIndex };
    }
    const e = snap && snap.evaluation;
    if (e && e.plan && e.direction) return { entry: e.entryReference, stop: e.plan.stop, target: e.plan.target, direction: e.direction, barIndex: null };
    return null;
  }

  function ensureInteractiveChart() {
    if (ui.chart) return ui.chart;
    const host = $('tv-widget');
    if (!host || !globalThis.Tr001InteractiveChart) return null;
    ui.chart = globalThis.Tr001InteractiveChart.create(host, {
      onUpdateLevels: ({ positionId, stop, target }) => {
        if (!ui.session) return;
        const res = ui.session.updateOpenPositionLevels({ positionId, stop, target });
        if (res.ok) {
          const p = res.position;
          const lbl = '#' + (p.num || 1) + ' ' + p.direction + ' updated: TP ' + fmtP(p.target) + ' · SL ' + fmtP(p.stop);
          setStatuses(lbl);
          if ($('qt-status')) $('qt-status').dataset.kind = 'ok';
          const s = currentSnapshot();
          renderLivePositionsBar(s);
          renderLedger(s);
          persistAll();
        }
      },
      onClosePosition: (positionId) => {
        closePaper('Closed from chart', positionId);
      },
      onClearLevel: ({ positionId, kind }) => clearLevel(positionId, kind),
      onDrawingsChange: (symbol, drawings) => {
        const key = symbol || ui.symbol;
        ui.drawingsBySymbol[key] = drawings;
        try { DS.saveDrawings(key, drawings, store); } catch (_) { /* ignore */ }
      }
    });
    // Restore saved drawings for the current symbol.
    try {
      const saved = ui.drawingsBySymbol[ui.symbol] || DS.loadDrawings(ui.symbol, store);
      if (saved && saved.length) { ui.drawingsBySymbol[ui.symbol] = saved; ui.chart.setDrawings(saved); }
    } catch (_) { /* ignore */ }
    return ui.chart;
  }

  let chSymbolShown = null;
  function renderChart(snap) {
    const ch = ensureInteractiveChart();
    if (!ch || !snap) return;
    if (chSymbolShown !== null && chSymbolShown !== ui.symbol) {
      const saved = ui.drawingsBySymbol[ui.symbol] || DS.loadDrawings(ui.symbol, store);
      ui.drawingsBySymbol[ui.symbol] = saved || [];
      ch.setDrawings(saved || []);
    }
    chSymbolShown = ui.symbol;
    ch.setSymbol({ symbol: ui.symbol, digits: sym().digits, timeframe: ui.timeframe });
    ch.setData({
      bars: snap.bars || [],
      lastPrice: snap.lastPrice,
      openPositions: (snap.ledger && snap.ledger.openPositions) ? snap.ledger.openPositions : [],
      selectedSignal: ui.selected
    });
  }

  function formatLag(st) {
    if (st.actualLagSec === null) return '—';
    const effSec = Math.round(st.effectiveDelayMs / 1000);
    const natSec = Math.round(st.providerNativeDelayMs / 1000);
    const addSec = Math.round(st.additionalDelayMs / 1000);
    if (st.honorsLongerProviderDelay) {
      return st.actualLagSec.toFixed(1) + 's (provider ' + natSec + 's; +' + addSec + 's added)';
    }
    if (natSec > 0) {
      return st.actualLagSec.toFixed(1) + 's (target ' + effSec + 's = ' + natSec + 's provider + ' + addSec + 's)';
    }
    return st.actualLagSec.toFixed(1) + 's (target ' + effSec + 's)';
  }

  function renderStatus(snap) {
    const badge = $('feed-badge');
    const healthEl = $('feed-health');
    const pausedBanner = $('fills-paused-banner');
    const rightsEl = $('feed-rights-note');

    if (ui.mode === 'replay') {
      badge.textContent = 'Offline Replay (Synthetic)';
      badge.dataset.kind = 'offline-replay';
      if (pausedBanner) pausedBanner.hidden = true;
      return;
    }

    const st = snap ? snap.status : null;
    const simBanner = $('simulated-demo-banner');
    const isSim = ui.sessionMode === 'simulated-demo';
    if (simBanner) simBanner.hidden = !isSim;
    if (!st) {
      badge.textContent = 'Loading…';
      badge.dataset.kind = 'reconnecting';
      $('feed-asof').textContent = '—';
      $('feed-lag').textContent = '—';
      if (healthEl) { healthEl.textContent = 'Fills paused'; healthEl.dataset.health = 'disconnected'; }
      if (pausedBanner) { pausedBanner.hidden = false; pausedBanner.textContent = 'Initializing delayed Market (Paper) session — simulated fills paused.'; }
      return;
    }

    badge.textContent = isSim ? Feed.SIMULATED_DEMO_BADGE : st.sourceBadge;
    badge.dataset.kind = isSim ? 'simulated-demo' : st.sourceKind;
    $('feed-symbol').textContent = ui.symbol + ' · ' + ui.timeframe + ' · ' + Feed.ASSET_CLASSES[ui.assetClass].label;
    $('feed-last').textContent = snap.lastPrice !== null ? fmtP(snap.lastPrice) : '—';
    $('feed-asof').textContent = fmtUtcShort(st.asOfUtc);
    $('feed-lag').textContent = formatLag(st);
    const mult = sym().multiplier;
    $('feed-multiplier').textContent = mult !== 1 ? 'Multiplier $' + mult + '/pt' : '';

    if (healthEl) {
      healthEl.dataset.health = isSim && st.feedHealth === 'connected' ? 'simulated-demo' : st.feedHealth;
      if (isSim && st.feedHealth === 'connected') healthEl.textContent = 'Simulated stream running · paper fills active';
      else if (st.feedHealth === 'connected') healthEl.textContent = 'Connected · fills active';
      else if (st.feedHealth === 'buffering') healthEl.textContent = 'Buffering (' + st.bufferedTickCount + ') · fills paused';
      else if (st.feedHealth === 'stale') healthEl.textContent = 'Stale · fills paused';
      else healthEl.textContent = 'Disconnected · fills paused';
    }

    if (pausedBanner) {
      if (st.fillsPaused) {
        pausedBanner.hidden = false;
        pausedBanner.textContent = (st.fillsPausedReason || 'Simulated fills paused.') + (st.statusDetail ? ' (' + st.statusDetail + ')' : '');
      } else {
        pausedBanner.hidden = true;
      }
    }

    if (rightsEl && isSim) {
      rightsEl.textContent = 'Simulated Demo Stream: generated prices, NOT live market data. ' + Feed.getProviderMetadata('schwab').rightsNote;
    } else if (rightsEl && st.rightsNote) {
      rightsEl.textContent = 'Provider rights: ' + st.rightsNote + ' Synthetic data is isolated to Offline Replay.';
    }
  }

  function methodRow(m) {
    const li = document.createElement('li');
    li.className = 'method-row bias-' + m.bias;
    const head = document.createElement('div');
    head.className = 'method-head';
    const name = document.createElement('strong'); name.textContent = m.name;
    const meta = document.createElement('span');
    meta.className = 'method-meta';
    meta.textContent = m.bias + ' · score ' + m.score.toFixed(0) + ' · weight ' + Math.round(m.weight * 100) + '% · contributes ' + m.contribution.toFixed(1);
    head.append(name, meta);
    const bar = document.createElement('div'); bar.className = 'method-bar';
    const fill = document.createElement('span'); fill.style.width = Math.max(0, Math.min(100, m.score)) + '%';
    bar.append(fill);
    const reason = document.createElement('p'); reason.className = 'muted method-reason'; reason.textContent = m.reason;
    li.append(head, bar, reason);
    return li;
  }

  function renderBreakdown(snap) {
    const e = ui.selected || (snap ? snap.evaluation : null);
    const list = $('method-breakdown');
    if (!e) {
      list.replaceChildren();
      $('composite-summary').textContent = ui.sessionMode === 'simulated-demo' ? 'Waiting for completed simulated bars…' : 'Waiting for completed delayed bars (≤ cutoff)…';
      return;
    }
    list.replaceChildren(...e.methods.map(methodRow));
    const verdict = e.passed ? 'PASSES quality gate → ' + e.decision : 'Does not pass: ' + e.rejectedReasons.map(r => r.split(':')[0]).join(', ');
    $('composite-summary').textContent = (ui.selected ? 'Selected signal · ' : 'Latest completed delayed bar · ') +
      (e.direction || 'No direction') + ' · Composite ' + e.compositeScore.toFixed(1) + ' / 100 · threshold ' + e.threshold +
      ' (cap 50–85) · confluence ' + e.confluenceCount + '/4 directional methods · ' + verdict;
    $('composite-summary').dataset.passed = String(e.passed);
  }

  function badgeFor(m) {
    const s = document.createElement('span');
    s.className = 'sig-badge' + (m.aligned ? ' aligned' : '');
    s.textContent = ({ fvg: 'FVG', structure: 'Trend', momentum: 'Mom', liquidity: 'Liq', volatility: 'ATR' })[m.id];
    s.title = m.name + ': ' + m.bias + ' ' + m.score;
    return s;
  }

  // ---------- Hourly on-the-hour (:00) signal refresh ----------
  function hourlyKeyNow() { return ui.sessionMode + '|' + ui.symbol + '|' + ui.timeframe; }

  function syncHourlySignals(snap, nowMs = Date.now()) {
    if (!Hourly) return;
    const key = hourlyKeyNow();
    if (ui.hourlyKey !== key) {
      ui.hourlyKey = key;
      ui.hourlyHistory = Hourly.loadHourlyHistory(store, ui.sessionMode, ui.symbol, ui.timeframe);
      ui.hourlyCycleMs = null;
    }
    const evaluation = snap && snap.evaluation ? snap.evaluation : null;
    const res = Hourly.reconcileHourlyHistory({
      history: ui.hourlyHistory,
      evaluation,
      symbol: ui.symbol,
      timeframe: ui.timeframe,
      sessionMode: ui.sessionMode,
      nowMs,
      bars: snap ? (snap.completedBars || []) : [],
      lastPrice: snap ? snap.lastPrice : null,
      timeframeMs: Feed.getTimeframe(ui.timeframe).ms
    });
    ui.hourlyHistory = res.history;
    if (res.refreshed) {
      Hourly.saveHourlyHistory(store, ui.sessionMode, ui.symbol, ui.timeframe, ui.hourlyHistory, nowMs);
    }
    const cur = Hourly.getHourBucketMs(nowMs);
    ui.hourlyCycleMs = ui.hourlyHistory.some(h => h.cycleHourMs === cur) ? cur : null;
    if (ui.selected && ui.selected.hourly && !ui.hourlyHistory.some(h => h.signal.id === ui.selected.id)) ui.selected = null;
  }

  function renderHourlyScheduleBar(nowMs = Date.now()) {
    const el = $('hourly-schedule');
    if (!el || !Hourly) return;
    el.textContent = Hourly.scheduleText(ui.hourlyCycleMs, nowMs);
    el.dataset.cycle = ui.hourlyCycleMs !== null ? new Date(ui.hourlyCycleMs).toISOString() : '';
  }

  async function refreshHourlyAtRollover() {
    if (!Hourly || ui.hourlyBusy || !ui.session || ui.mode !== 'live' || ui.catchupBusy) return;
    const nowMs = Date.now();
    const cur = Hourly.getHourBucketMs(nowMs);
    if (ui.hourlyHistory.some(h => h.cycleHourMs === cur) && ui.hourlyKey === hourlyKeyNow()) return;
    ui.hourlyBusy = true;
    const gen = ui.generation;
    try {
      if (ui.sessionMode === 'market') {
        // Re-fetch the latest Coinbase candles (still gated to the 20s delayed cutoff) before re-evaluating.
        try {
          const seed = await Feed.seedCandles({ symbol: ui.symbol, timeframe: ui.timeframe, limit: 300, allowSyntheticFallback: false });
          if (gen !== ui.generation || !ui.session) return;
          if (!seed.unavailable && seed.bars.length) {
            ui.session.seedHistory({
              bars: seed.bars, providerId: seed.provider, providerLabel: seed.providerLabel,
              providerNativeDelayMs: seed.nativeDelayMs, rightsNote: seed.rightsNote, simulated: false
            }, Date.now());
          }
        } catch (_) { /* keep released candles already in the session */ }
      } else {
        ui.session.advanceClock(Date.now());
      }
      const snap = currentSnapshot();
      syncHourlySignals(snap, Date.now());
      renderSignals(snap); renderBreakdown(snap); renderChart(snap);
    } finally {
      ui.hourlyBusy = false;
    }
  }

  function hourlyDisplayList(nowMs = Date.now()) {
    if (!Hourly) return [];
    return Hourly.decorateHourlyHistory(ui.hourlyHistory, nowMs);
  }

  function renderSignals(snap) {
    const list = $('signals-list');
    syncHourlySignals(snap);
    renderHourlyScheduleBar();
    const cycles = hourlyDisplayList();
    const sigs = cycles.map(c => ({ ...c.signal, _badge: c.cycleBadge, _status: c.cycleStatus, _detail: c.cycleDetail }));
    $('signals-count').textContent = String(sigs.length);
    if (!sigs.length) {
      const li = document.createElement('li'); li.className = 'muted';
      li.textContent = snap && snap.evaluation ? 'Preparing this hour\'s signal…' : (ui.sessionMode === 'simulated-demo' ? 'Waiting for completed simulated bars to build this hour\'s signal…' : 'Waiting for completed delayed bars (≤ cutoff) to build this hour\'s signal…');
      list.replaceChildren(li); renderSignalActions(snap); return;
    }
    list.replaceChildren(...sigs.map(s => {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'signal-item hourly-' + s._status + (ui.selected && ui.selected.id === s.id ? ' selected' : '');
      btn.dataset.cycle = new Date(s.cycleHourMs).toISOString();
      btn.dataset.cycleStatus = s._status;
      btn.setAttribute('aria-pressed', String(Boolean(ui.selected && ui.selected.id === s.id)));
      const top = document.createElement('div'); top.className = 'sig-top';
      const dir = document.createElement('span'); dir.className = 'sig-dir ' + (s.direction === 'Long' ? 'long' : s.direction === 'Short' ? 'short' : '');
      dir.textContent = ui.symbol + ' ' + (s.direction || 'No direction');
      const cyc = document.createElement('span'); cyc.className = 'sig-cycle ' + s._status; cyc.textContent = s._badge;
      const score = document.createElement('span'); score.className = 'sig-score'; score.textContent = (Number.isFinite(s.compositeScore) ? s.compositeScore.toFixed(0) : '—') + (s.passed ? ' ✓' : '');
      top.append(dir, cyc, score);
      const badges = document.createElement('div'); badges.className = 'sig-badges';
      badges.append(...(s.methods || []).map(badgeFor));
      const lv = document.createElement('div'); lv.className = 'sig-levels';
      lv.textContent = 'E ' + fmtP(s.entryReference) + ' · SL ' + fmtP(s.plan && s.plan.stop) + ' · TP ' + fmtP(s.plan && s.plan.target) + ' · R:R ' + (s.riskReward ?? '—');
      const time = document.createElement('div'); time.className = 'muted sig-time';
      time.textContent = s._detail + ' · bar ' + (s.signalTimestampUtc || '') + (s.passed ? ' · passes gate' : ' · below gate');
      btn.append(top, badges, lv, time);
      btn.addEventListener('click', () => selectSignal(s));
      li.append(btn);
      return li;
    }));
    renderSignalActions(snap);
  }

  function renderSignalActions(snap) {
    const box = $('signal-actions');
    const s = ui.selected;
    if (!s) { box.hidden = true; return; }
    box.hidden = false;
    const paused = !snap || snap.status.fillsPaused;
    const hasPos = Boolean(snap && snap.ledger.position);
    $('selected-signal-text').textContent = 'Selected: ' + ui.symbol + ' ' + s.direction + ' · composite ' + s.compositeScore.toFixed(1) +
      ' · entry ' + fmtP(s.entryReference) + ' / stop ' + fmtP(s.plan && s.plan.stop) + ' / target ' + fmtP(s.plan && s.plan.target) +
      '. Clicking a signal only highlights it — nothing is executed.';
    // Kept clickable while the feed warms up and even when other positions are open.
    $('paper-order-signal').disabled = !s.plan;
    const methods = (s.methods || []).map(m => m.name + ' ' + (m.bias || '') + ' (' + Math.round(m.score) + ')').join(', ');
    $('selected-signal-text').textContent = 'Selected: ' + ui.symbol + ' ' + s.direction + ' · composite ' + s.compositeScore.toFixed(1) + (s.passed ? ' (passes gate)' : ' (below gate)') +
      ' · entry ' + fmtP(s.entryReference) + ' / stop ' + fmtP(s.plan && s.plan.stop) + ' / target ' + fmtP(s.plan && s.plan.target) +
      ' · R:R ' + (s.riskReward ?? '—') + (methods ? ' · strategies: ' + methods : '') +
      (s.signalTimestampUtc ? ' · bar ' + s.signalTimestampUtc : '') +
      '. Selecting a signal only shows its details — nothing is executed until you tap Place paper order.';
  }

  function selectSignal(s) {
    ui.selected = ui.selected && ui.selected.id === s.id ? null : { ...s, symbolKey: ui.symbol + ui.timeframe };
    const snap = currentSnapshot();
    renderSignals(snap); renderBreakdown(snap); renderChart(snap);
  }

  function renderLedger(snap) {
    if (!snap) return;
    const L = snap.ledger;
    const st = snap.status;
    $('lm-balance').textContent = fmtMoney(L.balance);
    $('lm-unreal').textContent = (L.unrealizedPnl >= 0 ? '+' : '') + fmtMoney(L.unrealizedPnl);
    $('lm-real').textContent = (L.realizedPnl >= 0 ? '+' : '') + fmtMoney(L.realizedPnl);
    $('lm-dd').textContent = fmtMoney(L.riskSnapshot.markedToMarketDrawdown) + ' (' + L.riskSnapshot.markedToMarketDrawdownPct.toFixed(2) + '%)';
    $('lm-locks').textContent = 'Daily loss ' + (L.dailyRisk.dailyLossLocked ? 'LOCKED' : 'open') + ' ($' + DAILY_LOSS_LIMIT + ') · Drawdown ' + (L.drawdownLocked ? 'LOCKED' : 'open') + ' (' + DRAWDOWN_LOCK_PCT + '%)';
    const openList = Array.isArray(L.openPositions) ? L.openPositions : (L.position ? [L.position] : []);
    const avail = Number.isFinite(L.availableBalance) ? L.availableBalance : L.balance;
    if (!openList.length) {
      $('lm-position').textContent = 'Flat · Avail ' + fmtMoney(avail);
    } else if (openList.length === 1) {
      const p = openList[0];
      const amtTag = p.notional ? ' (' + fmtMoney(p.notional) + ')' : '';
      $('lm-position').textContent = '#' + (p.num || 1) + ' ' + p.direction + ' ' + p.symbol + amtTag + ' @ ' + p.entry.toFixed(Feed.getSymbol(p.symbol).digits) + ' · Avail ' + fmtMoney(avail);
    } else {
      $('lm-position').textContent = openList.length + ' open (' + fmtMoney(L.allocatedNotional || 0) + ' deployed) · Avail ' + fmtMoney(avail);
    }
    // Always keep Buy/Sell clickable so you can stack multiple positions (engine enforces buying power & risk locks).
    $('paper-close').disabled = !openList.length;
    $('paper-long').disabled = false;
    $('paper-short').disabled = false;
    renderLivePositionsBar(snap);
    renderQuickTrade(snap);
    const body = $('lm-trades');
    body.replaceChildren(...L.trades.slice(0, 8).map(t => {
      const tr = document.createElement('tr');
      for (const v of [t.symbol, t.direction, String(t.size), t.entry.toFixed(Feed.getSymbol(t.symbol).digits), t.exit.toFixed(Feed.getSymbol(t.symbol).digits), (t.pnl >= 0 ? '+' : '') + fmtMoney(t.pnl), t.reason]) {
        const td = document.createElement('td'); td.textContent = v; tr.append(td);
      }
      return tr;
    }));
  }

  // ---------- Quick Trade (Manual): dollar-amount paper orders, synced with the $5,000 ledger ----------
  const DEFAULT_AMOUNT = 500;
  function amountInputs() { return [$('qt-amount'), $('ledger-amount')].filter(Boolean); }
  function readAmount() {
    const el = $('qt-amount') || $('ledger-amount');
    if (!el) return undefined;
    const raw = String(el.value).trim();
    if (raw === '') return NaN;
    return Number(raw);
  }
  function syncAmount(from) {
    for (const el of amountInputs()) if (el !== from) el.value = from.value;
  }
  for (const el of amountInputs()) {
    el.addEventListener('input', () => syncAmount(el));
    el.addEventListener('change', () => { syncAmount(el); savePrefsNow(); });
  }
  for (const b of document.querySelectorAll('.qt-preset')) {
    b.addEventListener('click', () => {
      const v = b.dataset.amount;
      for (const el of amountInputs()) el.value = v;
      updateAmountHelp();
      savePrefsNow();
    });
  }
  function pnlStatusLabel(un) {
    if (un > 0.004) return { label: 'IN THE GREEN', sign: 'pos' };
    if (un < -0.004) return { label: 'IN THE RED', sign: 'neg' };
    return { label: 'EVEN', sign: 'flat' };
  }

  function fmtSignedMoney(n) {
    return (n > 0 ? '+$' : n < 0 ? '-$' : '$') + Math.abs(n).toFixed(2);
  }

  function levelClearBtn(positionId, kind) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'lp-lvl-clear';
    b.dataset.clearLevel = kind;
    b.dataset.posId = positionId;
    b.title = kind === 'tp' ? 'Remove Take Profit (run with no TP)' : 'Remove Stop Loss (run with no SL)';
    b.setAttribute('aria-label', b.title);
    b.textContent = '×';
    b.addEventListener('click', () => clearLevel(positionId, kind));
    return b;
  }
  function clearLevel(positionId, kind) {
    if (!ui.session) return;
    const req = { positionId };
    if (kind === 'tp') req.clearTarget = true; else req.clearStop = true;
    const res = ui.session.updateOpenPositionLevels(req);
    if (res.ok) {
      const p = res.position;
      setStatuses('#' + (p.num || 1) + ' ' + p.direction + ': ' + (kind === 'tp' ? 'Take Profit' : 'Stop Loss') + ' removed — this trade keeps running without it.');
      if ($('qt-status')) $('qt-status').dataset.kind = 'ok';
    }
    persistAll();
    renderAll();
  }

  function renderLivePositionsBar(snap) {
    const bar = $('live-positions-bar');
    if (!bar) return;
    const L = snap ? snap.ledger : null;
    const list = L && Array.isArray(L.openPositions) ? L.openPositions : (L && L.position ? [L.position] : []);
    const countEl = $('lp-count');
    const pill = $('lp-pnl-pill');
    const stateEl = $('lp-pnl-state');
    const valEl = $('lp-pnl-value');
    const closeAllBtn = $('lp-close-all');
    const listEl = $('lp-list');

    countEl.textContent = String(list.length);
    closeAllBtn.hidden = list.length < 2;

    if (!list.length) {
      pill.dataset.sign = 'flat';
      stateEl.textContent = 'FLAT';
      valEl.textContent = '$0.00 (0.00%)';
      const empty = document.createElement('p');
      empty.className = 'muted lp-empty';
      empty.textContent = 'No open positions — place a trade in Quick Trade to see your live Entry, TP, and SL bars on the chart.';
      listEl.replaceChildren(empty);
      return;
    }

    const totalUn = L.unrealizedPnl || 0;
    const totalNotional = list.reduce((sum, p) => sum + (Number.isFinite(p.notional) ? p.notional : p.size * p.entry * p.multiplier), 0);
    const totalPct = totalNotional > 0 ? (totalUn / totalNotional) * 100 : 0;
    const st = pnlStatusLabel(totalUn);
    pill.dataset.sign = st.sign;
    stateEl.textContent = st.label;
    valEl.textContent = fmtSignedMoney(totalUn) + ' (' + (totalPct >= 0 ? '+' : '') + totalPct.toFixed(2) + '%)';

    const livePx = snap ? snap.lastPrice : null;
    const rows = list.map((p, idx) => {
      const digits = Feed.getSymbol(p.symbol).digits;
      const notional = Number.isFinite(p.notional) ? p.notional : p.size * p.entry * p.multiplier;
      const un = Number.isFinite(p.unrealizedPnl) ? p.unrealizedPnl : 0;
      const pct = Number.isFinite(p.unrealizedPct) ? p.unrealizedPct : (notional > 0 ? (un / notional) * 100 : 0);
      const pSt = pnlStatusLabel(un);

      const row = document.createElement('div');
      row.className = 'lp-row';
      row.dataset.posId = p.id;
      row.dataset.sign = pSt.sign;

      const left = document.createElement('div');
      left.className = 'lp-row-main';
      const badge = document.createElement('span');
      badge.className = 'lp-side-badge ' + (p.direction === 'Long' ? 'is-long' : 'is-short');
      badge.textContent = '#' + (p.num || (idx + 1)) + ' ' + p.direction.toUpperCase();
      const symEl = document.createElement('span');
      symEl.className = 'lp-sym';
      symEl.textContent = p.symbol + ' ' + fmtMoney(notional);
      const pxEl = document.createElement('span');
      pxEl.className = 'lp-px';
      const liveStr = (p.symbol === ui.symbol && Number.isFinite(livePx)) ? livePx.toFixed(digits) : '—';
      pxEl.textContent = 'Entry ' + p.entry.toFixed(digits) + ' → Live ' + liveStr;
      left.append(badge, symEl, pxEl);

      const mid = document.createElement('div');
      mid.className = 'lp-row-levels';
      const tpEl = document.createElement('span');
      tpEl.className = 'lp-lvl lp-tp';
      tpEl.textContent = Number.isFinite(p.target) ? 'TP ' + p.target.toFixed(digits) : 'TP none';
      const slEl = document.createElement('span');
      slEl.className = 'lp-lvl lp-sl';
      slEl.textContent = Number.isFinite(p.stop) ? 'SL ' + p.stop.toFixed(digits) : 'SL none';
      mid.append(tpEl);
      if (Number.isFinite(p.target)) mid.append(levelClearBtn(p.id, 'tp'));
      mid.append(slEl);
      if (Number.isFinite(p.stop)) mid.append(levelClearBtn(p.id, 'sl'));

      const right = document.createElement('div');
      right.className = 'lp-row-right';
      const pnlEl = document.createElement('span');
      pnlEl.className = 'lp-row-pnl';
      pnlEl.dataset.sign = pSt.sign;
      pnlEl.textContent = fmtSignedMoney(un) + ' (' + (pct >= 0 ? '+' : '') + pct.toFixed(2) + '%)';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lp-close-btn';
      btn.dataset.closePos = p.id;
      btn.textContent = 'Close';
      btn.addEventListener('click', () => closePaper('Manual close', p.id));
      right.append(pnlEl, btn);

      row.append(left, mid, right);
      return row;
    });
    listEl.replaceChildren(...rows);
  }

  function updateAmountHelp(snap = currentSnapshot()) {
    const help = $('qt-amount-help');
    if (!help) return;
    const avail = snap && Number.isFinite(snap.ledger.availableBalance) ? snap.ledger.availableBalance : (snap ? snap.ledger.balance : START_BALANCE);
    const amt = readAmount();
    const px = snap ? snap.lastPrice : null;
    let txt = 'Available buying power: ' + fmtMoney(avail) + '.';
    if (Number.isFinite(amt) && amt > 0 && px) {
      const qty = amt / (px * sym().multiplier);
      txt += ' ≈ ' + qty.toFixed(sym().assetClass === 'forex' ? 0 : 6) + ' ' + ui.symbol + ' @ ' + fmtP(px) + '.';
    }
    help.textContent = txt;
  }

  function setStatuses(msg) {
    if ($('paper-status')) $('paper-status').textContent = msg;
    if ($('qt-status')) $('qt-status').textContent = msg;
  }

  // Can a manual paper order fill right now? (mirrors session rules; used only for status text)
  function manualFillReadiness(snap) {
    if (!snap) return { ok: false, msg: 'Loading market data…' };
    const st = snap.status;
    if (snap.lastPrice === null) return { ok: false, msg: 'Waiting for released delayed candles before a paper order can fill.' };
    if (!st.fillsPaused) return { ok: true, msg: '' };
    if (st.feedHealth === 'buffering') return { ok: true, warmup: true, msg: 'Warming up the 20s delay buffer — manual paper orders fill now at the last released delayed candle price (' + fmtP(snap.lastPrice) + ').' };
    if (st.feedHealth === 'disconnected' && /connecting live stream/i.test(st.statusDetail || '')) return { ok: true, warmup: true, msg: 'Connecting to the live stream — manual paper orders fill now at the last released delayed candle price (' + fmtP(snap.lastPrice) + ').' };
    return { ok: false, msg: st.fillsPausedReason || 'Simulated fills paused.' };
  }

  function renderQuickTrade(snap) {
    const box = $('quick-trade');
    if (!box) return;
    const L = snap ? snap.ledger : null;
    const openList = L && Array.isArray(L.openPositions) ? L.openPositions : (L && L.position ? [L.position] : []);
    const posBox = $('qt-position');
    posBox.hidden = !openList.length;
    // Keep Buy, Sell, and Amount always enabled so you can stack multiple positions!
    $('qt-buy').disabled = false;
    $('qt-sell').disabled = false;
    $('qt-close').disabled = !openList.length;
    for (const el of amountInputs()) el.disabled = false;
    if (openList.length) {
      const totalUn = L.unrealizedPnl || 0;
      const totalNotional = openList.reduce((sum, p) => sum + (Number.isFinite(p.notional) ? p.notional : p.size * p.entry * p.multiplier), 0);
      const totalPct = totalNotional > 0 ? (totalUn / totalNotional) * 100 : 0;
      const st = pnlStatusLabel(totalUn);
      const latest = openList[openList.length - 1];
      const digits = Feed.getSymbol(latest.symbol).digits;
      const livePx = snap && Number.isFinite(snap.lastPrice) ? snap.lastPrice.toFixed(digits) : '—';
      $('qt-position-text').textContent = openList.length === 1
        ? ('1 open · Entry ' + latest.entry.toFixed(digits) + ' → Live ' + livePx)
        : (openList.length + ' open (' + fmtMoney(totalNotional) + ') · Live ' + livePx);
      const pnlEl = $('qt-position-pnl');
      pnlEl.textContent = st.label + ' · ' + fmtSignedMoney(totalUn) + ' (' + (totalPct >= 0 ? '+' : '') + totalPct.toFixed(2) + '%)';
      pnlEl.dataset.sign = st.sign;
      posBox.dataset.sign = st.sign;
      $('qt-close').textContent = openList.length > 1 ? 'Close All (' + openList.length + ')' : 'Close Position';
    }
    updateAmountHelp(snap);
    const r = manualFillReadiness(snap);
    box.dataset.ready = r.ok ? (r.warmup ? 'warmup' : 'yes') : 'no';
    const qs = $('qt-status');
    // Keep the result of the last action visible unless readiness changed to a blocking state.
    if (!r.ok) qs.textContent = r.msg;
    else if (r.warmup && (!qs.textContent || qs.dataset.kind === 'blocked')) { qs.textContent = r.msg; qs.dataset.kind = 'warmup'; }
    else if (!r.warmup && qs.dataset.kind === 'warmup') { qs.textContent = ''; qs.dataset.kind = ''; }
    if (!r.ok) qs.dataset.kind = 'blocked';
  }

  function renderAll(snap = currentSnapshot()) {
    renderStatus(snap); renderChart(snap); renderBreakdown(snap); renderSignals(snap); renderLedger(snap);
  }

  // ---------- paper orders (gated by delayed session) ----------
  function openPaper(direction, stop, target, sourceLabel, amountUsd) {
    if (!ui.session) { setStatuses('Market session is still loading — try again in a moment.'); return; }
    const req = { direction, stop, target, sourceLabel, allowReleasedPriceWhilePaused: true };
    if (amountUsd !== undefined) req.amountUsd = amountUsd;
    const res = ui.session.openPaperOrder(req, Date.now());
    const statusEl = $('paper-status');
    if (!res.ok) {
      statusEl.textContent = res.reason || ('Order rejected (' + res.code + ').');
    } else {
      const p = res.position;
      const amtTxt = p.notionalUsd !== null && p.notionalUsd !== undefined ? ' · size ' + fmtMoney(p.notionalUsd) + ' (' + p.size + ')' : '';
      const fillTxt = res.filledAtLastReleasedPrice ? ' Filled at the last released delayed candle price while the live delay buffer warms up.' : '';
      statusEl.textContent = 'Paper ' + p.direction + ' opened @ ' + fmtP(p.entry) + amtTxt + ' (as-of ' + fmtUtcShort(p.openedAt) + ', risk ≈ ' + fmtMoney(p.riskAtStop) + '). Simulated only.' + fillTxt;
    }
    if ($('qt-status')) { $('qt-status').textContent = statusEl.textContent; $('qt-status').dataset.kind = res.ok ? 'ok' : 'blocked'; }
    persistAll();
    renderAll();
  }

  function closePaper(reason, positionId, closeAll = false) {
    if (!ui.session) return;
    const res = ui.session.closePaperOrder({ positionId, closeAll, reason, allowReleasedPriceWhilePaused: true }, Date.now());
    const statusEl = $('paper-status');
    if (!res.ok) {
      statusEl.textContent = res.reason || ('Close rejected (' + res.code + ').');
    } else if (closeAll && Array.isArray(res.trades)) {
      const totalPnl = res.trades.reduce((s, t) => s + t.pnl, 0);
      statusEl.textContent = 'Closed ' + res.trades.length + ' paper positions · Total P&L ' + fmtSignedMoney(totalPnl) + '.';
    } else {
      const t = res.trade;
      statusEl.textContent = 'Paper #' + (t.num || 1) + ' ' + t.direction + ' closed (' + t.reason + ') @ ' + fmtP(t.exit) + ' · P&L ' + fmtSignedMoney(t.pnl) + '.';
    }
    if ($('qt-status')) { $('qt-status').textContent = statusEl.textContent; $('qt-status').dataset.kind = res.ok ? 'ok' : 'blocked'; }
    persistAll();
    renderAll();
  }

  // ---------- feed lifecycle (zero silent synthetic substitution) ----------
  function stopStream() {
    if (ui.stream) { try { ui.stream.close(); } catch (_) {} ui.stream = null; }
    if (ui.simTimer) { clearInterval(ui.simTimer); ui.simTimer = null; }
    ui.simTicker = null;
  }
  // Persist the current session's paper account into its own bucket before the session goes away.
  function persistAccount() {
    if (ui.session && typeof ui.session.exportAccountState === 'function') {
      const acct = ui.session.exportAccountState();
      ui.accounts.save(ui.sessionMode, acct);
      saveAccountBucket(ui.sessionMode, acct);
    }
    saveSimStateNow();
  }
  function destroySession() {
    persistAccount();
    stopStream();
    if (ui.session) { ui.session.destroy(); ui.session = null; }
    ui.selected = null;
    ui.lastCompletedCount = -1;
  }

  // ---------- "While you were away" chronological catch-up ----------
  function fmtDur(ms) {
    const m = Math.round(ms / 60000);
    if (m < 1) return Math.max(1, Math.round(ms / 1000)) + 's';
    if (m < 60) return m + 'm';
    const h = Math.floor(m / 60);
    if (h < 48) return h + 'h' + (m % 60 ? ' ' + (m % 60) + 'm' : '');
    return Math.floor(h / 24) + 'd ' + (h % 24) + 'h';
  }
  function renderAwayBanner() {
    const el = $('away-banner');
    if (!el) return;
    if (!ui.awayBanner) { el.hidden = true; return; }
    el.hidden = false;
    $('away-banner-text').textContent = ui.awayBanner;
  }
  function buildAwayText(summary, awayMs, note) {
    const parts = [];
    for (const c of summary.closed) {
      parts.push('1 trade closed (' + fmtSignedMoney(c.pnl) + ' ' + c.exitKind + ' hit on ' + c.symbol + ' ' + c.direction +
        (c.bothTouchedSameCandle ? ', stop counted first' : '') + ')');
    }
    for (const o of summary.stillOpen) {
      const un = Number.isFinite(o.unrealizedPnl) ? o.unrealizedPnl : 0;
      const lbl = un > 0 ? 'IN THE GREEN' : un < 0 ? 'IN THE RED' : 'FLAT';
      const lv = [];
      if (!Number.isFinite(o.stop)) lv.push('no SL');
      if (!Number.isFinite(o.target)) lv.push('no TP');
      parts.push('1 trade still open (' + o.symbol + ' ' + o.direction + ' · ' + lbl + ' ' + fmtSignedMoney(un) + (lv.length ? ' · ' + lv.join(', ') : '') + ')');
    }
    return 'While you were away (' + fmtDur(awayMs) + '): ' + parts.join(' · ') + (note ? ' · ' + note : '');
  }

  /**
   * Run catch-up for the CURRENT session if it holds restored open positions.
   * trigger: 'load' (page load / tab reopen) or 'visible' (tab visible again after >5s hidden).
   */
  async function runAwayCatchUp(gen, trigger) {
    if (!ui.session || gen !== ui.generation || ui.catchupBusy) return null;
    const before = ui.session.getSnapshot();
    const open = before.ledger.openPositions || [];
    if (!open.length) return null;
    ui.catchupBusy = true;
    try {
      const now = Date.now();
      // Wall-clock time the user was actually away = now - last time this account was saved
      // (saved every second while open and on tab close/hide). Exchange-time lag (20s delay) never counts as "away".
      const wallAwayMs = trigger === 'visible'
        ? (Number.isFinite(ui.hiddenForMs) ? ui.hiddenForMs : 0)
        : (Number.isFinite(ui.prevSavedAtMs[ui.sessionMode]) ? Math.max(0, now - ui.prevSavedAtMs[ui.sessionMode]) : 0);
      const awayLongEnough = trigger === 'visible' || wallAwayMs >= 5000;
      let bars = [];
      let intervalMs;
      let awayMs = 0;
      if (ui.sessionMode === 'simulated-demo') {
        const sim = DS.loadSimState(ui.symbol, store);
        if (!sim) return null;
        awayMs = Math.max(wallAwayMs, now - sim.lastMs);
        if (now - sim.lastMs < 5000 && !awayLongEnough) return null;
        const g = Feed.generateElapsedSimulatedBars({ symbol: ui.symbol, fromMs: sim.lastMs, toMs: now, startPrice: sim.lastPrice, seed: sim.seed, maxBars: 500 });
        bars = g.bars;
        intervalMs = g.intervalMs;
        // Continue the simulated stream from the caught-up price so the chart reflects elapsed time.
        if (bars.length && Number.isFinite(g.endPrice)) {
          ui.session.ingestTick({ symbol: ui.symbol, price: g.endPrice, size: 0, timeMs: now, simulated: true }, now);
          if (ui.simTicker) ui.simTicker = Feed.createSimulatedTicker({ symbol: ui.symbol, startPrice: g.endPrice, seed: 7, startMs: now });
        }
      } else {
        const mine = open.filter(p => p.symbol === ui.symbol);
        if (!mine.length) return null;
        const evals = mine.map(p => Number.isFinite(p.lastEvaluatedMs) ? p.lastEvaluatedMs : p.openedAtMs).filter(Number.isFinite);
        if (!evals.length) return null;
        const from = Math.min(...evals);
        awayMs = wallAwayMs;
        const res = await Feed.fetchCryptoHistoryRange({ symbol: ui.symbol, startMs: from, endMs: now });
        if (gen !== ui.generation || !ui.session) return null;
        if (res.unavailable) {
          ui.awayBanner = 'While you were away (' + fmtDur(awayMs) + '): price history unavailable — your open trades were kept exactly as saved.';
          renderAwayBanner();
          return null;
        }
        bars = res.bars;
        intervalMs = res.intervalMs;
      }
      const summary = ui.session.reconcileAwayBars({ bars, nowMs: Date.now(), intervalMs });
      if (!summary || !summary.ok) return null;
      persistAll();
      // Banner only when (a) a saved position closed while away, or (b) the user was really away >= 5s with open positions.
      if (summary.closed.length || (awayLongEnough && summary.stillOpen.length)) {
        ui.awayBanner = buildAwayText(summary, Math.max(awayMs, wallAwayMs));
        renderAwayBanner();
      }
      renderAll();
      return summary;
    } finally {
      ui.catchupBusy = false;
    }
  }

  // Explicit Simulated Demo Stream: only for stocks/forex/E-mini futures with NO configured live adapter.
  // Separate session (sessionMode 'simulated-demo'), zero delay, every bar/tick tagged simulated: true.
  function startSimulatedDemo(gen) {
    const now = Date.now();
    applyPendingReset('simulated-demo');
    ui.session = DelayedSession.createDelayedMarketSession({
      symbol: ui.symbol,
      timeframe: ui.timeframe,
      sessionMode: 'simulated-demo',
      targetDelayMs: 0,
      startingBalance: START_BALANCE,
      dailyLossLimit: DAILY_LOSS_LIMIT,
      drawdownLockPct: DRAWDOWN_LOCK_PCT,
      threshold: ui.threshold,
      autoExecute: false,
      accountState: ui.accounts.load('simulated-demo'),
      providerId: 'simulated-demo',
      providerLabel: 'Simulated Demo Stream',
      rightsNote: 'Generated demo prices only — not live market data.'
    });
    const bars = Feed.generateSimulatedBars({ symbol: ui.symbol, timeframe: ui.timeframe, count: 300, endMs: now, seed: 7 });
    ui.session.seedHistory({ bars, simulated: true, providerId: 'simulated-demo', providerLabel: 'Simulated Demo Stream' }, now);
    ui.session.setConnectionStatus({ kind: 'simulated', providerId: 'simulated-demo', providerLabel: 'Simulated Demo Stream', detail: 'Simulated Demo Stream running (not live market data).' }, now);
    const last = bars.length ? bars[bars.length - 1].close : undefined;
    ui.simTicker = Feed.createSimulatedTicker({ symbol: ui.symbol, startPrice: last, seed: 7, startMs: now });
    ui.simTimer = setInterval(() => {
      if (gen !== ui.generation || !ui.session || !ui.simTicker) return;
      const t = ui.simTicker.next(1000);
      ui.session.ingestTick({ ...t, timeMs: Date.now(), simulated: true }, Date.now());
    }, 1000);
    renderAll();
    runAwayCatchUp(gen, 'load');
  }

  async function startFeed() {
    destroySession();
    const gen = ++ui.generation;
    const choice = Feed.resolvePaperSessionMode(ui.symbol);
    ui.sessionMode = choice.sessionMode;
    updateTopBanner();
    if (choice.sessionMode === 'simulated-demo') { startSimulatedDemo(gen); return; }
    applyPendingReset('market');
    ui.session = DelayedSession.createDelayedMarketSession({
      symbol: ui.symbol,
      timeframe: ui.timeframe,
      sessionMode: 'market',
      allowSyntheticFallback: false,
      targetDelayMs: Feed.TARGET_DELAY_MS,
      startingBalance: START_BALANCE,
      dailyLossLimit: DAILY_LOSS_LIMIT,
      drawdownLockPct: DRAWDOWN_LOCK_PCT,
      threshold: ui.threshold,
      autoExecute: false,
      accountState: ui.accounts.load('market')
    });
    ui.session.setConnectionStatus({ kind: 'reconnecting', detail: 'Fetching delayed history…' }, Date.now());
    renderAll();

    // allowSyntheticFallback is strictly FALSE in Market (Paper)
    const seed = await Feed.seedCandles({ symbol: ui.symbol, timeframe: ui.timeframe, limit: 300, allowSyntheticFallback: false });
    if (gen !== ui.generation || !ui.session) return;

    if (!seed.unavailable && seed.bars.length) {
      ui.session.seedHistory({
        bars: seed.bars,
        providerId: seed.provider,
        providerLabel: seed.providerLabel,
        providerNativeDelayMs: seed.nativeDelayMs,
        rightsNote: seed.rightsNote,
        simulated: false
      }, Date.now());
      ui.session.setConnectionStatus({
        kind: 'snapshot',
        providerId: seed.provider,
        providerLabel: seed.providerLabel,
        providerNativeDelayMs: seed.nativeDelayMs,
        rightsNote: seed.rightsNote,
        detail: 'Historical candles gated to cutoff; connecting live stream…'
      }, Date.now());
    } else {
      ui.session.setConnectionStatus({
        kind: 'disconnected',
        providerId: seed.provider,
        providerLabel: seed.providerLabel,
        rightsNote: seed.rightsNote,
        detail: seed.reason || 'Market data unavailable.'
      }, Date.now());
    }

    renderAll();
    await runAwayCatchUp(gen, 'load');
    if (gen !== ui.generation || !ui.session) return;
    if (ui.mode !== 'live') return;

    ui.stream = Feed.openStream({ symbol: ui.symbol, allowSyntheticFallback: false }, {
      onTick: tick => {
        if (gen !== ui.generation || !ui.session) return;
        ui.session.ingestTick(tick, Date.now());
      },
      onStatus: st => {
        if (gen !== ui.generation || !ui.session) return;
        ui.session.setConnectionStatus({
          kind: st.kind,
          providerId: st.provider,
          providerLabel: st.providerLabel,
          providerNativeDelayMs: st.nativeDelayMs,
          rightsNote: st.rightsNote,
          detail: st.detail
        }, Date.now());
        renderStatus(currentSnapshot());
      }
    });
  }

  // Unified delayed cutoff clock loop: releases buffered ticks at <= cutoffMs, updates lag & staleness
  setInterval(() => {
    if (ui.mode !== 'live' || !ui.session) return;
    ui.session.advanceClock(Date.now());
    const snap = ui.session.getSnapshot();
    const doneCount = snap.completedBars.length;
    if (doneCount !== ui.lastCompletedCount) {
      ui.lastCompletedCount = doneCount;
      renderAll(snap);
    } else {
      renderStatus(snap);
      renderChart(snap);
      renderLedger(snap);
      renderSignalActions(snap);
    }
  }, 250);

  // Persist trading state continuously (tick evaluation) so a sudden tab close loses nothing.
  setInterval(() => {
    if (!ui.session || ui.catchupBusy) return;
    persistAccount();
  }, 1000);

  // Save immediately on tab close / navigation / hide; catch up when returning after >5s hidden.
  window.addEventListener('beforeunload', persistAll);
  window.addEventListener('pagehide', persistAll);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      ui.hiddenAtMs = Date.now();
      persistAll();
    } else if (document.visibilityState === 'visible') {
      const hiddenFor = ui.hiddenAtMs !== null ? Date.now() - ui.hiddenAtMs : 0;
      ui.hiddenAtMs = null;
      ui.hiddenForMs = hiddenFor;
      if (hiddenFor > 5000 && ui.mode === 'live') runAwayCatchUp(ui.generation, 'visible');
    }
  });

  // ---------- Interactive Lightweight Charts setup ----------
  function renderTradingView() {
    ensureInteractiveChart();
    const fut = $('tv-futures-note');
    if (fut) {
      fut.hidden = ui.sessionMode !== 'simulated-demo';
      if (!fut.hidden) {
        fut.textContent = ui.symbol + ' is running on the Simulated Demo Stream (no CME embed block) — Entry, TP, and SL bars stay synced directly to your $5,000 paper ledger.';
      }
    }
    if ($('tv-attribution')) {
      $('tv-attribution').href = 'https://www.tradingview.com/lightweight-charts/';
      $('tv-attribution').textContent = 'Powered by TradingView Lightweight Charts';
    }
    if ($('tv-status')) {
      $('tv-status').textContent = ui.symbol + ' · ' + ui.timeframe + ' · drag TP/SL bars directly on chart';
    }
    const snap = currentSnapshot();
    if (snap) renderChart(snap);
  }

  // ---------- mode toggle (strict isolation between Market (Paper) and Offline Replay) ----------
  const replaySections = () => [document.querySelector('.workspace'), $('offline-replay')].filter(Boolean);
  function updateTopBanner() {
    const banner = $('top-mode-banner');
    if (!banner) return;
    if (ui.mode !== 'live') {
      banner.textContent = 'OFFLINE REPLAY (SYNTHETIC DATA ONLY) — ISOLATED FROM MARKET (PAPER) · NO LIVE DATA OR REAL ORDERS · $5,000 Simulated Ledger';
    } else if (ui.sessionMode === 'simulated-demo') {
      banner.textContent = Feed.SIMULATED_DEMO_BADGE + ' · 100% SIMULATED PAPER EXECUTION · NO REAL ORDERS';
    } else {
      banner.textContent = 'MARKET (PAPER) — DELAYED MARKET DATA (TARGET 20s BEHIND EXCHANGE) · 100% SIMULATED PAPER EXECUTION · NO REAL ORDERS · $5,000 Ledger';
    }
  }

  function setMode(mode) {
    if (mode === ui.mode && (mode !== 'live' || ui.session)) return; // no-op: never restart/reset the current session
    ui.mode = mode;
    $('mode-live').setAttribute('aria-pressed', String(mode === 'live'));
    $('mode-replay').setAttribute('aria-pressed', String(mode === 'replay'));
    panel.hidden = mode !== 'live';
    updateTopBanner();
    for (const s of replaySections()) s.hidden = mode === 'live';
    if (mode === 'live') {
      startFeed();
    } else {
      destroySession();
    }
    renderStatus(currentSnapshot());
  }

  // ---------- selectors ----------
  function fillSymbols() {
    const sel = $('live-symbol');
    sel.replaceChildren(...Feed.symbolsFor(ui.assetClass).map(s => {
      const o = document.createElement('option'); o.value = s.symbol; o.textContent = s.symbol + ' — ' + s.label; return o;
    }));
    if (!Feed.symbolsFor(ui.assetClass).some(s => s.symbol === ui.symbol)) ui.symbol = Feed.symbolsFor(ui.assetClass)[0].symbol;
    sel.value = ui.symbol;
  }

  $('mode-live').addEventListener('click', () => setMode('live'));
  $('mode-replay').addEventListener('click', () => setMode('replay'));
  $('live-asset').addEventListener('change', e => {
    const snap = currentSnapshot();
    if (snap && snap.ledger.position) { $('paper-status').textContent = 'Close the open paper position before switching markets. Your open trade and paper account are unchanged.'; e.target.value = ui.assetClass; return; }
    ui.assetClass = e.target.value; fillSymbols(); startFeed(); renderTradingView(); savePrefsNow();
  });
  $('live-symbol').addEventListener('change', e => {
    const snap = currentSnapshot();
    if (snap && snap.ledger.position) { $('paper-status').textContent = 'Close the open paper position before switching symbols. Your open trade and paper account are unchanged.'; e.target.value = ui.symbol; return; }
    ui.symbol = e.target.value; startFeed(); renderTradingView(); savePrefsNow();
  });
  $('live-timeframe').addEventListener('change', e => {
    const snap = currentSnapshot();
    if (snap && snap.ledger.position) {
      $('paper-status').textContent = 'Close the open paper position before switching timeframes. Your open trade and paper account are unchanged.';
      e.target.value = ui.timeframe;
      return;
    }
    ui.timeframe = e.target.value; startFeed(); renderTradingView(); savePrefsNow();
    $('paper-status').textContent = 'Timeframe switched to ' + ui.timeframe + '. Paper account balance, realized P&L, and risk locks are preserved.';
  });
  $('live-threshold').addEventListener('change', e => {
    ui.threshold = Threshold.clampThreshold(e.target.value);
    e.target.value = String(ui.threshold);
    if (ui.session) ui.session.setThreshold(ui.threshold);
    renderAll();
    savePrefsNow();
  });
  $('clear-selection').addEventListener('click', () => { ui.selected = null; renderAll(); });
  $('paper-order-signal').addEventListener('click', () => {
    const s = ui.selected;
    if (!s || !s.plan) return;
    openPaper(s.direction, s.plan.stop, s.plan.target, 'Manual paper order from selected signal');
  });
  function manualFromEvaluation(direction, amountUsd) {
    const snap = currentSnapshot();
    const e = snap && snap.evaluation;
    const px = snap ? snap.lastPrice : null;
    if (px === null) {
      setStatuses('Waiting for released delayed candles and price before placing a paper order.');
      return;
    }
    if (amountUsd !== undefined && (!Number.isFinite(amountUsd) || amountUsd <= 0)) {
      setStatuses('Enter a dollar amount greater than $0.');
      return;
    }
    let stop, target;
    const rp = v => Number(v.toFixed(sym().digits));
    if (e && e.plan && e.direction === direction &&
        ((direction === 'Long' && e.plan.stop < px && px < e.plan.target) ||
         (direction === 'Short' && e.plan.target < px && px < e.plan.stop))) {
      stop = e.plan.stop;
      target = e.plan.target;
    } else {
      const atrDist = (e && Number.isFinite(e.atr) && e.atr > 0) ? e.atr : null;
      const slDist = Math.max(atrDist ? 1.5 * atrDist : px * 0.005, px * 0.0025);
      const tpDist = Math.max(atrDist ? 2.25 * atrDist : px * 0.0075, px * 0.0038);
      stop = rp(direction === 'Long' ? px - slDist : px + slDist);
      target = rp(direction === 'Long' ? px + tpDist : px - tpDist);
    }
    openPaper(direction, stop, target, amountUsd !== undefined ? 'Manual paper order · ' + fmtMoney(amountUsd) : 'Manual paper order', amountUsd);
  }
  $('paper-long').addEventListener('click', () => manualFromEvaluation('Long', readAmount()));
  $('paper-short').addEventListener('click', () => manualFromEvaluation('Short', readAmount()));
  $('paper-close').addEventListener('click', () => closePaper('Manual close'));
  if ($('qt-buy')) $('qt-buy').addEventListener('click', () => manualFromEvaluation('Long', readAmount()));
  if ($('qt-sell')) $('qt-sell').addEventListener('click', () => manualFromEvaluation('Short', readAmount()));
  if ($('qt-close')) $('qt-close').addEventListener('click', () => {
    const snap = currentSnapshot();
    const count = snap && snap.ledger && snap.ledger.openPositions ? snap.ledger.openPositions.length : 0;
    closePaper('Manual close', undefined, count > 1);
  });
  if ($('lp-close-all')) $('lp-close-all').addEventListener('click', () => closePaper('Close all', undefined, true));

  if ($('away-banner-dismiss')) $('away-banner-dismiss').addEventListener('click', () => { ui.awayBanner = null; renderAwayBanner(); });

  globalThis.Tr001LiveUI = {
    getSnapshot: currentSnapshot,
    getChart: () => ui.chart,
    persistAll,
    runAwayCatchUp: () => runAwayCatchUp(ui.generation, 'visible')
  };

  // ---------- Reset Demo Account (explicit, confirmed) ----------
  function setupResetButton() {
    const btn = $('reset-demo-account');
    if (!btn) return;
    const confirmBox = $('reset-demo-confirm');
    const yes = $('reset-demo-yes');
    const no = $('reset-demo-no');
    btn.addEventListener('click', () => { if (confirmBox) confirmBox.hidden = false; });
    if (no) no.addEventListener('click', () => { if (confirmBox) confirmBox.hidden = true; });
    if (yes) yes.addEventListener('click', () => {
      const bucket = ui.sessionMode;
      try { DS.clearPersistedAccount(bucket, store); } catch (_) {}
      // Drop the in-memory bucket by saving a fresh account below after restart.
      stopStream();
      if (ui.session) { ui.session.destroy(); ui.session = null; }
      // Restart with a fresh $5,000 account for THIS bucket only (the other bucket is untouched).
      freshBuckets.add(bucket);
      if (confirmBox) confirmBox.hidden = true;
      ui.awayBanner = null; renderAwayBanner();
      startFeed();
      $('paper-status').textContent = 'Demo account reset to $5,000 (' + (bucket === 'market' ? 'Market (Paper)' : 'Simulated Demo Stream') + ' account).';
    });
  }
  const freshBuckets = new Set();

  // Hourly (:00) schedule: 1-second countdown readout + automatic fresh evaluation when the hour rolls over.
  setInterval(() => {
    if (!Hourly) return;
    renderHourlyScheduleBar();
    if (ui.mode !== 'live' || !ui.session) return;
    const nowMs = Date.now();
    if (!ui.hourlyHistory.some(h => h.cycleHourMs === Hourly.getHourBucketMs(nowMs))) refreshHourlyAtRollover();
  }, 1000);

  // init
  restoreAccountsFromStorage();
  try {
    const prefs = DS.loadPrefs(store);
    if (prefs) {
      if (prefs.assetClass) ui.assetClass = prefs.assetClass;
      if (prefs.timeframe) ui.timeframe = prefs.timeframe;
      if (prefs.symbol) {
        try {
          const si = Feed.getSymbol(prefs.symbol);
          if (si && (!prefs.assetClass || si.assetClass === prefs.assetClass)) { ui.symbol = prefs.symbol; ui.assetClass = si.assetClass; }
        } catch (_) { /* unknown symbol ignored */ }
      }
      if (Number.isFinite(prefs.threshold)) ui.threshold = Threshold.clampThreshold(prefs.threshold);
      if (Number.isFinite(prefs.amount) && prefs.amount > 0) {
        for (const el of [$('qt-amount'), $('ledger-amount')]) if (el) el.value = String(prefs.amount);
      }
    }
  } catch (_) { /* ignore */ }
  if ($('live-asset')) $('live-asset').value = ui.assetClass;
  if ($('live-timeframe')) $('live-timeframe').value = ui.timeframe;
  setupResetButton();
  const thBounds = Threshold.uiThresholdBounds();
  $('live-threshold').min = String(thBounds.min); $('live-threshold').max = String(thBounds.max);
  $('live-threshold').value = String(ui.threshold);
  fillSymbols();
  renderTradingView();
  if (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(max-width: 980px)').matches) {
    const d = panel.querySelector('.signals-details'); if (d) d.open = false;
  }
  const online = typeof navigator === 'undefined' || navigator.onLine !== false;
  setMode(online ? 'live' : 'replay');
})();
