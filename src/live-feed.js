'use strict';
/**
 * TR-001 · live-feed.js (Tavi) — Milestone 2 (Delayed Market Paper Timeline)
 *
 * Market data feed for the DEMO / PAPER trading chart across four asset classes:
 *   crypto   BTC-USD, ETH-USD, SOL-USD  — Coinbase Exchange public REST candles + public WS ticker
 *                                        (no auth), Binance public klines as REST fallback.
 *   stocks   SPY, AAPL, NVDA           — pluggable data-only adapter (Alpaca Paper / Finnhub).
 *   forex    EUR-USD, GBP-USD          — pluggable data-only adapter (OANDA Practice / Twelve Data).
 *   futures  ES, NQ                    — pluggable data-only adapter (Tradovate Demo / Databento / IBKR),
 *                                        explicit multipliers ES $50/pt, NQ $20/pt.
 *
 * Delay & isolation policy:
 *   - Market (Paper) targets 20 seconds behind exchange time where permitted (TARGET_DELAY_MS = 20000).
 *   - Longer native provider delays (e.g., 15-minute delayed equities) are honored without adding
 *     a second delay: effectiveDelayMs = max(targetDelayMs, providerNativeDelayMs).
 *   - Synthetic data is strictly isolated from Market (Paper) sessions with NO silent substitution.
 *     seedCandles() and openStream() default to allowSyntheticFallback = false and report
 *     disconnected/unavailable status when no real/adapter provider is reachable.
 *   - Provider rights: public/adapter feeds are for local/personal demo use only; confirm provider
 *     Terms of Service and redistribution rights before enabling external/multi-user use.
 *
 * Safety: market DATA only. No order transport, no broker execution, no credentials stored.
 * All normalization / tick aggregation / rollover / cutoff filtering is pure and deterministic,
 * so unit tests never touch the network.
 *
 * Bar schema (tr001-interfaces-v1 compatible, plus timestamp alias):
 *   { interfaceVersion, timestampUtc, timestamp, open, high, low, close, volume }
 *   timestampUtc = bar OPEN time, UTC ISO-8601 ending in Z.
 *
 * Zero dependencies. CommonJS + browser global (globalThis.Tr001LiveFeed).
 */
