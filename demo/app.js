'use strict';
const get = id => document.getElementById(id);
const scenario = get('scenario');
Trading.scenarios.forEach(item => scenario.add(new Option(item.name, item.id)));
let instrument = Trading.instrumentFor('DEMO');
const active = () => Trading.replayFor(Trading.scenarios.find(item => item.id === scenario.value), instrument);
const drawingKey = () => `${instrument.symbol}/${scenario.value}`;
const priceText = (price, selected = instrument) => price.toFixed(selected.digits);
let result;
let pending;
let baseAnalysis;
const drawings = new Map();
const tools = {
  level:['Horizontal level', 1], line:['Trendline', 2], ray:['Ray', 2],
  'horizontal-ray':['Horizontal ray', 1], vertical:['Vertical line', 1], channel:['Parallel channel', 3],
  rectangle:['Rectangle', 2], triangle:['Triangle', 3], ellipse:['Ellipse', 2],
  fib:['Fibonacci retracement', 2], range:['Price and candle range', 2], arrow:['Arrow', 2], note:['Text note', 1]
};
let drawingMode = false;
let draftPoints = [];
let chartGeometry;
const anchors = [['start-candle','start-price'], ['end-candle','end-price'], ['third-candle','third-price']];
const currentDrawings = () => drawings.get(drawingKey()) ?? [];
const profilesKey = 'trading-studio-profiles-v1';
const activeProfileKey = 'trading-studio-active-profile-v1';
const demoProfile = {id:'christian-demo', name:'Christian'};
const profiles = [demoProfile, ...readLocalList(profilesKey).filter(profile =>
  typeof profile.id === 'string' && /^paper-[0-9]+$/.test(profile.id) && typeof profile.name === 'string')];
let activeProfile = demoProfile;
try {
  const savedId = localStorage.getItem(activeProfileKey);
  if (savedId !== null) activeProfile = profiles.find(profile => profile.id === savedId);
} catch {}
let journal = [];
let orderNumber = 0;

function journalKey() {
  return activeProfile.id === demoProfile.id
    ? 'trading-studio-journal-v1'
    : `trading-studio-journal-v1-${activeProfile.id}`;
}
function loadJournal() {
  journal = activeProfile
    ? readLocalList(journalKey()).filter(entry => typeof entry.text === 'string' && typeof entry.filled === 'boolean')
    : [];
  orderNumber = journal.filter(entry => entry.filled).length;
  get('entries').replaceChildren(...journal.map(entry => journalRow(entry.text)));
}

function readLocalList(key) {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (Array.isArray(saved)) return saved.filter(entry => entry && typeof entry === 'object');
  } catch {
    // Local-file storage availability depends on the browser.
  }
  return [];
}
function journalRow(text) {
  const row = document.createElement('li');
  row.textContent = text;
  return row;
}
loadJournal();

