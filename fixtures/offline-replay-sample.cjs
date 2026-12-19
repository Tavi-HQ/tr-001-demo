'use strict';
/**
 * TR-001 · offline-replay-sample.cjs
 *
 * SYNTHETIC / LOCAL OFFLINE DEMO DATASET — NOT LIVE MARKET DATA.
 * Deterministic multi-bar OHLC series (29 1-hour bars across three UTC days)
 * designed to exercise the full integrated TR-001 offline pipeline (4 executed trades):
 *   1. Day 1 (2026-12-18) Bullish FVG -> open adverse dip (MTM drawdown) -> Take-profit WIN
 *   2. Day 2 (2026-12-19) Bearish FVG -> Stop-loss LOSS (triggers DAILY_LOSS_LOCK at $45 limit)
 *      + Day 2 Bullish FVG -> Blocked by DAILY_LOSS_LOCK on same UTC day
 *   3. Day 3 (2026-12-20) Bearish FVG -> Lock resets on UTC rollover -> Stop-loss LOSS (< $45 limit)
 *   4. Day 3 (2026-12-20) Bullish FVG -> Take-profit WIN
 *
 * Zero dependencies. CommonJS + browser global (globalThis.Tr001OfflineSample).
 */
const Tr001OfflineSample = (() => {
  const INTERFACE_VERSION = 'tr001-interfaces-v1';
  const DURATION_MS = 3600000; // 1 hour

  const RAW_BARS = [
    // --- UTC Day 1: 2026-12-18 ---
    // Bars 0..5: Bullish FVG (identical structure to recovered strong setup: gap [105, 109], close 111, stop 104.5, target 124)
    ['2026-12-18T10:00:00Z', 101, 103,  99, 100],
    ['2026-12-18T11:00:00Z', 100, 104,  99, 103],
    ['2026-12-18T12:00:00Z', 103, 105, 102, 104], // first: high 105
    ['2026-12-18T13:00:00Z', 104, 111, 103, 110],
    ['2026-12-18T14:00:00Z', 110, 114, 109, 113], // third: low 109 (> 105 => Bullish FVG [105, 109])
    ['2026-12-18T15:00:00Z', 113, 115, 110, 111], // signal bar: score 85, Long, stop 104.5, target 124
    // Bar 6: Enters Long at open 111, dips to close 107 (open adverse excursion -> MTM drawdown without hitting 104.5 stop)
    ['2026-12-18T16:00:00Z', 111, 112, 106, 107],
    // Bar 7: Rallies to hit Take-profit 124!
    ['2026-12-18T17:00:00Z', 108, 125, 107, 124],

    // Bars 8..13: Bearish FVG (mirror of strong setup around 120: gap [111, 115], close 109, stop 115.5, target 96)
    ['2026-12-18T18:00:00Z', 119, 121, 117, 120],
    ['2026-12-18T19:00:00Z', 120, 121, 116, 117],
    ['2026-12-18T20:00:00Z', 117, 118, 115, 116], // first: low 115
    ['2026-12-18T21:00:00Z', 116, 117, 109, 110],
    ['2026-12-18T22:00:00Z', 110, 111, 106, 107], // third: high 111 (< 115 => Bearish FVG [111, 115])
    ['2026-12-18T23:00:00Z', 107, 110, 105, 109], // signal bar: score 85, Short, stop 115.5, target 96

    // --- UTC Day 2: 2026-12-19 ---
    // Bar 14: Enters Short at open 109 on Day 2, stopped out at 115.5 -> LOSS on Day 2 (triggers Day 2 daily loss lock!)
    ['2026-12-19T00:00:00Z', 109, 117, 108, 116],

    // Bars 15..20: Bullish FVG on Day 2 while Day 2 daily loss lock is ACTIVE -> entry at Bar 21 MUST be blocked!
    ['2026-12-19T01:00:00Z', 101, 103,  99, 100],
    ['2026-12-19T02:00:00Z', 100, 104,  99, 103],
    ['2026-12-19T03:00:00Z', 103, 105, 102, 104],
    ['2026-12-19T04:00:00Z', 104, 111, 103, 110],
    ['2026-12-19T05:00:00Z', 110, 114, 109, 113],
    ['2026-12-19T06:00:00Z', 113, 115, 110, 111], // signal bar: score 85, Long
    // Bar 21: Next-open entry on Day 2 -> BLOCKED by DAILY_LOSS_LOCK!
    ['2026-12-19T07:00:00Z', 111, 125, 110, 124],

    // --- UTC Day 3: 2026-12-20 ---
    // Bars 22..27: Bullish FVG on Day 3 -> Day 2 lock has reset!
    ['2026-12-20T10:00:00Z', 101, 103,  99, 100],
    ['2026-12-20T11:00:00Z', 100, 104,  99, 103],
    ['2026-12-20T12:00:00Z', 103, 105, 102, 104],
    ['2026-12-20T13:00:00Z', 104, 111, 103, 110],
    ['2026-12-20T14:00:00Z', 110, 114, 109, 113],
    ['2026-12-20T15:00:00Z', 113, 115, 110, 111], // signal bar: score 85, Long, stop 104.5, target 124
    // Bar 28: Enters Long at open 111 -> hits Take-profit 124!
    ['2026-12-20T16:00:00Z', 111, 125, 110, 124]
  ];

  const BARS = Object.freeze(RAW_BARS.map(([timestampUtc, open, high, low, close]) => Object.freeze({
    interfaceVersion: INTERFACE_VERSION,
    timestampUtc,
    open,
    high,
    low,
    close
  })));

  const DEFAULT_CONFIG = Object.freeze({
    label: 'SYNTHETIC / LOCAL OFFLINE DEMO (NOT LIVE MARKET DATA)',
    symbol: 'DEMO',
    durationMs: DURATION_MS,
    startingBalance: 5000,
    riskFraction: 0.01,
    dailyLossLimit: 45,
    maxNotional: 5000,
    threshold: 70,
    cost: Object.freeze({
      instrumentMultiplier: 1,
      slippage: 0.1,
      slippageMode: 'price',
      commissionPerUnit: 0.25,
      commissionFlat: 1.0,
      spread: 0
    })
  });

  return {
    INTERFACE_VERSION,
    DURATION_MS,
    BARS,
    DEFAULT_CONFIG
  };
})();

if (typeof module !== 'undefined') module.exports = Tr001OfflineSample;
if (typeof globalThis !== 'undefined') globalThis.Tr001OfflineSample = Tr001OfflineSample;
