'use strict';
const Trading = (() => {
  const base = [
    [101,103,99,100], [100,104,99,103], [103,105,102,104],
    [104,111,103,110], [110,114,109,113], [113,115,110,111]
  ];
  const scenarios = [
    {id:'take', name:'Strong setup', candles:base, replayPrices:[112, 114, 124], headlines:[
      {title:'Markets await the next inflation reading', timing:'Replay briefing', impact:'Watch',
        context:'No high-impact release is scheduled during this setup.', blocksAutomation:false}
    ]},
    {id:'review', name:'Mixed setup', replayPrices:[108, 107, 104], candles:[...base.slice(0,5), [113,114,108,108.8]]},
    {id:'news', name:'Strong setup · news event', candles:base, replayPrices:[112, 114, 124], headlines:[
      {title:'Inflation report due shortly', timing:'In 15 replay minutes', impact:'High impact',
        context:'Prices may move sharply around the release. The default news setting routes qualifying setups to manual review.', blocksAutomation:true},
      {title:'Central bank remarks later in the session', timing:'Later in the replay', impact:'Watch',
        context:'The scheduled remarks provide context for manual traders.', blocksAutomation:false}
    ]},
    {id:'skip', name:'Weak setup', candles:[...base.slice(0,5), [113,113.5,101,102]]}
  ];
  const instruments = [
    ['DEMO', 'Training chart', 100, 1, 2],
    ['EUR/USD', 'Forex', 1.08, .0005, 5], ['GBP/USD', 'Forex', 1.27, .0007, 5],
    ['USD/JPY', 'Forex', 150, .12, 3], ['AUD/USD', 'Forex', .66, .0004, 5],
    ['BTC/USD', 'Crypto', 65000, 125, 2], ['ETH/USD', 'Crypto', 3200, 12, 2],
    ['SOL/USD', 'Crypto', 145, 1.2, 2], ['XRP/USD', 'Crypto', .53, .005, 5],
    ['XAU/USD', 'Gold', 2350, 3, 2], ['XAG/USD', 'Silver', 29, .12, 3],
    ['WTI', 'Crude oil', 82, .5, 2], ['AAPL', 'Stock', 195, .8, 2],
    ['SPX', 'Index', 5300, 9, 2]
  ];
  function instrumentFor(symbol) {
    const key = String(symbol).trim().toUpperCase();
    if (!/^[A-Z0-9^][A-Z0-9/.:^_=-]{0,23}$/.test(key)) throw Error('Enter a symbol such as EUR/USD, BTC/USD, or AAPL.');
    const [, market, origin, scale, digits] = instruments.find(row => row[0] === key) ??
      [key, 'Custom symbol', 60 + [...key].reduce((sum, part) => sum + part.charCodeAt(0), 0) % 140, .5, 2];
    return {symbol:key, market, origin, scale, digits};
  }
  function replayFor(scenario, instrument) {
    const price = value => Number((instrument.origin + (value - 100) * instrument.scale).toFixed(instrument.digits));
    return {...scenario, instrument, candles:scenario.candles.map(candle => candle.map(price)),
      replayPrices:scenario.replayPrices?.map(price)};
  }
  function chartContext(candles) {
    const previous = candles.slice(0, -1);
    return {
      support: Math.min(...previous.map(candle => candle[2])),
      resistance: Math.max(...previous.map(candle => candle[1])),
      average: candles.map((_, index) => {
        if (index < 2) return null;
        return candles.slice(index - 2, index + 1).reduce((sum, candle) => sum + candle[3], 0) / 3;
      })
    };
  }
  function analyze(candles, auto = false, threshold = 70, newsEvent = false, scale = 1, digits = 2) {
    if (!Number.isInteger(threshold) || threshold < 50 || threshold > 85) throw Error('Use a threshold from 50 to 85.');
    const i = candles.length - 2;
    const first = candles[i-2], third = candles[i], current = candles.at(-1);
    const bullish = third[2] > first[1];
    const bearish = third[1] < first[2];
    const high = Math.max(...candles.slice(0,-1).map(c => c[1]));
    const low = Math.min(...candles.slice(0,-1).map(c => c[2]));
    const fib = [0.382, 0.5, 0.618].map(ratio => ({ratio, price:bearish ? low + (high-low)*ratio : high - (high-low)*ratio}));
    if (!bullish && !bearish) return {decision:'Skip', score:0, fib, reasons:['The first and third candles overlap.']};
    const gap = bullish ? [first[1], third[2]] : [third[1], first[2]];
    const direction = bullish ? 'Long' : 'Short';
    const intact = bullish ? current[2] > gap[0] : current[1] < gap[1];
    const holds = bullish ? current[3] > gap[1] : current[3] < gap[0];
    const overlaps = fib.some(level => level.price >= gap[0] && level.price <= gap[1]);
    const average = chartContext(candles).average.at(-1);
    const aligned = bullish ? current[3] > average : current[3] < average;
    const score = 50 + (intact ? 10 : 0) + (holds ? 15 : 0) + (overlaps ? 5 : 0) + (aligned ? 5 : 0);
    const decision = !intact ? 'Skip' : auto && score >= threshold && !newsEvent ? 'Auto paper order' : 'Review';
    const entry = current[3];
    const plan = intact ? planExit(entry, gap, direction, scale, digits) : null;
    return {decision, score, gap, direction, fib, entry, plan, reasons:[
      `${bullish ? 'Bullish' : 'Bearish'} fair value gap detected (+50).`,
      intact ? 'Price has not crossed the far edge of the gap (+10).' : 'Price crossed the far edge of the gap. This setup is skipped.',
      holds ? 'The latest close held beyond the near edge (+15).' : 'The latest close did not hold beyond the near edge.',
      overlaps ? 'A Fibonacci level overlaps the gap (+5).' : 'No Fibonacci level overlaps the gap.',
      aligned ? 'The close is on the setup side of the three-candle moving average (+5).' : 'The close does not confirm the setup direction against the moving average.',
      ...(newsEvent && intact ? ['A simulated high-impact release blocks automatic execution and sends the setup to review.'] : [])
    ]};
  }
  function closePaperOrder(entry, exit, direction) {
    const change = direction === 'Short' ? entry - exit : exit - entry;
    const pnl = Number(change.toFixed(8));
    return {entry, exit, pnl, outcome:pnl > 0 ? 'Win' : pnl < 0 ? 'Loss' : 'Break-even'};
  }
  function planExit(entry, gap, direction, scale, digits) {
    const short = direction === 'Short';
    const round = price => Number(price.toFixed(digits));
    const stop = round(short ? gap[1] + 0.5 * scale : gap[0] - 0.5 * scale);
    const target = round(entry + (short ? -1 : 1) * Math.abs(entry - stop) * 2);
    return {stop, target};
  }
  function customizeExit(analysis, stop, target) {
    if (!analysis.plan) return analysis;
    const plan = {stop:stop ?? analysis.plan.stop, target:target ?? analysis.plan.target};
    const long = analysis.direction === 'Long';
    const valid = long ? plan.stop < analysis.entry && analysis.entry < plan.target
      : plan.target < analysis.entry && analysis.entry < plan.stop;
    if (!Number.isFinite(plan.stop) || !Number.isFinite(plan.target) ||
        plan.stop <= 0 || plan.target <= 0 || !valid) {
      throw Error(long ? 'For a long entry, set the stop below entry and the target above it.'
        : 'For a short entry, set the target below entry and the stop above it.');
    }
    return {...analysis, plan};
  }
  function replayExit(entry, direction, plan, prices) {
    const short = direction === 'Short';
    for (const price of prices) {
      if (short ? price >= plan.stop : price <= plan.stop) {
        return {...closePaperOrder(entry, price, direction), reason:'Stop-loss triggered'};
      }
      if (short ? price <= plan.target : price >= plan.target) {
        return {...closePaperOrder(entry, price, direction), reason:'Take-profit reached'};
      }
    }
    return {...closePaperOrder(entry, prices.at(-1) ?? entry, direction), reason:'Replay ended'};
  }
  return {scenarios, instruments, instrumentFor, replayFor, analyze, chartContext, closePaperOrder, replayExit, customizeExit};
})();
if (typeof module !== 'undefined') module.exports = Trading;

if (typeof globalThis !== 'undefined') globalThis.Trading = Trading;