function chart() {
  const candles = active().candles;
  const canvas = get('chart');
  const {width, height} = canvas.getBoundingClientRect();
  if (!width || !height) return;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  const right = width - 72;
  const max = Math.max(...candles.map(c => c[1]), result?.plan?.target ?? -Infinity, result?.plan?.stop ?? -Infinity) + instrument.scale;
  const min = Math.min(...candles.map(c => c[2]), result?.plan?.target ?? Infinity, result?.plan?.stop ?? Infinity) - instrument.scale;
  const y = price => 16 + (max - price) * (height - 48) / (max - min);
  const step = (right - 18) / candles.length;
  const x = index => 18 + step * (index + .5);
  chartGeometry = {right, height, max, min, step, count:candles.length};
  const plotLine = (x1, y1, x2, y2, color) => {
    ctx.strokeStyle = color;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  };
  ctx.font = '11px system-ui';
  for (let row = 0; row < 5; row++) {
    const price = min + row * (max - min) / 4;
    plotLine(18, y(price), right, y(price), '#35323d');
    ctx.fillStyle = '#c7bccb';
    ctx.fillText(priceText(price), right + 9, y(price) + 4);
  }
  if (get('show-overlays').checked) {
    const {support, resistance, average} = Trading.chartContext(candles);
    ctx.setLineDash([3, 5]);
    for (const price of [support, resistance]) plotLine(18, y(price), right, y(price), '#93a6c3');
    ctx.setLineDash([]);
    for (let index = 3; index < average.length; index++) {
      plotLine(x(index - 1), y(average[index - 1]), x(index), y(average[index]), '#76d8c3');
    }
  }
  if (result?.gap) {
    const [lower, upper] = result.gap;
    ctx.fillStyle = '#eabd7938';
    ctx.fillRect(x(candles.length - 4), y(upper), right - x(candles.length - 4), y(lower) - y(upper));
    ctx.setLineDash([4, 4]);
    for (const level of result.fib) plotLine(18, y(level.price), right, y(level.price), '#a892c6');
    ctx.setLineDash([]);
  }
  candles.forEach(([open, high, low, close], index) => {
    const color = close >= open ? '#7acbb4' : '#e89090';
    plotLine(x(index), y(high), x(index), y(low), color);
    const body = Math.min(22, step * .45);
    ctx.fillStyle = color;
    ctx.fillRect(x(index) - body / 2, y(Math.max(open, close)), body, Math.max(2, Math.abs(y(open) - y(close))));
    ctx.fillStyle = '#c7bccb';
    ctx.fillText(String(index + 1), x(index) - 3, height - 12);
  });
  if (result?.plan) {
    ctx.setLineDash([6, 4]);
    plotLine(18, y(result.plan.stop), right, y(result.plan.stop), '#f1a1a1');
    plotLine(18, y(result.plan.target), right, y(result.plan.target), '#86e2b9');
    ctx.setLineDash([]);
  }
  ctx.save();
  ctx.beginPath();
  ctx.rect(18, 16, right - 18, height - 48);
  ctx.clip();
  ctx.lineWidth = 2;
  const pointAt = point => [x(point.candle - 1), y(point.price)];
  for (const drawing of currentDrawings()) renderDrawing(ctx, plotLine, pointAt, right, height, drawing);
  ctx.fillStyle = '#f8a9e2';
  for (const point of draftPoints) {
    const [px, py] = pointAt(point);
    ctx.beginPath();
    ctx.arc(px, py, 4, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

function renderDrawing(ctx, plotLine, pointAt, right, height, drawing) {
  const color = '#f8a9e2';
  const [a, b, c] = drawing.points.map(pointAt);
  const line = (from, to) => plotLine(...from, ...to, color);
  const ink = (text, x, y) => {
    ctx.fillStyle = '#ffd4f1';
    ctx.fillText(text, Math.max(19, Math.min(x, right - ctx.measureText(text).width - 4)), Math.max(29, y));
  };
  const shape = () => {
    ctx.fillStyle = '#f8a9e22c';
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.stroke();
  };
  const [ax, ay] = a;
  if (drawing.type === 'level') return line([18, ay], [right, ay]);
  if (drawing.type === 'horizontal-ray') return line(a, [right, ay]);
  if (drawing.type === 'vertical') return line([ax, 16], [ax, height - 32]);
  if (drawing.type === 'note') return ink(drawing.note, ax + 6, ay - 5);
  const [bx, by] = b;
  if (drawing.type === 'line') return line(a, b);
  if (drawing.type === 'ray') {
    const edge = bx > ax ? right : 18;
    return line(a, [edge, ay + (edge - ax) * (by - ay) / (bx - ax)]);
  }
  if (drawing.type === 'channel') {
    const offset = c[1] - (ay + (c[0] - ax) * (by - ay) / (bx - ax));
    line(a, b);
    return line([ax, ay + offset], [bx, by + offset]);
  }
  if (drawing.type === 'arrow') {
    const angle = Math.atan2(by - ay, bx - ax);
    line(a, b);
    for (const side of [-.55, .55]) line(b, [bx - 11 * Math.cos(angle + side), by - 11 * Math.sin(angle + side)]);
    return;
  }
  if (drawing.type === 'fib') {
    for (const ratio of [0, .236, .382, .5, .618, .786, 1]) {
      const py = ay + (by - ay) * ratio;
      line([Math.min(ax, bx), py], [right, py]);
      ink(`${ratio * 100}%`, Math.min(ax, bx) + 5, py - 4);
    }
    return;
  }
  ctx.beginPath();
  if (drawing.type === 'triangle') {
    ctx.moveTo(...a);
    ctx.lineTo(...b);
    ctx.lineTo(...c);
    ctx.closePath();
  } else if (drawing.type === 'ellipse') {
    ctx.ellipse((ax + bx) / 2, (ay + by) / 2, Math.abs(ax - bx) / 2, Math.abs(ay - by) / 2, 0, 0, Math.PI * 2);
  } else {
    ctx.rect(Math.min(ax,bx), Math.min(ay,by), Math.abs(ax-bx), Math.abs(ay-by));
  }
  shape();
  if (drawing.type === 'range') {
    const [first, second] = drawing.points;
    const change = second.price - first.price;
    ink(`${priceText(change)} · ${(change / first.price * 100).toFixed(2)}% · ${Math.abs(second.candle - first.candle)} bars`, Math.min(ax,bx) + 4, Math.min(ay,by) - 5);
  }
}

function record(item, decision, analysis) {
  let fill = '';
  if (decision.endsWith('filled')) {
    const {entry, exit, pnl, outcome, reason} = Trading.replayExit(analysis.entry, analysis.direction, analysis.plan, item.replayPrices);
    fill = ` · Paper order ${++orderNumber} · ${analysis.direction} 1 unit · Entry ${priceText(entry, item.instrument)} → exit ${priceText(exit, item.instrument)} · ${reason} · ${outcome} ${pnl > 0 ? '+' : ''}${priceText(pnl, item.instrument)} simulated P&L`;
  }
  const reason = analysis.reasons.find(text => text.includes('skipped')) ?? analysis.reasons[0];
  const text = `${item.instrument.symbol} · ${item.name} · ${decision}${fill} · Score ${analysis.score} · ${reason}`;
  journal.unshift({text, filled:Boolean(fill)});
  try { localStorage.setItem(journalKey(), JSON.stringify(journal)); } catch {
    // The current tab still holds the paper journal.
  }
  get('entries').prepend(journalRow(text));
  get('headline').textContent = decision;
}

function finishReview(decision) {
  if (!pending) return;
  record(pending.item, decision, pending.analysis);
  pending = undefined;
  get('review-actions').hidden = true;
}

function applyCustomExits(analysis) {
  const value = id => {
    const field = get(id);
    if (!field.validity.valid) throw Error('Enter a positive price for each custom exit.');
    return field.value === '' ? undefined : field.valueAsNumber;
  };
  return Trading.customizeExit(analysis, value('custom-stop'), value('custom-target'));
}
function showExitPlan() {
  get('exit-plan').textContent = result?.plan
    ? `Stop-loss ${priceText(result.plan.stop)} · Take-profit ${priceText(result.plan.target)}` : '';
}
function refreshCustomExits() {
  const status = get('exit-status');
  if (!pending) {
    status.textContent = 'Overrides apply the next time you evaluate.';
    return;
  }
  try {
    result = applyCustomExits(baseAnalysis);
    pending.analysis = result;
    get('accept').disabled = false;
    status.textContent = 'Exit plan updated for this review.';
    showExitPlan();
    chart();
  } catch (error) {
    get('accept').disabled = true;
    status.textContent = error.message;
  }
}

function evaluate() {
  if (!activeProfile) return;
  finishReview('Review closed without an order');
  const item = active();
  try {
    baseAnalysis = Trading.analyze(item.candles, get('auto').checked, get('threshold').valueAsNumber, newsBlocksAutomation(item), item.instrument.scale, item.instrument.digits);
    result = applyCustomExits(baseAnalysis);
    get('exit-status').textContent = '';
  } catch (error) {
    get('headline').textContent = error.message;
    get('details').hidden = true;
    result = undefined;
    chart();
    return;
  }
  get('headline').textContent = result.decision;
  get('score').textContent = `Setup score ${result.score} points · Auto threshold ${get('threshold').value}`;
  get('reasons').replaceChildren(...result.reasons.map(reason => {
    const li = document.createElement('li');
    li.textContent = reason;
    return li;
  }));
  get('prices').textContent = result.gap ? [
    `Gap ${result.gap.map(price => priceText(price)).join('–')}`,
    `Fibonacci ${result.fib.map(level => `${level.ratio * 100}% at ${priceText(level.price)}`).join(', ')}`,
    ...(result.decision === 'Skip' ? [] : [`Proposed ${result.direction.toLowerCase()} · 1 unit at ${priceText(result.entry)}`])
  ].join(' · ') : '';
  showExitPlan();
  get('details').hidden = false;
  if (result.decision === 'Review') {
    pending = {item, analysis:result};
    get('accept').disabled = false;
    get('review-actions').hidden = false;
  } else {
    record(item, result.decision === 'Skip' ? 'Skipped' : 'Automatic paper order filled', result);
  }
  chart();
}

function resetPreview() {
  finishReview('Review closed without an order');
  result = undefined;
  get('details').hidden = true;
  get('headline').textContent = 'Evaluate the setup to apply your changes.';
  chart();
}

scenario.addEventListener('change', () => {
  get('custom-stop').value = '';
  get('custom-target').value = '';
  get('exit-status').textContent = '';
  resetPreview();
  syncDrawingForm();
  renderNews();
  updateNewsHelp();
});
get('auto').addEventListener('change', resetPreview);
get('news-mode').addEventListener('change', () => {
  resetPreview();
  updateNewsHelp();
});
get('threshold').addEventListener('input', resetPreview);
get('run').addEventListener('click', evaluate);
get('accept').addEventListener('click', () => {
  if (!get('accept').disabled) finishReview('Manual paper order filled');
});
get('custom-stop').addEventListener('input', refreshCustomExits);
get('custom-target').addEventListener('input', refreshCustomExits);
get('decline').addEventListener('click', () => finishReview('Declined'));
new ResizeObserver(chart).observe(get('chart'));
chart();

function newsBlocksAutomation(item) {
  const mode = get('news-mode').value;
  return mode === 'event' || (mode === 'respect' && Boolean(item.headlines?.some(headline => headline.blocksAutomation)));
}
function updateNewsHelp() {
  get('news-mode-help').textContent = newsBlocksAutomation(active())
    ? 'A qualifying setup needs manual approval with Place paper order.'
    : 'Qualifying setups can execute automatically when Auto paper orders is on.';
}
updateNewsHelp();

function renderNews() {
  const headlines = active().headlines ?? [];
  const items = get('news-items');
  if (!headlines.length) {
    const message = document.createElement('p');
    message.className = 'news-empty';
    message.textContent = 'No scheduled headlines in this replay.';
    items.replaceChildren(message);
    return;
  }
  items.replaceChildren(...headlines.map(headline => {
    const item = document.createElement('div');
    item.className = 'news-item';
    const meta = document.createElement('p');
    meta.className = 'news-meta';
    meta.textContent = `${headline.impact} · ${headline.timing}`;
    const title = document.createElement('h3');
    title.textContent = headline.title;
    const context = document.createElement('p');
    context.className = 'muted';
    context.textContent = headline.context;
    item.append(meta, title, context);
    return item;
  }));
}
renderNews();

const feedbackKey = 'trading-studio-feedback-v1';
const feedback = readLocalList(feedbackKey).filter(report => typeof report.text === 'string' && typeof report.area === 'string' && Number.isInteger(report.count));
function showFeedback() {
  get('feedback-list').replaceChildren(...feedback.map(report => {
    const item = document.createElement('li');
    item.textContent = `${report.area} · ${report.text} · ${report.count} report${report.count === 1 ? '' : 's'}${report.count >= 3 ? ' · Needs review' : ''}`;
    return item;
  }));
}
get('feedback-form').addEventListener('submit', event => {
  event.preventDefault();
  const text = get('feedback-text').value.trim().replace(/\s+/g, ' ');
  const area = get('feedback-area').value;
  if (text.length < 5) { get('feedback-status').textContent = 'Describe the issue in at least five characters.'; return; }
  const prior = feedback.find(report => report.area === area && report.text.toLowerCase() === text.toLowerCase());
  if (prior) prior.count++;
  else feedback.unshift({area, text, count:1});
  let message = (prior?.count ?? 1) >= 3 ? 'Saved and flagged for review.' : 'Feedback saved.';
  try { localStorage.setItem(feedbackKey, JSON.stringify(feedback)); }
  catch { message += ' This browser can keep the report only until you close the page.'; }
  get('feedback-text').value = '';
  get('feedback-status').textContent = message;
  showFeedback();
});
showFeedback();

function syncDrawingForm() {
  const count = active().candles.length;
  for (const [id] of anchors) get(id).max = count;
  get('end-candle').value = count;
  get('drawing-status').textContent = '';
  setDrawingMode(false);
  showDrawings();
}
function updateDrawingFields() {
  const type = get('drawing-type').value;
  anchors.forEach(([candle,price], index) => {
    for (const id of [candle,price]) {
      const field = get(id);
      field.closest('label').hidden = index >= tools[type][1] ||
        (candle === id && type === 'level') || (price === id && type === 'vertical');
    }
  });
  get('drawing-note-field').hidden = type !== 'note';
}
function showDrawings() {
  get('undo-drawing').disabled = currentDrawings().length === 0;
  get('drawing-list').replaceChildren(...currentDrawings().map(drawing => {
    const row = document.createElement('li');
    const [a,b] = drawing.points;
    row.textContent = drawing.type === 'level' ? `Level at ${a.price}`
      : drawing.type === 'line' ? `Trendline from candle ${a.candle} at ${a.price} to candle ${b.candle} at ${b.price}`
      : drawing.type === 'note' ? `Text note · ${drawing.note}`
      : `${tools[drawing.type][0]} · ${drawing.points.map(point => `candle ${point.candle} at ${priceText(point.price)}`).join(' → ')}`;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'secondary';
    remove.textContent = 'Remove';
    remove.setAttribute('aria-label', `Remove ${tools[drawing.type][0]}`);
    remove.addEventListener('click', () => {
      drawings.set(drawingKey(), currentDrawings().filter(item => item !== drawing));
      showDrawings();
      chart();
      get('undo-drawing').focus();
    });
    row.append(remove);
    return row;
  }));
}
function setDrawingMode(enabled) {
  drawingMode = enabled;
  draftPoints = [];
  const button = get('draw-on-chart');
  button.setAttribute('aria-pressed', String(enabled));
  button.textContent = enabled ? 'Cancel drawing' : 'Draw on chart';
  get('chart').classList.toggle('drawing-active', enabled);
  if (enabled) {
    const count = tools[get('drawing-type').value][1];
    get('drawing-status').textContent = `Click or tap ${count} ${count === 1 ? 'point' : 'points'} on the chart.`;
    get('chart').scrollIntoView({block:'nearest'});
  }
  chart();
}
function saveDrawing(points) {
  const type = get('drawing-type').value;
  const {count, min, max} = chartGeometry;
  const note = get('drawing-note').value.trim();
  const [a,b,c] = points;
  let error = '';
  if (points.some(point => !Number.isInteger(point.candle) || point.candle < 1 || point.candle > count ||
      !Number.isFinite(point.price) || point.price < min || point.price > max)) {
    error = `Choose candles 1–${count} and prices from ${priceText(min)} to ${priceText(max)}.`;
  } else if (type === 'note' && !note) error = 'Enter the text for your note.';
  else if (b && a.candle === b.candle && (a.price === b.price || ['ray','channel','rectangle','ellipse','range'].includes(type))) {
    error = 'Choose two distinct anchors. This tool may need different candles.';
  } else if (b && a.price === b.price && ['rectangle','ellipse','fib','range'].includes(type)) {
    error = 'Choose two different prices for this tool.';
  } else if (type === 'triangle' &&
      (b.candle - a.candle) * (c.price - a.price) === (c.candle - a.candle) * (b.price - a.price)) {
    error = 'Set three points that do not fall on the same line.';
  }
  if (error) {
    get('drawing-status').textContent = error;
    draftPoints = [];
    chart();
    return;
  }
  drawings.set(drawingKey(), [...currentDrawings(), {type, points, note}]);
  setDrawingMode(false);
  get('drawing-status').textContent = `${tools[type][0]} added.`;
  showDrawings();
}
get('show-overlays').addEventListener('change', chart);
get('drawing-type').addEventListener('change', () => {
  updateDrawingFields();
  if (drawingMode) setDrawingMode(true);
});
get('draw-on-chart').addEventListener('click', () => {
  setDrawingMode(!drawingMode);
  if (!drawingMode) get('drawing-status').textContent = 'Drawing canceled.';
});
get('chart').addEventListener('click', event => {
  if (!drawingMode || !chartGeometry) return;
  const bounds = get('chart').getBoundingClientRect();
  const x = event.clientX - bounds.left;
  const y = event.clientY - bounds.top;
  const {right, height, min, max, step, count} = chartGeometry;
  if (x < 18 || x > right || y < 16 || y > height - 32) return;
  const candle = Math.min(count, Math.floor((x - 18) / step) + 1);
  const price = Number(priceText(max - (y - 16) * (max - min) / (height - 48)));
  draftPoints.push({candle, price:Math.max(min, Math.min(max, price))});
  const remaining = tools[get('drawing-type').value][1] - draftPoints.length;
  if (!remaining) saveDrawing(draftPoints);
  else {
    get('drawing-status').textContent = `Choose ${remaining} more ${remaining === 1 ? 'point' : 'points'}.`;
    chart();
  }
});
get('drawing-form').addEventListener('submit', event => {
  event.preventDefault();
  const type = get('drawing-type').value;
  const points = anchors.slice(0,tools[type][1]).map(([candle,price]) => ({
    candle:type === 'level' ? 1 : get(candle).valueAsNumber,
    price:type === 'vertical' ? active().candles.at(-1)[3] : get(price).valueAsNumber
  }));
  saveDrawing(points);
});
get('undo-drawing').addEventListener('click', () => {
  drawings.set(drawingKey(), currentDrawings().slice(0,-1));
  get('drawing-status').textContent = 'Last drawing removed.';
  showDrawings();
  chart();
});
updateDrawingFields();
syncDrawingForm();

const guideSteps = [
  {title:'Start with a paper setup', copy:'Choose an instrument and a sample in Setup replay and select Evaluate setup. No real money or broker account is used.', section:'chart-title'},
  {title:'Read and mark the chart', copy:'Fair value gaps and strategy overlays appear on the chart. Expand Chart tools to draw lines, shapes, and notes or measure a range.', section:'chart-tools'},
  {title:'Review news and automation', copy:'Use Simulated News Context to control whether a scheduled release pauses automation. Market News shows the selected replay headlines.', section:'news-mode'},
  {title:'Make a decision', copy:'Decision explains the setup score and exit plan. Edit stop-loss or take-profit before placing a manual paper order, or before evaluating with automation enabled.', section:'decision-title'},
  {title:'Learn and review results', copy:'Learn the strategy explains each chart concept. The Demo Journal shows simulated decisions and outcomes. Use Feedback to record an issue in this browser.', section:'learning'},
  {title:'AI & Risk Disclaimer', copy:'AI is not always 100% accurate or 100% correct, and it is not a fortune teller of any sort. Trading always carries a chance of loss — we are not responsible for any losses or trading decisions made using this platform. Always review every setup yourself before placing a trade.'}
];
const guide = get('guide');
const guideKey = 'trading-studio-guide-seen-v1';
let guideStep = 0;
function showGuideStep() {
  const step = guideSteps[guideStep];
  get('guide-progress').textContent = `Step ${guideStep + 1} of ${guideSteps.length}`;
  get('guide-title').textContent = step.title;
  get('guide-copy').textContent = step.copy;
  get('guide-back').disabled = guideStep === 0;
  get('guide-next').textContent = guideStep === guideSteps.length - 1 ? 'Done' : 'Next';
  get('guide-show').hidden = !step.section;
  const dots = get('guide-dots');
  dots.replaceChildren(...guideSteps.map((_, i) => {
    const dot = document.createElement('span');
    dot.className = i === guideStep ? 'guide-dot active' : 'guide-dot';
    return dot;
  }));
  dots.setAttribute('aria-label', `Slide ${guideStep + 1} of ${guideSteps.length}`);
}
function openGuide() {
  guideStep = 0;
  showGuideStep();
  guide.showModal();
}
get('open-guide').addEventListener('click', openGuide);
get('skip-guide').addEventListener('click', () => guide.close());
get('guide-back').addEventListener('click', () => {
  guideStep--;
  showGuideStep();
});
get('guide-next').addEventListener('click', () => {
  if (guideStep === guideSteps.length - 1) guide.close();
  else {
    guideStep++;
    showGuideStep();
  }
});
get('guide-show').addEventListener('click', () => {
  const section = get(guideSteps[guideStep].section);
  guide.close();
  if (section.tagName === 'DETAILS') section.open = true;
  if (section.tabIndex < 0) section.tabIndex = -1;
  section.focus({preventScroll:true});
  section.scrollIntoView({block:'start'});
});
guide.addEventListener('close', () => {
  try { localStorage.setItem(guideKey, 'yes'); } catch {}
});
let seenGuide = false;
try { seenGuide = localStorage.getItem(guideKey) === 'yes'; } catch {}
if (!seenGuide) openGuide();

const account = get('account-dialog');
function refreshAccount() {
  get('welcome').textContent = activeProfile ? `Welcome, ${activeProfile.name}` : 'AI Trading Studio';
  get('open-account').textContent = activeProfile ? 'Demo Profiles' : 'Sign In / Sign Up';
  get('sign-out').hidden = !activeProfile;
  get('paper-access').hidden = Boolean(activeProfile);
  get('run').disabled = !activeProfile;
  get('saved-profile').replaceChildren(...profiles.map(profile => new Option(profile.name, profile.id)));
  if (activeProfile) get('saved-profile').value = activeProfile.id;
}
function setProfile(profile) {
  pending = undefined;
  activeProfile = profile;
  get('review-actions').hidden = true;
  get('custom-stop').value = '';
  get('custom-target').value = '';
  get('exit-status').textContent = '';
  get('profile-name').value = '';
  resetPreview();
  loadJournal();
  refreshAccount();
  try { localStorage.setItem(activeProfileKey, profile?.id ?? ''); } catch {}
}
function setAccountForm(signUp) {
  get('sign-in-tab').setAttribute('aria-pressed', String(!signUp));
  get('sign-up-tab').setAttribute('aria-pressed', String(signUp));
  get('sign-in-form').hidden = signUp;
  get('sign-up-form').hidden = !signUp;
  get('account-status').textContent = '';
}
function openAccount() {
  setAccountForm(false);
  account.showModal();
}
get('open-account').addEventListener('click', openAccount);
get('paper-sign-in').addEventListener('click', openAccount);
get('close-account').addEventListener('click', () => account.close());
get('sign-in-tab').addEventListener('click', () => setAccountForm(false));
get('sign-up-tab').addEventListener('click', () => setAccountForm(true));
get('sign-in-form').addEventListener('submit', event => {
  event.preventDefault();
  const profile = profiles.find(item => item.id === get('saved-profile').value);
  if (!profile) return;
  setProfile(profile);
  account.close();
});
get('sign-up-form').addEventListener('submit', event => {
  event.preventDefault();
  const name = get('profile-name').value.trim();
  if (!name || profiles.some(profile => profile.name.toLowerCase() === name.toLowerCase())) {
    get('account-status').textContent = 'Enter a display name that is new to this browser.';
    return;
  }
  let number = profiles.length;
  while (profiles.some(profile => profile.id === `paper-${number}`)) number++;
  const profile = {id:`paper-${number}`, name};
  try { localStorage.setItem(profilesKey, JSON.stringify([...profiles.slice(1), profile])); }
  catch {
    get('account-status').textContent = 'This browser cannot save a new paper profile from this file.';
    return;
  }
  profiles.push(profile);
  setProfile(profile);
  account.close();
});
get('sign-out').addEventListener('click', () => {
  setProfile(undefined);
  setAccountForm(false);
  get('account-status').textContent = 'Demo profile signed out.';
});
function selectAccountMode(paper) {
  get('paper-mode').setAttribute('aria-pressed', String(paper));
  get('live-mode').setAttribute('aria-pressed', String(!paper));
  get('paper-view').hidden = !paper;
  get('live-view').hidden = paper;
  for (const link of document.querySelectorAll('nav a[href^="#"]:not(.brand)')) link.hidden = !paper;
  get('open-guide').hidden = !paper;
  if (paper) chart();
}
get('paper-mode').addEventListener('click', () => selectAccountMode(true));
get('live-mode').addEventListener('click', () => selectAccountMode(false));
get('back-to-paper').addEventListener('click', () => {
  selectAccountMode(true);
  get('paper-mode').focus();
});
refreshAccount();

const instrumentSelect = get('instrument-select');
Trading.instruments.forEach(([symbol, market]) => instrumentSelect.add(new Option(`${symbol} · ${market}`, symbol)));
instrumentSelect.add(new Option('Enter a custom symbol…', 'custom'));
function selectInstrument(next) {
  finishReview('Review closed without an order');
  instrument = next;
  get('custom-stop').value = '';
  get('custom-target').value = '';
  get('exit-status').textContent = '';
  resetPreview();
  syncDrawingForm();
  showInstrument();
}
function showInstrument() {
  get('chart-title').textContent = `${instrument.symbol} · Setup replay`;
  get('chart').setAttribute('aria-label', `${instrument.symbol} synthetic candlestick chart with strategy overlays`);
  get('instrument-status').textContent = `${instrument.symbol} · ${instrument.market} · Synthetic prices`;
}
instrumentSelect.addEventListener('change', () => {
  const custom = instrumentSelect.value === 'custom';
  for (const id of ['custom-symbol-label', 'custom-symbol', 'apply-symbol']) get(id).hidden = !custom;
  if (custom) get('custom-symbol').focus();
  else selectInstrument(Trading.instrumentFor(instrumentSelect.value));
});
get('instrument-form').addEventListener('submit', event => {
  event.preventDefault();
  if (instrumentSelect.value !== 'custom') return;
  try { selectInstrument(Trading.instrumentFor(get('custom-symbol').value)); }
  catch (error) { get('instrument-status').textContent = error.message; }
});
showInstrument();


// TR-001 threshold cap (50..85) and safe legacy normalization
if (typeof Tr001Threshold !== 'undefined') {
  const bounds = Tr001Threshold.uiThresholdBounds();
  const thresholdInput = get('threshold');
  const autoInput = get('auto');
  thresholdInput.min = String(bounds.min);
  thresholdInput.max = String(bounds.max);
  thresholdInput.step = String(bounds.step);
  const norm = Tr001Threshold.normalizeThresholdSetting(thresholdInput.value, { autoExecute: autoInput.checked });
  thresholdInput.value = String(norm.threshold);
  autoInput.checked = norm.autoExecute;
}