const Tr001LiveFeed = (() => {
  const INTERFACE_VERSION = 'tr001-interfaces-v1';
  const TARGET_DELAY_MS = 20000;
  const DEFAULT_STALE_THRESHOLD_MS = 15000;

  const TIMEFRAMES = Object.freeze({
    '1m': Object.freeze({ id: '1m', ms: 60000, coinbase: 60, binance: '1m' }),
    '5m': Object.freeze({ id: '5m', ms: 300000, coinbase: 300, binance: '5m' }),
    '15m': Object.freeze({ id: '15m', ms: 900000, coinbase: 900, binance: '15m' }),
    '1h': Object.freeze({ id: '1h', ms: 3600000, coinbase: 3600, binance: '1h' })
  });

  const ASSET_CLASSES = Object.freeze({
    crypto: Object.freeze({ id: 'crypto', label: 'Crypto', adapters: Object.freeze(['coinbase-public', 'binance-public']) }),
    stocks: Object.freeze({ id: 'stocks', label: 'Stocks', adapters: Object.freeze(['alpaca-paper', 'finnhub']) }),
    forex: Object.freeze({ id: 'forex', label: 'Forex', adapters: Object.freeze(['oanda-practice', 'twelve-data']) }),
    futures: Object.freeze({ id: 'futures', label: 'E-mini Futures', adapters: Object.freeze(['tradovate-demo', 'databento', 'ibkr']) })
  });

  const PROVIDER_METADATA = Object.freeze({
    coinbase: Object.freeze({
      id: 'coinbase', label: 'Coinbase Exchange Public', assetClass: 'crypto',
      nativeDelayMs: 0, requiresApiKey: false, paid: false, externalUseApproved: false,
      rightsNote: 'Public unauthenticated crypto feed for local/personal demo only. Confirm Coinbase Exchange API terms & redistribution rights before external use.'
    }),
    binance: Object.freeze({
      id: 'binance', label: 'Binance Public Market Data', assetClass: 'crypto',
      nativeDelayMs: 0, requiresApiKey: false, paid: false, externalUseApproved: false,
      rightsNote: 'Public unauthenticated crypto REST fallback for local/personal demo only. Confirm Binance data terms & regional/redistribution rights before external use.'
    }),
    'alpaca-paper': Object.freeze({
      id: 'alpaca-paper', label: 'Alpaca Paper', assetClass: 'stocks',
      nativeDelayMs: 0, requiresApiKey: true, paid: false, externalUseApproved: false,
      rightsNote: 'Requires adapter configuration. Confirm Alpaca/IEX or SIP market data licensing & redistribution rights before external use.'
    }),
    finnhub: Object.freeze({
      id: 'finnhub', label: 'Finnhub', assetClass: 'stocks',
      nativeDelayMs: 0, requiresApiKey: true, paid: false, externalUseApproved: false,
      rightsNote: 'Requires adapter configuration. Confirm Finnhub data license & redistribution rights before external use.'
    }),
    'oanda-practice': Object.freeze({
      id: 'oanda-practice', label: 'OANDA Practice', assetClass: 'forex',
      nativeDelayMs: 0, requiresApiKey: true, paid: false, externalUseApproved: false,
      rightsNote: 'Requires adapter configuration. Confirm OANDA Practice data terms before external use.'
    }),
    'twelve-data': Object.freeze({
      id: 'twelve-data', label: 'Twelve Data', assetClass: 'forex',
      nativeDelayMs: 0, requiresApiKey: true, paid: false, externalUseApproved: false,
      rightsNote: 'Requires adapter configuration. Confirm Twelve Data licensing & redistribution rights before external use.'
    }),
    'tradovate-demo': Object.freeze({
      id: 'tradovate-demo', label: 'Tradovate Demo', assetClass: 'futures',
      nativeDelayMs: 0, requiresApiKey: true, paid: false, externalUseApproved: false,
      rightsNote: 'Requires adapter configuration. Confirm CME/Tradovate futures data licensing before external use.'
    }),
    databento: Object.freeze({
      id: 'databento', label: 'Databento', assetClass: 'futures',
      nativeDelayMs: 0, requiresApiKey: true, paid: false, externalUseApproved: false,
      rightsNote: 'Requires adapter configuration. Confirm CME/Databento licensing & redistribution rights before external use.'
    }),
    ibkr: Object.freeze({
      id: 'ibkr', label: 'Interactive Brokers', assetClass: 'futures',
      nativeDelayMs: 0, requiresApiKey: true, paid: false, externalUseApproved: false,
      rightsNote: 'Requires adapter configuration. Confirm IBKR & exchange market data subscriptions/rights before external use.'
    }),
    schwab: Object.freeze({
      id: 'schwab', label: 'Schwab Trader API', assetClass: 'stocks',
      assetClasses: Object.freeze(['stocks', 'futures', 'options']),
      nativeDelayMs: 0, requiresApiKey: true, paid: false, externalUseApproved: false,
      status: 'pending_developer_confirmation',
      rightsNote: 'Charles Schwab Developer account awaiting confirmation. Confirm Schwab Trader API market data rights, entitlements & redistribution terms for stocks/equities and futures/options (where licensed) before any external/public display. Until a Schwab adapter is registered and configured, unconnected non-crypto symbols use the explicitly labeled Simulated Demo Stream.'
    })
  });

  const SYMBOLS = Object.freeze([
    { symbol: 'BTC-USD', assetClass: 'crypto', label: 'Bitcoin', basePrice: 65000, tickSize: 0.01, digits: 2, multiplier: 1, binance: 'BTCUSDT', vol: 0.0012 },
    { symbol: 'ETH-USD', assetClass: 'crypto', label: 'Ether', basePrice: 3400, tickSize: 0.01, digits: 2, multiplier: 1, binance: 'ETHUSDT', vol: 0.0016 },
    { symbol: 'SOL-USD', assetClass: 'crypto', label: 'Solana', basePrice: 150, tickSize: 0.01, digits: 2, multiplier: 1, binance: 'SOLUSDT', vol: 0.0022 },
    { symbol: 'SPY', assetClass: 'stocks', label: 'S&P 500 ETF', basePrice: 600, tickSize: 0.01, digits: 2, multiplier: 1, vol: 0.0008 },
    { symbol: 'AAPL', assetClass: 'stocks', label: 'Apple', basePrice: 240, tickSize: 0.01, digits: 2, multiplier: 1, vol: 0.0011 },
    { symbol: 'NVDA', assetClass: 'stocks', label: 'NVIDIA', basePrice: 140, tickSize: 0.01, digits: 2, multiplier: 1, vol: 0.0018 },
    { symbol: 'EUR-USD', assetClass: 'forex', label: 'Euro / US Dollar', basePrice: 1.085, tickSize: 0.00001, digits: 5, multiplier: 1, vol: 0.0004 },
    { symbol: 'GBP-USD', assetClass: 'forex', label: 'British Pound / US Dollar', basePrice: 1.27, tickSize: 0.00001, digits: 5, multiplier: 1, vol: 0.00045 },
    { symbol: 'ES', assetClass: 'futures', label: 'E-mini S&P 500', basePrice: 6000, tickSize: 0.25, digits: 2, multiplier: 50, vol: 0.0007 },
    { symbol: 'NQ', assetClass: 'futures', label: 'E-mini Nasdaq-100', basePrice: 21500, tickSize: 0.25, digits: 2, multiplier: 20, vol: 0.0009 }
  ].map(Object.freeze));

  const SIMULATED_BADGE_SUFFIX = Object.freeze({
    crypto: 'connect Coinbase for live exchange feed',
    stocks: 'connect Alpaca/Finnhub for live exchange feed',
    forex: 'connect OANDA/Twelve Data for live exchange feed',
    futures: 'connect Tradovate/Databento/IBKR for live exchange feed'
  });

  const iso = ms => new Date(ms).toISOString().replace('.000Z', 'Z');
  const finite = n => typeof n === 'number' && Number.isFinite(n);
  const positive = n => finite(n) && n > 0;

  function getSymbol(symbol) {
    const s = SYMBOLS.find(x => x.symbol === String(symbol || '').toUpperCase());
    if (!s) throw Error('Unknown symbol: ' + symbol);
    return s;
  }
  function symbolsFor(assetClass) { return SYMBOLS.filter(s => s.assetClass === assetClass); }
  function getTimeframe(tf) {
    const t = TIMEFRAMES[tf];
    if (!t) throw Error('Unsupported timeframe: ' + tf + ' (use 1m, 5m, 15m, 1h)');
    return t;
  }

  /**
   * Compute delayed-cutoff policy:
   * - Target 20s behind exchange time where permitted (targetDelayMs).
   * - Honor longer provider native delays without adding a second delay:
   *   effectiveDelayMs = max(targetDelayMs, providerNativeDelayMs)
   *   additionalDelayMs = max(0, targetDelayMs - providerNativeDelayMs)
   */
  function computeDelayPolicy({ targetDelayMs = TARGET_DELAY_MS, providerNativeDelayMs = 0 } = {}) {
    if (!finite(targetDelayMs) || targetDelayMs < 0) throw Error('targetDelayMs must be a finite number >= 0.');
    if (!finite(providerNativeDelayMs) || providerNativeDelayMs < 0) throw Error('providerNativeDelayMs must be a finite number >= 0.');
    const effectiveDelayMs = Math.max(targetDelayMs, providerNativeDelayMs);
    const additionalDelayMs = Math.max(0, targetDelayMs - providerNativeDelayMs);
    return Object.freeze({
      targetDelayMs,
      providerNativeDelayMs,
      effectiveDelayMs,
      additionalDelayMs,
      honorsLongerProviderDelay: providerNativeDelayMs > targetDelayMs
    });
  }

  function getProviderMetadata(providerId, adapter = null) {
    const base = PROVIDER_METADATA[providerId] || {
      id: providerId || 'none',
      label: (adapter && adapter.label) || providerId || 'No provider connected',
      assetClass: (adapter && adapter.assetClass) || null,
      nativeDelayMs: 0,
      requiresApiKey: Boolean(adapter),
      paid: false,
      externalUseApproved: false,
      rightsNote: 'Confirm provider market data Terms of Service and redistribution rights before enabling external use.'
    };
    const nativeDelayMs = adapter && finite(adapter.nativeDelayMs) && adapter.nativeDelayMs >= 0
      ? adapter.nativeDelayMs
      : base.nativeDelayMs;
    return Object.freeze({
      ...base,
      label: (adapter && adapter.label) || base.label,
      nativeDelayMs,
      rightsNote: (adapter && typeof adapter.rightsNote === 'string' && adapter.rightsNote) || base.rightsNote
    });
  }

  function makeBar(openMs, open, high, low, close, volume) {
    const t = iso(openMs);
    return { interfaceVersion: INTERFACE_VERSION, timestampUtc: t, timestamp: t, open, high, low, close, volume };
  }

  function validOhlc(o, h, l, c) {
    return [o, h, l, c].every(positive) && l <= Math.min(o, c) && h >= Math.max(o, c);
  }

  function dedupeSort(bars) {
    const map = new Map();
    for (const b of bars) map.set(b.timestampUtc, b);
    return [...map.values()].sort((a, b) => Date.parse(a.timestampUtc) - Date.parse(b.timestampUtc));
  }

  /**
   * Strictly gate historical bars to a delayed cutoff timestamp (zero lookahead).
   * A REST candle covering [openMs, openMs + intervalMs) is admitted ONLY if its
   * close boundary (openMs + intervalMs) <= cutoffMs. Forming/straddling candles
   * whose REST snapshot already includes trades after cutoffMs are dropped.
   */
  function filterBarsByCutoff(bars, cutoffMs, intervalMs) {
    if (!finite(cutoffMs) || !positive(intervalMs)) throw Error('cutoffMs and positive intervalMs are required.');
    const sorted = dedupeSort(Array.isArray(bars) ? bars : []);
    const admitted = [];
    let droppedCount = 0;
    for (const b of sorted) {
      const openMs = Date.parse(b.timestampUtc || b.timestamp);
      if (!finite(openMs) || openMs + intervalMs > cutoffMs) {
        droppedCount++;
        continue;
      }
      admitted.push({ ...b });
    }
    return { admitted, droppedCount };
  }

  /** Coinbase candle row: [timeSec, low, high, open, close, volume]. Newest-last output; malformed rows dropped. */
  function normalizeCoinbaseCandles(rows) {
    if (!Array.isArray(rows)) return [];
    const out = [];
    for (const r of rows) {
      if (!Array.isArray(r) || r.length < 5) continue;
      const [t, low, high, open, close, vol] = r.map(Number);
      if (!finite(t) || t <= 0 || !validOhlc(open, high, low, close)) continue;
      out.push(makeBar(t * 1000, open, high, low, close, finite(vol) && vol >= 0 ? vol : 0));
    }
    return dedupeSort(out);
  }

  /** Binance kline row: [openTimeMs, open, high, low, close, volume, ...]. */
  function normalizeBinanceKlines(rows) {
    if (!Array.isArray(rows)) return [];
    const out = [];
    for (const r of rows) {
      if (!Array.isArray(r) || r.length < 6) continue;
      const t = Number(r[0]), open = Number(r[1]), high = Number(r[2]), low = Number(r[3]), close = Number(r[4]), vol = Number(r[5]);
      if (!finite(t) || t <= 0 || !validOhlc(open, high, low, close)) continue;
      out.push(makeBar(t, open, high, low, close, finite(vol) && vol >= 0 ? vol : 0));
    }
    return dedupeSort(out);
  }

  function coinbaseCandlesUrl(symbol, timeframe) {
    const s = getSymbol(symbol), t = getTimeframe(timeframe);
    if (s.assetClass !== 'crypto') throw Error('Coinbase public candles only cover crypto symbols.');
    return 'https://api.exchange.coinbase.com/products/' + encodeURIComponent(s.symbol) + '/candles?granularity=' + t.coinbase;
  }
  function binanceKlinesUrl(symbol, timeframe, limit = 300) {
    const s = getSymbol(symbol), t = getTimeframe(timeframe);
    if (!s.binance) throw Error('Binance fallback only covers crypto symbols.');
    return 'https://data-api.binance.vision/api/v3/klines?symbol=' + s.binance + '&interval=' + t.binance + '&limit=' + limit;
  }

  /** Parse a Coinbase WS message into { symbol, price, size, timeMs } or null. Never throws. */
  function parseCoinbaseMessage(msg) {
    let m = msg;
    if (typeof m === 'string') { try { m = JSON.parse(m); } catch (_) { return null; } }
    if (!m || typeof m !== 'object') return null;
    if (!['ticker', 'match', 'last_match'].includes(m.type)) return null;
    const price = Number(m.price);
    const size = m.last_size !== undefined ? Number(m.last_size) : m.size !== undefined ? Number(m.size) : 0;
    const timeMs = typeof m.time === 'string' ? Date.parse(m.time) : NaN;
    if (!positive(price) || !finite(timeMs)) return null;
    if (typeof m.product_id !== 'string' || !m.product_id) return null;
    return { symbol: m.product_id, price, size: finite(size) && size >= 0 ? size : 0, timeMs };
  }

  function normalizeTick(tick) {
    if (!tick || typeof tick !== 'object') return null;
    const price = Number(tick.price);
    let timeMs = tick.timeMs;
    if (timeMs === undefined && typeof tick.time === 'string') timeMs = Date.parse(tick.time);
    if (timeMs === undefined && typeof tick.timestampUtc === 'string') timeMs = Date.parse(tick.timestampUtc);
    timeMs = Number(timeMs);
    const size = tick.size === undefined ? 0 : Number(tick.size);
    if (!positive(price) || !finite(timeMs) || timeMs <= 0) return null;
    return { price, size: finite(size) && size >= 0 ? size : 0, timeMs };
  }

  const bucketStart = (timeMs, intervalMs) => Math.floor(timeMs / intervalMs) * intervalMs;

  /**
   * Seed state from ascending normalized bars.
   * When allCompleted is false (default), the last seeded bar is the active (forming) candle.
   * When allCompleted is true (used by delayed-cutoff Market (Paper) seeds), all admitted bars
   * are strictly completed <= cutoffMs and active starts as null until delayed ticks arrive.
   */
  function createCandleState({ bars = [], timeframe = '1m', maxBars = 600, allCompleted = false } = {}) {
    const tf = getTimeframe(timeframe);
    const sorted = dedupeSort(bars.map(b => ({ ...b })));
    const completed = allCompleted ? sorted.slice(-maxBars) : sorted.slice(0, -1).slice(-maxBars);
    const active = allCompleted ? null : (sorted.length ? sorted[sorted.length - 1] : null);
    return {
      intervalMs: tf.ms, timeframe: tf.id,
      completed, active,
      maxBars, ignoredTicks: 0, lateTicks: 0, rollovers: 0
    };
  }

  function trim(state) {
    if (state.completed.length > state.maxBars) state.completed = state.completed.slice(-state.maxBars);
  }

  /**
   * Apply one trade tick (pure: returns a NEW state).
   * - same bucket as active: update high/low/close, add volume
   * - later bucket: rollover — active completes, new candle opens at the tick price
   * - earlier bucket (or <= last completed bucket): late tick ignored (lateTicks++)
   * - malformed: ignored (ignoredTicks++)
   */
  function applyTick(state, rawTick) {
    const next = { ...state, completed: state.completed.slice(), active: state.active ? { ...state.active } : null };
    const tick = normalizeTick(rawTick);
    if (!tick) { next.ignoredTicks++; return next; }
    const start = bucketStart(tick.timeMs, state.intervalMs);
    if (!next.active) {
      if (next.completed.length) {
        const lastCompletedStart = Date.parse(next.completed[next.completed.length - 1].timestampUtc);
        if (start <= lastCompletedStart) { next.lateTicks++; return next; }
      }
      next.active = makeBar(start, tick.price, tick.price, tick.price, tick.price, tick.size);
      return next;
    }
    const activeStart = Date.parse(next.active.timestampUtc);
    if (start === activeStart) {
      next.active.high = Math.max(next.active.high, tick.price);
      next.active.low = Math.min(next.active.low, tick.price);
      next.active.close = tick.price;
      next.active.volume = Number((next.active.volume + tick.size).toFixed(8));
    } else if (start > activeStart) {
      next.completed.push(next.active);
      next.active = makeBar(start, tick.price, tick.price, tick.price, tick.price, tick.size);
      next.rollovers++;
      trim(next);
    } else {
      next.lateTicks++;
    }
    return next;
  }

  /** Roll the active candle forward when cutoff clock crosses the interval with no ticks. Pure. */
  function rollByClock(state, nowMs, fillGaps = false) {
    const next = { ...state, completed: state.completed.slice(), active: state.active ? { ...state.active } : null };
    if (!next.active || !finite(nowMs)) return next;
    const activeStart = Date.parse(next.active.timestampUtc);
    const nowBucket = bucketStart(nowMs, state.intervalMs);
    if (nowBucket <= activeStart) return next;
    next.completed.push(next.active);
    next.rollovers++;
    const c = next.active.close;
    if (fillGaps) {
      for (let s = activeStart + state.intervalMs; s < nowBucket; s += state.intervalMs) next.completed.push(makeBar(s, c, c, c, c, 0));
    }
    next.active = makeBar(nowBucket, c, c, c, c, 0);
    trim(next);
    return next;
  }

  function allBars(state) { return state.active ? [...state.completed, state.active] : state.completed.slice(); }
  function completedBars(state) { return state.completed.slice(); }

  // ---------- deterministic synthetic generator (isolated to Offline Replay / explicit synthetic opt-in) ----------
  function hashSeed(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }
  function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function gauss(rnd) {
    const u = Math.max(rnd(), 1e-12), v = rnd();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(Math.PI * 2 * v);
  }

  /** Deterministic synthetic history ending at the bucket containing endMs. */
  function generateSimulatedBars({ symbol, timeframe = '1m', count = 200, endMs = Date.now(), seed = 1, startPrice } = {}) {
    const s = getSymbol(symbol), tf = getTimeframe(timeframe);
    const rnd = mulberry32(hashSeed(s.symbol + '|' + tf.id + '|' + seed));
    const lastStart = bucketStart(endMs, tf.ms);
    const roundTick = p => Number((Math.round(p / s.tickSize) * s.tickSize).toFixed(s.digits));
    let price = positive(startPrice) ? startPrice : s.basePrice;
    const scale = Math.sqrt(tf.ms / 60000);
    const bars = [];
    let drift = 0;
    for (let k = count - 1; k >= 0; k--) {
      const open = price;
      drift = drift * 0.96 + gauss(rnd) * 0.25;
      let hi = open, lo = open, c = open;
      for (let j = 0; j < 6; j++) {
        c = c * (1 + (gauss(rnd) + drift) * s.vol * scale / Math.sqrt(6));
        hi = Math.max(hi, c); lo = Math.min(lo, c);
      }
      const o = roundTick(open), cl = roundTick(c);
      const h = Math.max(roundTick(hi), o, cl), l = Math.min(roundTick(lo), o, cl);
      const vol = Number((50 + rnd() * 150 * (1 + Math.abs(cl - o) / (o * s.vol * scale + 1e-12))).toFixed(4));
      bars.push(makeBar(lastStart - k * tf.ms, o, h, l, cl, vol));
      price = c;
    }
    return bars;
  }

  function createSimulatedTicker({ symbol, startPrice, seed = 1, startMs = Date.now() } = {}) {
    const s = getSymbol(symbol);
    const rnd = mulberry32(hashSeed(s.symbol + '|tick|' + seed));
    let price = positive(startPrice) ? startPrice : s.basePrice;
    let t = startMs;
    return {
      next(stepMs = 1000) {
        t += stepMs;
        price = price * (1 + gauss(rnd) * s.vol / 4);
        const p = Number((Math.round(price / s.tickSize) * s.tickSize).toFixed(s.digits));
        price = p;
        return { symbol: s.symbol, price: p, size: Number((rnd() * 2).toFixed(4)), timeMs: t };
      }
    };
  }

  // ---------- pluggable adapter registry (no credentials stored here) ----------
  const adapters = new Map();
  /**
   * Register an external market-DATA adapter (stocks/forex/futures/crypto).
   * adapter: { id, assetClass, label, nativeDelayMs?, rightsNote?, isConfigured(): boolean,
   *            fetchCandles({symbol, timeframe, limit}): Promise<bars>,
   *            connect({symbol, onTick, onStatus}): { close() } }
   * Data only: order execution is never part of this interface.
   */
  function registerAdapter(adapter) {
    if (!adapter || typeof adapter.id !== 'string' || !ASSET_CLASSES[adapter.assetClass]) throw Error('Invalid adapter');
    adapters.set(adapter.id, adapter);
  }
  function unregisterAdapter(id) { adapters.delete(id); }
  function configuredAdapterFor(assetClass) {
    for (const a of adapters.values()) {
      if (a.assetClass !== assetClass) continue;
      try { if (typeof a.isConfigured === 'function' && a.isConfigured()) return a; } catch (_) { /* ignore */ }
    }
    return null;
  }

  /** Prominent label for the explicit, isolated Simulated Demo Stream mode (never a real Market (Paper) feed). */
  const SIMULATED_DEMO_BADGE = 'SIMULATED DEMO STREAM — connect Schwab Trader API or licensed feed for live data · $5,000 Paper Only';
  const SIMULATED_DEMO_ASSET_CLASSES = Object.freeze(['stocks', 'forex', 'futures']);

  /**
   * Choose the paper chart session for a symbol (pure; no network):
   *   - crypto (BTC-USD, ETH-USD, SOL-USD): always real 20s delayed-cutoff Market (Paper) via Coinbase
   *     (disconnects/stale feeds pause fills; zero silent synthetic fallback).
   *   - stocks/forex/futures WITH a configured live adapter (e.g. Schwab Trader API once confirmed):
   *     real delayed-cutoff Market (Paper) through that adapter.
   *   - stocks/forex/futures WITHOUT a configured live adapter: explicit Simulated Demo Stream
   *     (sessionMode 'simulated-demo', simulated: true, prominent badge), isolated from Market (Paper).
   */
  function resolvePaperSessionMode(symbol) {
    const s = getSymbol(symbol);
    if (s.assetClass === 'crypto') {
      return Object.freeze({ symbol: s.symbol, assetClass: s.assetClass, sessionMode: 'market', simulated: false, badge: null, reason: 'Crypto uses the real 20s delayed-cutoff Market (Paper) Coinbase feed.' });
    }
    const adapter = configuredAdapterFor(s.assetClass);
    if (adapter) {
      return Object.freeze({ symbol: s.symbol, assetClass: s.assetClass, sessionMode: 'market', simulated: false, badge: null, providerId: adapter.id, reason: 'Configured ' + ASSET_CLASSES[s.assetClass].label + ' adapter connected.' });
    }
    if (SIMULATED_DEMO_ASSET_CLASSES.includes(s.assetClass)) {
      return Object.freeze({ symbol: s.symbol, assetClass: s.assetClass, sessionMode: 'simulated-demo', simulated: true, badge: SIMULATED_DEMO_BADGE, reason: 'No live ' + ASSET_CLASSES[s.assetClass].label + ' provider connected; running the explicitly labeled Simulated Demo Stream.' });
    }
    return Object.freeze({ symbol: s.symbol, assetClass: s.assetClass, sessionMode: 'market', simulated: false, badge: null, reason: 'Default Market (Paper).' });
  }

  function simulatedBadge(assetClass) {
    return 'Synthetic Demo Stream (Simulated — ' + SIMULATED_BADGE_SUFFIX[assetClass] + ')';
  }

  function describeSource({ kind, assetClass, providerLabel }) {
    if (kind === 'live') return 'Market (Paper) • ' + providerLabel;
    if (kind === 'buffering') return 'Buffering Delay • ' + (providerLabel || 'Market (Paper)');
    if (kind === 'stale') return 'Stale Feed • ' + (providerLabel || 'Market (Paper)');
    if (kind === 'reconnecting') return 'Reconnecting…';
    if (kind === 'disconnected') {
      if (providerLabel) return 'Disconnected • ' + providerLabel;
      const cls = ASSET_CLASSES[assetClass] ? ASSET_CLASSES[assetClass].label : 'Market';
      return 'Disconnected • No ' + cls + ' provider';
    }
    if (kind === 'offline-replay') return 'Offline Replay (Synthetic)';
    if (kind === 'snapshot') return 'Snapshot • ' + providerLabel + ' (awaiting stream)';
    return simulatedBadge(assetClass);
  }

  /**
   * Seed recent candles; never throws.
   * By default allowSyntheticFallback is FALSE: Market (Paper) NEVER silently substitutes synthetic data.
   * Resolves { bars, sourceKind, provider, providerLabel, nativeDelayMs, rightsNote, simulated, unavailable, badge, reason? }.
   */
  async function seedCandles({ symbol, timeframe = '1m', limit = 300, allowSyntheticFallback = false } = {}, deps = {}) {
    const s = getSymbol(symbol);
    getTimeframe(timeframe);
    const fetchImpl = deps.fetchImpl || (typeof fetch === 'function' ? fetch : null);
    const now = deps.now || (() => Date.now());
    const timeoutMs = deps.timeoutMs ?? 8000;
    const unavailableResult = (reason) => {
      if (allowSyntheticFallback) {
        return {
          bars: generateSimulatedBars({ symbol: s.symbol, timeframe, count: Math.min(limit, 300), endMs: now() }),
          sourceKind: 'simulated', provider: 'simulated', providerLabel: 'Synthetic Generator',
          nativeDelayMs: 0, rightsNote: 'Local synthetic data only — isolated from Market (Paper).',
          simulated: true, unavailable: false, reason,
          badge: simulatedBadge(s.assetClass)
        };
      }
      return {
        bars: [],
        sourceKind: 'disconnected', provider: 'none', providerLabel: 'No ' + ASSET_CLASSES[s.assetClass].label + ' provider',
        nativeDelayMs: 0, rightsNote: 'No external provider connected. Switch to Offline Replay for synthetic practice data.',
        simulated: false, unavailable: true, reason,
        badge: describeSource({ kind: 'disconnected', assetClass: s.assetClass })
      };
    };
    const getJson = async (url) => {
      if (!fetchImpl) throw Error('fetch unavailable');
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
      try {
        const res = await fetchImpl(url, ctrl ? { signal: ctrl.signal } : undefined);
        if (!res || !res.ok) throw Error('HTTP ' + (res && res.status));
        return await res.json();
      } finally { if (timer) clearTimeout(timer); }
    };
    if (s.assetClass === 'crypto') {
      try {
        const bars = normalizeCoinbaseCandles(await getJson(coinbaseCandlesUrl(s.symbol, timeframe)));
        if (bars.length >= 2) {
          const meta = getProviderMetadata('coinbase');
          return {
            bars, sourceKind: 'snapshot', provider: 'coinbase', providerLabel: 'Coinbase REST',
            nativeDelayMs: meta.nativeDelayMs, rightsNote: meta.rightsNote,
            simulated: false, unavailable: false,
            badge: describeSource({ kind: 'snapshot', assetClass: 'crypto', providerLabel: 'Coinbase REST' })
          };
        }
      } catch (_) { /* try fallback */ }
      try {
        const bars = normalizeBinanceKlines(await getJson(binanceKlinesUrl(s.symbol, timeframe, limit)));
        if (bars.length >= 2) {
          const meta = getProviderMetadata('binance');
          return {
            bars, sourceKind: 'snapshot', provider: 'binance', providerLabel: 'Binance REST',
            nativeDelayMs: meta.nativeDelayMs, rightsNote: meta.rightsNote,
            simulated: false, unavailable: false,
            badge: describeSource({ kind: 'snapshot', assetClass: 'crypto', providerLabel: 'Binance REST' })
          };
        }
      } catch (_) { /* fall through */ }
      return unavailableResult('Public crypto REST unavailable (offline or blocked). Synthetic fallback disabled in Market (Paper).');
    }
    const adapter = configuredAdapterFor(s.assetClass);
    if (adapter && typeof adapter.fetchCandles === 'function') {
      try {
        const bars = dedupeSort((await adapter.fetchCandles({ symbol: s.symbol, timeframe, limit })) || []);
        if (bars.length >= 2) {
          const meta = getProviderMetadata(adapter.id, adapter);
          return {
            bars, sourceKind: 'snapshot', provider: adapter.id, providerLabel: meta.label,
            nativeDelayMs: meta.nativeDelayMs, rightsNote: meta.rightsNote,
            simulated: false, unavailable: false,
            badge: describeSource({ kind: 'snapshot', assetClass: s.assetClass, providerLabel: meta.label })
          };
        }
      } catch (_) { /* fall through */ }
    }
    return unavailableResult('No configured ' + ASSET_CLASSES[s.assetClass].label + ' data adapter (' + ASSET_CLASSES[s.assetClass].adapters.join(' / ') + '). Switch to Offline Replay for synthetic data.');
  }

  /**
   * Open a live tick stream. Returns { close(), kind }.
   * By default allowSyntheticFallback is FALSE: Market (Paper) NEVER silently substitutes synthetic ticks.
   * Crypto: Coinbase public WebSocket ticker, auto-reconnect with backoff; stays disconnected/reconnecting on failure.
   * Others: configured adapter if present, else emits disconnected status with no synthetic substitution.
   */
  function openStream({ symbol, seedPrice, seed = 1, simulatedIntervalMs = 1000, allowSyntheticFallback = false } = {}, handlers = {}, deps = {}) {
    const s = getSymbol(symbol);
    const onTick = handlers.onTick || (() => {});
    const onStatus = handlers.onStatus || (() => {});
    const WS = deps.WebSocketImpl !== undefined ? deps.WebSocketImpl : (typeof WebSocket === 'function' ? WebSocket : null);
    let closed = false, ws = null, timer = null, simTimer = null, attempts = 0, adapterConn = null, sim = null;

    const startSimulated = (detail) => {
      if (closed || simTimer) return;
      sim = createSimulatedTicker({ symbol: s.symbol, startPrice: seedPrice, seed, startMs: (deps.now || Date.now)() });
      onStatus({ kind: 'simulated', provider: 'simulated', providerLabel: 'Synthetic Generator', nativeDelayMs: 0, badge: simulatedBadge(s.assetClass), detail: detail || 'Simulated ticks.' });
      simTimer = setInterval(() => { if (!closed) onTick({ ...sim.next(simulatedIntervalMs), simulated: true }); }, simulatedIntervalMs);
    };
    const emitDisconnected = (detail, providerLabel) => {
      if (closed) return;
      onStatus({
        kind: 'disconnected',
        provider: 'none',
        providerLabel: providerLabel || ('No ' + ASSET_CLASSES[s.assetClass].label + ' provider'),
        nativeDelayMs: 0,
        badge: describeSource({ kind: 'disconnected', assetClass: s.assetClass, providerLabel }),
        detail
      });
    };
    const stop = () => { closed = true; if (timer) clearTimeout(timer); if (simTimer) clearInterval(simTimer); };

    if (s.assetClass !== 'crypto') {
      const adapter = configuredAdapterFor(s.assetClass);
      if (adapter && typeof adapter.connect === 'function') {
        try {
          const meta = getProviderMetadata(adapter.id, adapter);
          adapterConn = adapter.connect({
            symbol: s.symbol,
            onTick: t => {
              const n = normalizeTick(t);
              if (n && !closed) onTick({ ...n, symbol: s.symbol, simulated: false, provider: adapter.id, nativeDelayMs: meta.nativeDelayMs });
            },
            onStatus: st => { if (!closed) onStatus({ nativeDelayMs: meta.nativeDelayMs, provider: adapter.id, providerLabel: meta.label, ...st }); }
          });
          onStatus({
            kind: 'live', provider: adapter.id, providerLabel: meta.label,
            nativeDelayMs: meta.nativeDelayMs, rightsNote: meta.rightsNote,
            badge: describeSource({ kind: 'live', providerLabel: meta.label }), detail: 'Adapter stream.'
          });
          return { kind: 'adapter', close() { stop(); try { adapterConn && adapterConn.close && adapterConn.close(); } catch (_) {} } };
        } catch (_) { /* fall through */ }
      }
      if (allowSyntheticFallback) {
        startSimulated('No configured adapter (explicit synthetic fallback).');
        return { kind: 'simulated', close: stop };
      }
      emitDisconnected('No configured ' + ASSET_CLASSES[s.assetClass].label + ' adapter. Synthetic data is isolated to Offline Replay.');
      return { kind: 'disconnected', close: stop };
    }

    if (!WS) {
      if (allowSyntheticFallback) {
        startSimulated('WebSocket unavailable (explicit synthetic fallback).');
        return { kind: 'simulated', close: stop };
      }
      emitDisconnected('WebSocket unavailable in this environment. Synthetic fallback disabled in Market (Paper).', 'Coinbase WS');
      return { kind: 'disconnected', close: stop };
    }

    const cbMeta = getProviderMetadata('coinbase');
    const connect = () => {
      if (closed) return;
      try { ws = new WS('wss://ws-feed.exchange.coinbase.com'); } catch (_) { return retry('WebSocket construction failed.'); }
      ws.onopen = () => {
        attempts = 0;
        try { ws.send(JSON.stringify({ type: 'subscribe', product_ids: [s.symbol], channels: ['ticker'] })); } catch (_) {}
      };
      ws.onmessage = (ev) => {
        if (closed) return;
        const data = typeof ev.data === 'string' ? ev.data : null;
        const tick = parseCoinbaseMessage(data);
        if (!tick) {
          let m = null; try { m = JSON.parse(data); } catch (_) {}
          if (m && m.type === 'subscriptions') {
            onStatus({
              kind: 'live', provider: 'coinbase', providerLabel: 'Coinbase WS',
              nativeDelayMs: cbMeta.nativeDelayMs, rightsNote: cbMeta.rightsNote,
              badge: describeSource({ kind: 'live', providerLabel: 'Coinbase WS' }), detail: 'Subscribed.'
            });
          }
          return;
        }
        if (tick.symbol !== s.symbol) return;
        if (simTimer) { clearInterval(simTimer); simTimer = null; }
        onStatus({
          kind: 'live', provider: 'coinbase', providerLabel: 'Coinbase WS',
          nativeDelayMs: cbMeta.nativeDelayMs, rightsNote: cbMeta.rightsNote,
          badge: describeSource({ kind: 'live', providerLabel: 'Coinbase WS' }), detail: 'Streaming.'
        });
        onTick({ ...tick, simulated: false, provider: 'coinbase', nativeDelayMs: cbMeta.nativeDelayMs });
      };
      ws.onerror = () => {};
      ws.onclose = () => { if (!closed) retry('Coinbase WebSocket closed.'); };
    };
    const retry = (detail) => {
      if (closed) return;
      attempts++;
      onStatus({
        kind: 'reconnecting', provider: 'coinbase', providerLabel: 'Coinbase WS',
        nativeDelayMs: cbMeta.nativeDelayMs,
        badge: describeSource({ kind: 'reconnecting' }), detail
      });
      if (attempts >= 3 && allowSyntheticFallback) {
        startSimulated('Coinbase WebSocket unreachable (explicit synthetic fallback).');
      }
      timer = setTimeout(connect, Math.min(30000, 1000 * Math.pow(2, Math.min(attempts, 5))));
    };
    connect();
    return { kind: 'coinbase-ws', close() { stop(); try { ws && ws.close(); } catch (_) {} } };
  }

  // ---------- TradingView free widget mapping (pure; no scripts loaded here) ----------
  const TRADINGVIEW_SYMBOLS = Object.freeze({
    'BTC-USD': 'COINBASE:BTCUSD', 'ETH-USD': 'COINBASE:ETHUSD', 'SOL-USD': 'COINBASE:SOLUSD',
    'SPY': 'AMEX:SPY', 'AAPL': 'NASDAQ:AAPL', 'NVDA': 'NASDAQ:NVDA',
    'EUR-USD': 'FX:EURUSD', 'GBP-USD': 'FX:GBPUSD',
    // CME blocks CME_MINI:ES1!/NQ1! inside the free embed widget, so use the OANDA index CFDs that track the same markets.
    'ES': 'OANDA:SPX500USD', 'NQ': 'OANDA:NAS100USD'
  });
  const TRADINGVIEW_INTERVALS = Object.freeze({ '1m': '1', '5m': '5', '15m': '15', '1h': '60' });
  const TRADINGVIEW_SCRIPT = 'https://s3.tradingview.com/external-embedding/embed-widget-advanced-chart.js';

  function tradingViewSymbol(symbol) {
    const s = getSymbol(symbol).symbol;
    return TRADINGVIEW_SYMBOLS[s];
  }
  function tradingViewInterval(timeframe) {
    getTimeframe(timeframe);
    return TRADINGVIEW_INTERVALS[timeframe];
  }
  /** Config object for the official TradingView Advanced Real-Time Chart embed widget. */
  function tradingViewWidgetConfig(symbol, timeframe) {
    const tv = tradingViewSymbol(symbol);
    return {
      autosize: true,
      symbol: tv,
      interval: tradingViewInterval(timeframe),
      timezone: 'Etc/UTC',
      theme: 'dark',
      style: '1',
      locale: 'en',
      backgroundColor: 'rgba(16, 16, 23, 1)',
      gridColor: 'rgba(44, 42, 53, 0.6)',
      hide_side_toolbar: false,
      hide_top_toolbar: false,
      withdateranges: true,
      allow_symbol_change: false,
      save_image: false,
      calendar: false,
      support_host: 'https://www.tradingview.com'
    };
  }
  function tradingViewAttributionUrl(symbol) {
    return 'https://www.tradingview.com/symbols/' + tradingViewSymbol(symbol).replace(':', '-') + '/';
  }


  /**
   * "While you were away" crypto history: REAL Coinbase public candles covering [startMs, endMs].
   * Picks the finest granularity (1m → 5m → 15m → 1h) that keeps the request count small, pages
   * Coinbase (max 300 candles per request), falls back to Binance public klines, and NEVER
   * substitutes synthetic data. Resolves { bars, timeframe, intervalMs, provider, unavailable, reason? }.
   */
  async function fetchCryptoHistoryRange({ symbol, startMs, endMs, maxBars = 1500 } = {}, deps = {}) {
    const s = getSymbol(symbol);
    if (s.assetClass !== 'crypto') throw Error('Crypto history range only covers crypto symbols.');
    const fetchImpl = deps.fetchImpl || (typeof fetch === 'function' ? fetch : null);
    const timeoutMs = deps.timeoutMs ?? 8000;
    const span = Math.max(0, endMs - startMs);
    const order = ['1m', '5m', '15m', '1h'];
    let tf = TIMEFRAMES['1h'];
    for (const id of order) {
      if (span / TIMEFRAMES[id].ms <= maxBars || id === '1h') { tf = TIMEFRAMES[id]; break; }
    }
    const getJson = async (url) => {
      if (!fetchImpl) throw Error('fetch unavailable');
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
      try {
        const res = await fetchImpl(url, ctrl ? { signal: ctrl.signal } : undefined);
        if (!res || !res.ok) throw Error('HTTP ' + (res && res.status));
        return await res.json();
      } finally { if (timer) clearTimeout(timer); }
    };
    const from = Math.max(0, startMs - tf.ms);
    const pageMs = 300 * tf.ms;
    const maxPages = Math.ceil(maxBars / 300) + 2;
    try {
      let all = [];
      let cursor = from;
      let pages = 0;
      while (cursor < endMs + tf.ms && pages < maxPages) {
        const pageEnd = Math.min(endMs + tf.ms, cursor + pageMs);
        const url = coinbaseCandlesUrl(s.symbol, tf.id) +
          '&start=' + encodeURIComponent(new Date(cursor).toISOString()) +
          '&end=' + encodeURIComponent(new Date(pageEnd).toISOString());
        all = all.concat(normalizeCoinbaseCandles(await getJson(url)));
        cursor = pageEnd;
        pages++;
      }
      all = dedupeSort(all);
      if (all.length) return { bars: all, timeframe: tf.id, intervalMs: tf.ms, provider: 'coinbase', unavailable: false };
      throw Error('empty');
    } catch (_) { /* try Binance */ }
    try {
      let all = [];
      let cursor = from;
      let pages = 0;
      while (cursor < endMs + tf.ms && pages < maxPages) {
        const url = 'https://data-api.binance.vision/api/v3/klines?symbol=' + s.binance + '&interval=' + tf.binance +
          '&startTime=' + Math.floor(cursor) + '&endTime=' + Math.floor(endMs + tf.ms) + '&limit=1000';
        const rows = normalizeBinanceKlines(await getJson(url));
        if (!rows.length) break;
        all = all.concat(rows);
        const lastOpen = Date.parse(rows[rows.length - 1].timestampUtc);
        if (lastOpen + tf.ms <= cursor) break;
        cursor = lastOpen + tf.ms;
        pages++;
      }
      all = dedupeSort(all);
      if (all.length) return { bars: all, timeframe: tf.id, intervalMs: tf.ms, provider: 'binance', unavailable: false };
    } catch (_) { /* unavailable */ }
    return { bars: [], timeframe: tf.id, intervalMs: tf.ms, provider: 'none', unavailable: true, reason: 'Public crypto history unavailable for away catch-up.' };
  }

  /**
   * Deterministic Simulated Demo Stream bars for the elapsed "away" window [fromMs, toMs].
   * 1m steps; for long absences the step widens (still aligned to 1m) so at most maxBars bars are
   * produced and catch-up stays instant. Each bar is derived from (symbol, seed, bar index), so the
   * same saved state always replays the same path. Every bar is tagged simulated: true.
   */
  function generateElapsedSimulatedBars({ symbol, fromMs, toMs, startPrice, seed = 7, maxBars = 500 } = {}) {
    const s = getSymbol(symbol);
    const out = { bars: [], intervalMs: 60000 };
    if (!finite(fromMs) || !finite(toMs) || !positive(startPrice) || toMs <= fromMs) return out;
    const base = 60000;
    const span = toMs - fromMs;
    const stepMult = Math.max(1, Math.ceil(span / (base * maxBars)));
    const stepMs = base * stepMult;
    out.intervalMs = stepMs;
    const roundTick = p => Number((Math.round(p / s.tickSize) * s.tickSize).toFixed(s.digits));
    const scale = Math.sqrt(stepMs / 60000);
    let price = startPrice;
    let drift = 0;
    let t = fromMs;
    let k = 0;
    while (t < toMs && k < maxBars + 1) {
      const idx = Math.floor(t / stepMs);
      const rnd = mulberry32(hashSeed(s.symbol + '|away|' + seed + '|' + stepMs + '|' + idx));
      const open = price;
      drift = drift * 0.96 + gauss(rnd) * 0.25;
      let hi = open, lo = open, c = open;
      for (let j = 0; j < 6; j++) {
        c = c * (1 + (gauss(rnd) + drift) * s.vol * scale / Math.sqrt(6));
        hi = Math.max(hi, c); lo = Math.min(lo, c);
      }
      const o = roundTick(open), cl = roundTick(c);
      const h = Math.max(roundTick(hi), o, cl), l = Math.min(roundTick(lo), o, cl);
      out.bars.push({ ...makeBar(t, o, h, l, cl, Number((50 + rnd() * 150).toFixed(4))), simulated: true });
      price = cl;
      t += stepMs;
      k++;
    }
    out.endPrice = price;
    return out;
  }

  return {
    INTERFACE_VERSION, TARGET_DELAY_MS, DEFAULT_STALE_THRESHOLD_MS,
    TIMEFRAMES, ASSET_CLASSES, PROVIDER_METADATA, SYMBOLS,
    getSymbol, symbolsFor, getTimeframe, computeDelayPolicy, getProviderMetadata, filterBarsByCutoff,
    normalizeCoinbaseCandles, normalizeBinanceKlines, coinbaseCandlesUrl, binanceKlinesUrl,
    parseCoinbaseMessage, normalizeTick, createCandleState, applyTick, rollByClock, allBars, completedBars,
    generateSimulatedBars, createSimulatedTicker, generateElapsedSimulatedBars, fetchCryptoHistoryRange,
    registerAdapter, unregisterAdapter, configuredAdapterFor, simulatedBadge, describeSource,
    SIMULATED_DEMO_BADGE, SIMULATED_DEMO_ASSET_CLASSES, resolvePaperSessionMode,
    seedCandles, openStream,
    TRADINGVIEW_SYMBOLS, TRADINGVIEW_INTERVALS, TRADINGVIEW_SCRIPT,
    tradingViewSymbol, tradingViewInterval, tradingViewWidgetConfig, tradingViewAttributionUrl
  };
})();
if (typeof module !== 'undefined') module.exports = Tr001LiveFeed;
if (typeof globalThis !== 'undefined') globalThis.Tr001LiveFeed = Tr001LiveFeed;
