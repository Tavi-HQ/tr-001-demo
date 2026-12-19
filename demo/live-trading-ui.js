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
    accounts: DelayedSession.createPaperAccountStore()
  };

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

  // The custom AI Strategy canvas chart was removed from the UI; TradingView is the only visible chart.
  function renderChart(snap) { /* no-op */ }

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

  function renderSignals(snap) {
    const list = $('signals-list');
    const sigs = snap ? snap.signals : [];
    $('signals-count').textContent = String(sigs.length);
    if (!sigs.length) {
      const li = document.createElement('li'); li.className = 'muted'; li.textContent = ui.sessionMode === 'simulated-demo' ? 'No multi-method signals (composite ≥ 50) in simulated history yet.' : 'No multi-method signals (composite ≥ 50) in released delayed history yet.';
      list.replaceChildren(li); renderSignalActions(snap); return;
    }
    list.replaceChildren(...sigs.map(s => {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'signal-item' + (ui.selected && ui.selected.id === s.id ? ' selected' : '');
      btn.setAttribute('aria-pressed', String(Boolean(ui.selected && ui.selected.id === s.id)));
      const top = document.createElement('div'); top.className = 'sig-top';
      const dir = document.createElement('span'); dir.className = 'sig-dir ' + (s.direction === 'Long' ? 'long' : 'short'); dir.textContent = ui.symbol + ' ' + s.direction;
      const score = document.createElement('span'); score.className = 'sig-score'; score.textContent = s.compositeScore.toFixed(0) + (s.passed ? ' ✓' : '');
      top.append(dir, score);
      const badges = document.createElement('div'); badges.className = 'sig-badges';
      badges.append(...s.methods.map(badgeFor));
      const lv = document.createElement('div'); lv.className = 'sig-levels';
      lv.textContent = 'E ' + fmtP(s.entryReference) + ' · SL ' + fmtP(s.plan && s.plan.stop) + ' · TP ' + fmtP(s.plan && s.plan.target) + ' · R:R ' + (s.riskReward ?? '—');
      const time = document.createElement('div'); time.className = 'muted sig-time';
      time.textContent = (s.signalTimestampUtc || '') + (s.passed ? ' · passes gate' : ' · below gate');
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
    // Kept clickable while the feed warms up; the tap itself reports clearly if it cannot fill.
    $('paper-order-signal').disabled = !s.plan || hasPos;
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
    const p = L.position;
    $('lm-position').textContent = p ? p.direction + ' ' + p.size + ' ' + p.symbol + ' @ ' + p.entry.toFixed(Feed.getSymbol(p.symbol).digits) + ' · SL ' + p.stop + ' · TP ' + p.target : 'Flat';
    // Buttons stay clickable while the feed is paused: a tap always gives clear feedback (fills at the
    // last released delayed price during the 20s warm-up, or explains exactly why it cannot fill).
    $('paper-close').disabled = !p;
    $('paper-long').disabled = Boolean(p);
    $('paper-short').disabled = Boolean(p);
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
    el.addEventListener('change', () => syncAmount(el));
  }
  for (const b of document.querySelectorAll('.qt-preset')) {
    b.addEventListener('click', () => {
      const v = b.dataset.amount;
      for (const el of amountInputs()) el.value = v;
      updateAmountHelp();
    });
  }
  function updateAmountHelp(snap = currentSnapshot()) {
    const help = $('qt-amount-help');
    if (!help) return;
    const bal = snap ? snap.ledger.balance : START_BALANCE;
    const amt = readAmount();
    const px = snap ? snap.lastPrice : null;
    let txt = 'Available paper balance: ' + fmtMoney(bal) + '.';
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
    const p = L && L.position;
    const posBox = $('qt-position');
    posBox.hidden = !p;
    $('qt-buy').disabled = Boolean(p);
    $('qt-sell').disabled = Boolean(p);
    $('qt-close').disabled = !p;
    for (const el of amountInputs()) el.disabled = Boolean(p);
    if (p) {
      const digits = Feed.getSymbol(p.symbol).digits;
      const notional = p.notionalUsd !== null && p.notionalUsd !== undefined ? p.notionalUsd : p.size * p.entry * p.multiplier;
      $('qt-position-text').textContent = p.direction + ' ' + p.symbol + ' · ' + fmtMoney(notional) + ' (' + p.size + ') @ ' + p.entry.toFixed(digits);
      const un = L.unrealizedPnl;
      const pnlEl = $('qt-position-pnl');
      pnlEl.textContent = 'Live P&L ' + (un >= 0 ? '+' : '') + fmtMoney(un);
      pnlEl.dataset.sign = un > 0 ? 'pos' : un < 0 ? 'neg' : 'flat';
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
    renderAll();
  }

  function closePaper(reason) {
    if (!ui.session) return;
    const res = ui.session.closePaperOrder({ reason, allowReleasedPriceWhilePaused: true }, Date.now());
    const statusEl = $('paper-status');
    if (!res.ok) {
      statusEl.textContent = res.reason || ('Close rejected (' + res.code + ').');
    } else {
      const t = res.trade;
      statusEl.textContent = 'Paper position closed (' + t.reason + ') @ ' + fmtP(t.exit) + ' · P&L ' + fmtMoney(t.pnl) + '.';
    }
    if ($('qt-status')) { $('qt-status').textContent = statusEl.textContent; $('qt-status').dataset.kind = res.ok ? 'ok' : 'blocked'; }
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
      ui.accounts.save(ui.sessionMode, ui.session.exportAccountState());
    }
  }
  function destroySession() {
    persistAccount();
    stopStream();
    if (ui.session) { ui.session.destroy(); ui.session = null; }
    ui.selected = null;
    ui.lastCompletedCount = -1;
  }

  // Explicit Simulated Demo Stream: only for stocks/forex/E-mini futures with NO configured live adapter.
  // Separate session (sessionMode 'simulated-demo'), zero delay, every bar/tick tagged simulated: true.
  function startSimulatedDemo(gen) {
    const now = Date.now();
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
  }

  async function startFeed() {
    destroySession();
    const gen = ++ui.generation;
    const choice = Feed.resolvePaperSessionMode(ui.symbol);
    ui.sessionMode = choice.sessionMode;
    updateTopBanner();
    if (choice.sessionMode === 'simulated-demo') { startSimulatedDemo(gen); return; }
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

  // ---------- TradingView tab ----------
  function renderTradingView() {
    const host = $('tv-widget');
    const key = ui.symbol + '|' + ui.timeframe;
    const tvSym = Feed.tradingViewSymbol(ui.symbol);
    $('tv-attribution').href = Feed.tradingViewAttributionUrl(ui.symbol);
    $('tv-attribution').textContent = tvSym + ' chart by TradingView';
    const fut = $('tv-futures-note');
    fut.hidden = sym().assetClass !== 'futures';
    if (!fut.hidden) fut.textContent = 'TradingView proxy: ' + ui.symbol + ' is shown as ' + tvSym + ' (' + (ui.symbol === 'NQ' ? 'US Nas 100' : 'S&P 500') + ' index CFD from OANDA), because CME blocks E-mini futures symbols in the free embedded chart. Signals and paper orders still use the ' + ui.symbol + ' Simulated Demo Stream.';
    if (ui.tvLoadedKey === key) return;
    ui.tvLoadedKey = key;
    host.replaceChildren();
    const container = document.createElement('div');
    container.className = 'tradingview-widget-container';
    container.style.height = '100%'; container.style.width = '100%';
    const inner = document.createElement('div');
    inner.className = 'tradingview-widget-container__widget';
    inner.style.height = 'calc(100% - 32px)'; inner.style.width = '100%';
    const script = document.createElement('script');
    script.type = 'text/javascript';
    script.src = Feed.TRADINGVIEW_SCRIPT;
    script.async = true;
    script.textContent = JSON.stringify(Feed.tradingViewWidgetConfig(ui.symbol, ui.timeframe));
    script.onerror = () => { $('tv-status').textContent = 'TradingView widget could not load (offline or blocked). Signals and paper trading still work from the background price feed.'; };
    container.append(inner, script);
    host.append(container);
    $('tv-status').textContent = 'TradingView ' + tvSym + ' · interval ' + Feed.tradingViewInterval(ui.timeframe) + ' (external timing)';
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
    ui.assetClass = e.target.value; fillSymbols(); startFeed(); renderTradingView();
  });
  $('live-symbol').addEventListener('change', e => {
    const snap = currentSnapshot();
    if (snap && snap.ledger.position) { $('paper-status').textContent = 'Close the open paper position before switching symbols. Your open trade and paper account are unchanged.'; e.target.value = ui.symbol; return; }
    ui.symbol = e.target.value; startFeed(); renderTradingView();
  });
  $('live-timeframe').addEventListener('change', e => {
    const snap = currentSnapshot();
    if (snap && snap.ledger.position) {
      $('paper-status').textContent = 'Close the open paper position before switching timeframes. Your open trade and paper account are unchanged.';
      e.target.value = ui.timeframe;
      return;
    }
    ui.timeframe = e.target.value; startFeed(); renderTradingView();
    $('paper-status').textContent = 'Timeframe switched to ' + ui.timeframe + '. Paper account balance, realized P&L, and risk locks are preserved.';
  });
  $('live-threshold').addEventListener('change', e => {
    ui.threshold = Threshold.clampThreshold(e.target.value);
    e.target.value = String(ui.threshold);
    if (ui.session) ui.session.setThreshold(ui.threshold);
    renderAll();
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
    if (e && e.plan && e.direction === direction) { stop = e.plan.stop; target = e.plan.target; }
    else {
      const a = (e && e.atr) || px * 0.002;
      const rp = v => Number(v.toFixed(sym().digits));
      stop = rp(direction === 'Long' ? px - 1.5 * a : px + 1.5 * a);
      target = rp(direction === 'Long' ? px + 3 * a : px - 3 * a);
    }
    openPaper(direction, stop, target, amountUsd !== undefined ? 'Manual paper order · ' + fmtMoney(amountUsd) : 'Manual paper order', amountUsd);
  }
  $('paper-long').addEventListener('click', () => manualFromEvaluation('Long', readAmount()));
  $('paper-short').addEventListener('click', () => manualFromEvaluation('Short', readAmount()));
  $('paper-close').addEventListener('click', () => closePaper('Manual close'));
  if ($('qt-buy')) $('qt-buy').addEventListener('click', () => manualFromEvaluation('Long', readAmount()));
  if ($('qt-sell')) $('qt-sell').addEventListener('click', () => manualFromEvaluation('Short', readAmount()));
  if ($('qt-close')) $('qt-close').addEventListener('click', () => closePaper('Manual close'));

  // init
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
