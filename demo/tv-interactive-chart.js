'use strict';
/**
 * TR-001 · tv-interactive-chart.js (Tavi)
 * TradingView-style interactive chart powered by TradingView's official open-source
 * Lightweight Charts (v4.x, Apache-2.0, vendored locally in demo/vendor/).
 *
 * Features:
 *   - TradingView dark palette (#131722), candlesticks + bottom volume histogram
 *   - Left-side Drawing Toolbar: Cursor, Trendline, Horizontal Line, Price Range/Zone Box, Undo, Clear
 *   - Transparent <canvas> drawing overlay synced to timeScale & priceToCoordinate
 *   - Live on-chart Entry bars (multi-position) with live P&L and one-tap × Close
 *   - Draggable Take Profit (TP) and Stop Loss (SL) bars (mouse + iPhone touch via Pointer Events)
 *   - Selected AI Signal preview lines (Entry / SL / TP) — zero auto-execution on click
 */
const Tr001InteractiveChart = (() => {
  const TOOLS = [
    {
      id: 'cursor',
      label: 'Cursor / Crosshair (pan, zoom & drag TP/SL)',
      svg: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M12 3v18M3 12h18"/><circle cx="12" cy="12" r="2.2" fill="currentColor" stroke="none"/></svg>'
    },
    {
      id: 'trendline',
      label: 'Trendline (click 2 points)',
      svg: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><line x1="4" y1="19" x2="20" y2="5"/><circle cx="4" cy="19" r="2.2" fill="currentColor"/><circle cx="20" cy="5" r="2.2" fill="currentColor"/></svg>'
    },
    {
      id: 'hline',
      label: 'Horizontal Line (click 1 point)',
      svg: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><line x1="3" y1="12" x2="21" y2="12"/><circle cx="12" cy="12" r="2.2" fill="currentColor"/></svg>'
    },
    {
      id: 'zone',
      label: 'Price Range / Zone Box (click 2 points)',
      svg: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"><rect x="4" y="6" width="16" height="12" rx="1.5" fill="currentColor" fill-opacity="0.22"/></svg>'
    },
    {
      id: 'undo',
      label: 'Undo last drawing',
      action: true,
      svg: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg>'
    },
    {
      id: 'clear',
      label: 'Clear all drawings',
      action: true,
      svg: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>'
    }
  ];

  function create(hostEl, callbacks = {}) {
    const LWC = globalThis.LightweightCharts;
    if (!hostEl || !LWC) return null;

    hostEl.replaceChildren();
    hostEl.classList.add('tv-interactive-host');

    // Shell: left drawing toolbar + right chart stage
    const shell = document.createElement('div');
    shell.className = 'lwc-shell';

    const toolbar = document.createElement('div');
    toolbar.className = 'lwc-toolbar';
    toolbar.setAttribute('role', 'toolbar');
    toolbar.setAttribute('aria-label', 'Chart drawing tools');

    const toolButtons = {};
    for (const t of TOOLS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lwc-tool-btn' + (t.id === 'cursor' ? ' active' : '');
      btn.dataset.tool = t.id;
      btn.title = t.label;
      btn.setAttribute('aria-label', t.label);
      if (!t.action) btn.setAttribute('aria-pressed', String(t.id === 'cursor'));
      btn.innerHTML = t.svg;
      toolbar.appendChild(btn);
      toolButtons[t.id] = btn;
    }

    const stage = document.createElement('div');
    stage.className = 'lwc-stage';

    const chartDiv = document.createElement('div');
    chartDiv.className = 'lwc-chart';

    const drawCanvas = document.createElement('canvas');
    drawCanvas.className = 'lwc-draw-canvas';
    drawCanvas.setAttribute('aria-hidden', 'true');

    const ordersOverlay = document.createElement('div');
    ordersOverlay.className = 'lwc-orders-overlay';

    const toolHint = document.createElement('div');
    toolHint.className = 'lwc-tool-hint';
    toolHint.hidden = true;

    stage.append(chartDiv, drawCanvas, ordersOverlay, toolHint);
    shell.append(toolbar, stage);
    hostEl.appendChild(shell);

    const chart = LWC.createChart(chartDiv, {
      layout: {
        background: { type: LWC.ColorType ? LWC.ColorType.Solid : 'solid', color: '#131722' },
        textColor: '#d1d4dc',
        fontFamily: 'Inter, system-ui, -apple-system, sans-serif',
        fontSize: 11
      },
      grid: {
        vertLines: { color: '#1e222d' },
        horzLines: { color: '#1e222d' }
      },
      crosshair: {
        mode: LWC.CrosshairMode ? LWC.CrosshairMode.Normal : 0,
        vertLine: { color: '#758696', width: 1, style: 2, labelBackgroundColor: '#2a2e39' },
        horzLine: { color: '#758696', width: 1, style: 2, labelBackgroundColor: '#2a2e39' }
      },
      rightPriceScale: {
        borderColor: '#2a2e39',
        scaleMargins: { top: 0.12, bottom: 0.22 }
      },
      timeScale: {
        borderColor: '#2a2e39',
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 8,
        barSpacing: 8
      },
      handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
      handleScale: { axisPressedMouseMove: true, mouseWheel: true, pinch: true }
    });

    const candleSeries = chart.addCandlestickSeries({
      upColor: '#26a69a',
      downColor: '#ef5350',
      borderUpColor: '#26a69a',
      borderDownColor: '#ef5350',
      wickUpColor: '#26a69a',
      wickDownColor: '#ef5350'
    });

    const volumeSeries = chart.addHistogramSeries({
      priceFormat: { type: 'volume' },
      priceScaleId: '',
      lastValueVisible: false,
      priceLineVisible: false
    });
    volumeSeries.priceScale().applyOptions({
      scaleMargins: { top: 0.82, bottom: 0 }
    });

    const state = {
      symbol: 'BTC-USD',
      digits: 2,
      timeframe: '1m',
      intervalSec: 60,
      bars: [],
      lastPrice: null,
      openPositions: [],
      selectedSignal: null,
      hasFitted: false,
      tool: 'cursor',
      drawings: [],
      pendingPoint: null,
      hoverPoint: null,
      drag: null,
      rafId: null
    };

    function fmtPrice(p) {
      return Number.isFinite(p) ? p.toFixed(state.digits) : '—';
    }
    function fmtMoneySigned(n) {
      if (!Number.isFinite(n)) return '$0.00';
      return (n > 0 ? '+$' : n < 0 ? '-$' : '$') + Math.abs(n).toFixed(2);
    }
    function fmtMoney(n) {
      if (!Number.isFinite(n)) return '$0.00';
      return (n < 0 ? '-$' : '$') + Math.abs(n).toFixed(2);
    }
    function roundPrice(p) {
      return Number(p.toFixed(state.digits));
    }
    function tfToSec(tf) {
      if (tf === '5m') return 300;
      if (tf === '15m') return 900;
      if (tf === '1h') return 3600;
      return 60;
    }

    function scheduleSync() {
      if (state.rafId !== null) return;
      state.rafId = requestAnimationFrame(() => {
        state.rafId = null;
        renderDrawings();
        renderOrdersOverlay();
      });
    }

    function syncSizes() {
      const rect = stage.getBoundingClientRect();
      const w = Math.max(200, Math.floor(rect.width));
      const h = Math.max(300, Math.floor(rect.height));
      chart.resize(w, h);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      drawCanvas.width = Math.floor(w * dpr);
      drawCanvas.height = Math.floor(h * dpr);
      drawCanvas.style.width = w + 'px';
      drawCanvas.style.height = h + 'px';
      scheduleSync();
    }

    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncSizes) : null;
    if (ro) ro.observe(stage);

    function setTool(toolId) {
      if (toolId === 'undo') {
        undoDrawing();
        return;
      }
      if (toolId === 'clear') {
        clearDrawings();
        return;
      }
      state.tool = toolId;
      state.pendingPoint = null;
      state.hoverPoint = null;
      for (const [id, btn] of Object.entries(toolButtons)) {
        if (id === 'undo' || id === 'clear') continue;
        const active = id === toolId;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
      }
      const isDrawing = toolId !== 'cursor';
      drawCanvas.classList.toggle('drawing-active', isDrawing);
      if (toolId === 'trendline') {
        toolHint.textContent = 'Trendline: tap 2 points on the chart';
        toolHint.hidden = false;
      } else if (toolId === 'hline') {
        toolHint.textContent = 'Horizontal line: tap a price level on the chart';
        toolHint.hidden = false;
      } else if (toolId === 'zone') {
        toolHint.textContent = 'Zone box: tap 2 corners on the chart';
        toolHint.hidden = false;
      } else {
        toolHint.hidden = true;
      }
      scheduleSync();
    }

    function notifyDrawings() {
      if (typeof callbacks.onDrawingsChange === 'function') {
        try { callbacks.onDrawingsChange(state.symbol, state.drawings.slice()); } catch (_) { /* ignore */ }
      }
    }

    function undoDrawing() {
      if (state.pendingPoint) {
        state.pendingPoint = null;
        state.hoverPoint = null;
      } else if (state.drawings.length) {
        state.drawings.pop();
      }
      notifyDrawings();
      scheduleSync();
    }

    function clearDrawings() {
      state.drawings = [];
      state.pendingPoint = null;
      state.hoverPoint = null;
      notifyDrawings();
      scheduleSync();
    }

    function setDrawings(list) {
      state.drawings = Array.isArray(list) ? list.map(d => JSON.parse(JSON.stringify(d))) : [];
      state.pendingPoint = null;
      state.hoverPoint = null;
      scheduleSync();
    }

    for (const [id, btn] of Object.entries(toolButtons)) {
      btn.addEventListener('click', () => setTool(id));
    }

    // ---------- coordinate conversions for drawings ----------
    function timeToX(timeSec) {
      const ts = chart.timeScale();
      const x = ts.timeToCoordinate(timeSec);
      if (x !== null && Number.isFinite(x)) return x;
      if (!state.bars.length) return null;
      const last = state.bars[state.bars.length - 1];
      const first = state.bars[0];
      const lastX = ts.timeToCoordinate(last.time);
      const firstX = ts.timeToCoordinate(first.time);
      if (lastX !== null && state.bars.length > 1) {
        const prev = state.bars[state.bars.length - 2];
        const prevX = ts.timeToCoordinate(prev.time);
        if (prevX !== null && last.time > prev.time) {
          const pxPerSec = (lastX - prevX) / (last.time - prev.time);
          return lastX + (timeSec - last.time) * pxPerSec;
        }
      }
      if (firstX !== null && timeSec < first.time) return firstX - 20;
      return null;
    }

    function pointFromEvent(e) {
      const rect = stage.getBoundingClientRect();
      const x = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
      const y = Math.max(0, Math.min(rect.height, e.clientY - rect.top));
      const price = candleSeries.coordinateToPrice(y);
      if (price === null || !Number.isFinite(price)) return null;
      const ts = chart.timeScale();
      let time = ts.coordinateToTime(x);
      if (time === null || time === undefined) {
        const logical = ts.coordinateToLogical(x);
        if (logical !== null && state.bars.length) {
          const lastIdx = state.bars.length - 1;
          const lastTime = state.bars[lastIdx].time;
          time = Math.round(lastTime + (logical - lastIdx) * state.intervalSec);
        } else if (state.bars.length) {
          time = state.bars[state.bars.length - 1].time;
        } else {
          time = Math.floor(Date.now() / 1000);
        }
      }
      return { x, y, time: Number(time), price: roundPrice(price) };
    }

    drawCanvas.addEventListener('pointerdown', (e) => {
      if (state.tool === 'cursor') return;
      e.preventDefault();
      const pt = pointFromEvent(e);
      if (!pt) return;
      if (state.tool === 'hline') {
        state.drawings.push({ type: 'hline', price: pt.price });
        notifyDrawings();
        setTool('cursor');
        return;
      }
      if (!state.pendingPoint) {
        state.pendingPoint = pt;
        state.hoverPoint = pt;
        toolHint.textContent = state.tool === 'trendline'
          ? 'Trendline: tap the second point'
          : 'Zone box: tap the opposite corner';
        scheduleSync();
      } else {
        state.drawings.push({
          type: state.tool,
          p1: { time: state.pendingPoint.time, price: state.pendingPoint.price },
          p2: { time: pt.time, price: pt.price }
        });
        state.pendingPoint = null;
        state.hoverPoint = null;
        notifyDrawings();
        setTool('cursor');
      }
    });

    drawCanvas.addEventListener('pointermove', (e) => {
      if (state.tool === 'cursor' || !state.pendingPoint) return;
      const pt = pointFromEvent(e);
      if (pt) {
        state.hoverPoint = pt;
        scheduleSync();
      }
    });

    function renderDrawings() {
      const ctx = drawCanvas.getContext('2d');
      if (!ctx) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = drawCanvas.width / dpr;
      const h = drawCanvas.height / dpr;
      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const priceAxisW = 68;
      const plotW = Math.max(40, w - priceAxisW);

      const items = state.drawings.slice();
      if (state.pendingPoint && state.hoverPoint) {
        items.push({
          type: state.tool,
          preview: true,
          p1: { time: state.pendingPoint.time, price: state.pendingPoint.price },
          p2: { time: state.hoverPoint.time, price: state.hoverPoint.price }
        });
      }

      for (const d of items) {
        if (d.type === 'hline') {
          const y = candleSeries.priceToCoordinate(d.price);
          if (y === null || !Number.isFinite(y) || y < 0 || y > h) continue;
          ctx.strokeStyle = '#2962ff';
          ctx.lineWidth = 1.6;
          ctx.setLineDash([]);
          ctx.beginPath();
          ctx.moveTo(0, y);
          ctx.lineTo(plotW, y);
          ctx.stroke();
          // Price pill on right edge of plot
          const label = fmtPrice(d.price);
          ctx.font = '600 11px Inter, system-ui, sans-serif';
          const tw = ctx.measureText(label).width + 10;
          const bx = Math.max(4, plotW - tw - 4);
          ctx.fillStyle = '#2962ff';
          ctx.fillRect(bx, y - 9, tw, 18);
          ctx.fillStyle = '#ffffff';
          ctx.fillText(label, bx + 5, y + 4);
        } else if (d.type === 'trendline' && d.p1 && d.p2) {
          const x1 = timeToX(d.p1.time);
          const y1 = candleSeries.priceToCoordinate(d.p1.price);
          const x2 = timeToX(d.p2.time);
          const y2 = candleSeries.priceToCoordinate(d.p2.price);
          if (x1 === null || y1 === null || x2 === null || y2 === null) continue;
          ctx.strokeStyle = d.preview ? 'rgba(41, 98, 255, 0.75)' : '#2962ff';
          ctx.lineWidth = 2;
          ctx.setLineDash(d.preview ? [5, 4] : []);
          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.fillStyle = '#2962ff';
          for (const [cx, cy] of [[x1, y1], [x2, y2]]) {
            ctx.beginPath();
            ctx.arc(cx, cy, 3.5, 0, Math.PI * 2);
            ctx.fill();
          }
        } else if (d.type === 'zone' && d.p1 && d.p2) {
          const x1 = timeToX(d.p1.time);
          const y1 = candleSeries.priceToCoordinate(d.p1.price);
          const x2 = timeToX(d.p2.time);
          const y2 = candleSeries.priceToCoordinate(d.p2.price);
          if (x1 === null || y1 === null || x2 === null || y2 === null) continue;
          const rx = Math.min(x1, x2);
          const ry = Math.min(y1, y2);
          const rw = Math.abs(x2 - x1);
          const rh = Math.abs(y2 - y1);
          ctx.fillStyle = 'rgba(41, 98, 255, 0.16)';
          ctx.fillRect(rx, ry, rw, rh);
          ctx.strokeStyle = '#2962ff';
          ctx.lineWidth = 1.4;
          ctx.setLineDash(d.preview ? [4, 4] : []);
          ctx.strokeRect(rx, ry, rw, rh);
          ctx.setLineDash([]);
        }
      }
      ctx.restore();
    }

    // ---------- On-Chart Entry + Draggable TP / SL Bars ----------
    function projectedPnl(pos, levelPrice) {
      const sign = pos.direction === 'Long' ? 1 : -1;
      return (levelPrice - pos.entry) * sign * pos.size * pos.multiplier;
    }

    function clampDragPrice(pos, kind, rawPrice) {
      const live = Number.isFinite(state.lastPrice) ? state.lastPrice : pos.entry;
      const tick = Math.max(Math.pow(10, -state.digits), live * 0.00025);
      let p = rawPrice;
      if (pos.direction === 'Long') {
        if (kind === 'tp') p = Math.max(live + tick, rawPrice);
        else p = Math.min(live - tick, rawPrice);
      } else {
        if (kind === 'tp') p = Math.min(live - tick, rawPrice);
        else p = Math.max(live + tick, rawPrice);
      }
      return roundPrice(Math.max(tick, p));
    }

    function makeClearLevelBtn(pos, kind, tagNum) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'lwc-level-clear lwc-level-clear-' + kind;
      b.dataset.clearLevel = kind;
      b.dataset.posId = pos.id;
      const name = kind === 'tp' ? 'Take Profit' : 'Stop Loss';
      b.title = 'Remove ' + name + ' for ' + tagNum + ' (run with no ' + (kind === 'tp' ? 'TP' : 'SL') + ')';
      b.setAttribute('aria-label', 'Remove ' + name + ' for position ' + tagNum);
      b.textContent = '×';
      b.addEventListener('pointerdown', e => e.stopPropagation());
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        if (typeof callbacks.onClearLevel === 'function') callbacks.onClearLevel({ positionId: pos.id, kind });
      });
      return b;
    }

    function renderOrdersOverlay() {
      const rect = stage.getBoundingClientRect();
      const plotH = Math.max(0, rect.height - 28); // leave bottom time axis clear
      ordersOverlay.style.height = plotH + 'px';

      const frag = document.createDocumentFragment();

      // 1. Selected AI Signal Preview lines (dashed, non-interactive)
      const sig = state.selectedSignal;
      if (sig && sig.plan) {
        const previewLevels = [
          { key: 'sig-entry', label: 'SIGNAL ' + sig.direction.toUpperCase() + ' ENTRY', price: sig.entryReference, cls: 'lwc-sig-entry' },
          { key: 'sig-tp', label: 'SIGNAL TP', price: sig.plan.target, cls: 'lwc-sig-tp' },
          { key: 'sig-sl', label: 'SIGNAL SL', price: sig.plan.stop, cls: 'lwc-sig-sl' }
        ];
        for (const lv of previewLevels) {
          if (!Number.isFinite(lv.price)) continue;
          const y = candleSeries.priceToCoordinate(lv.price);
          if (y === null || !Number.isFinite(y) || y < 2 || y > plotH - 2) continue;
          const row = document.createElement('div');
          row.className = 'lwc-order-row lwc-sig-row ' + lv.cls;
          row.style.top = y + 'px';
          const line = document.createElement('div');
          line.className = 'lwc-order-line';
          const tag = document.createElement('span');
          tag.className = 'lwc-sig-tag';
          tag.textContent = lv.label + ' ' + fmtPrice(lv.price);
          row.append(line, tag);
          frag.appendChild(row);
        }
      }

      // 2. Live Open Positions for the current symbol
      const positions = state.openPositions.filter(p => p.symbol === state.symbol);
      for (let i = 0; i < positions.length; i++) {
        const pos = positions[i];
        const tagNum = '#' + (pos.num || (i + 1));
        const isLong = pos.direction === 'Long';
        const notional = Number.isFinite(pos.notional) ? pos.notional : (pos.size * pos.entry * pos.multiplier);
        const livePnl = Number.isFinite(pos.unrealizedPnl)
          ? pos.unrealizedPnl
          : (Number.isFinite(state.lastPrice) ? projectedPnl(pos, state.lastPrice) : 0);
        const livePct = notional > 0 ? (livePnl / notional) * 100 : 0;
        const pnlSign = livePnl > 0 ? 'pos' : livePnl < 0 ? 'neg' : 'flat';

        // Entry Position Bar
        const yEntry = candleSeries.priceToCoordinate(pos.entry);
        if (yEntry !== null && Number.isFinite(yEntry) && yEntry >= -16 && yEntry <= plotH + 16) {
          const clampedY = Math.max(14, Math.min(plotH - 14, yEntry));
          const row = document.createElement('div');
          row.className = 'lwc-order-row lwc-entry-row ' + (isLong ? 'is-long' : 'is-short');
          row.dataset.posId = pos.id;
          row.style.top = clampedY + 'px';

          const line = document.createElement('div');
          line.className = 'lwc-order-line';

          const pill = document.createElement('div');
          pill.className = 'lwc-entry-pill';
          // Slight horizontal stagger when multiple positions share a close entry price
          if (i > 0) pill.style.marginLeft = Math.min(i * 10, 36) + 'px';

          const sideEl = document.createElement('span');
          sideEl.className = 'lwc-side-tag';
          sideEl.textContent = tagNum + ' ' + (isLong ? 'LONG' : 'SHORT') + ' ' + fmtMoney(notional);

          const pxEl = document.createElement('span');
          pxEl.className = 'lwc-entry-px';
          pxEl.textContent = '@ ' + fmtPrice(pos.entry);

          const pnlEl = document.createElement('span');
          pnlEl.className = 'lwc-entry-pnl';
          pnlEl.dataset.sign = pnlSign;
          pnlEl.textContent = fmtMoneySigned(livePnl) + ' (' + (livePct >= 0 ? '+' : '') + livePct.toFixed(2) + '%)';

          const closeBtn = document.createElement('button');
          closeBtn.type = 'button';
          closeBtn.className = 'lwc-entry-close';
          closeBtn.dataset.closePos = pos.id;
          closeBtn.title = 'Close ' + tagNum + ' ' + pos.direction + ' position';
          closeBtn.setAttribute('aria-label', 'Close position ' + tagNum);
          closeBtn.textContent = '×';
          closeBtn.addEventListener('pointerdown', e => e.stopPropagation());
          closeBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (typeof callbacks.onClosePosition === 'function') callbacks.onClosePosition(pos.id);
          });

          pill.append(sideEl, pxEl, pnlEl, closeBtn);
          row.append(line, pill);
          frag.appendChild(row);
        }

        // Draggable TP Bar
        const activeTp = (state.drag && state.drag.posId === pos.id && state.drag.kind === 'tp')
          ? state.drag.price
          : pos.target;
        const yTp = Number.isFinite(activeTp) ? candleSeries.priceToCoordinate(activeTp) : null;
        if (yTp !== null && Number.isFinite(yTp)) {
          const clampedY = Math.max(18, Math.min(plotH - 18, yTp));
          const tpPnl = projectedPnl(pos, activeTp);
          const row = document.createElement('div');
          row.className = 'lwc-order-row lwc-tp-row' + (state.drag && state.drag.posId === pos.id && state.drag.kind === 'tp' ? ' is-dragging' : '');
          row.dataset.posId = pos.id;
          row.dataset.levelKind = 'tp';
          row.style.top = clampedY + 'px';

          const line = document.createElement('div');
          line.className = 'lwc-order-line';

          const handle = document.createElement('div');
          handle.className = 'lwc-drag-handle lwc-tp-handle';
          handle.dataset.handle = 'tp';
          handle.dataset.posId = pos.id;
          handle.setAttribute('role', 'slider');
          handle.setAttribute('aria-label', 'Drag Take Profit for position ' + tagNum);
          handle.setAttribute('aria-valuenow', String(activeTp));
          handle.title = 'Drag up or down to move Take Profit';
          handle.textContent = '⇅ TP ' + tagNum + '  ' + fmtPrice(activeTp) + '  (' + fmtMoneySigned(tpPnl) + ')';
          handle.addEventListener('pointerdown', (e) => startDrag(e, pos, 'tp'));
          const tpClear = makeClearLevelBtn(pos, 'tp', tagNum);

          row.append(line, handle, tpClear);
          frag.appendChild(row);
        }

        // Draggable SL Bar
        const activeSl = (state.drag && state.drag.posId === pos.id && state.drag.kind === 'sl')
          ? state.drag.price
          : pos.stop;
        const ySl = Number.isFinite(activeSl) ? candleSeries.priceToCoordinate(activeSl) : null;
        if (ySl !== null && Number.isFinite(ySl)) {
          const clampedY = Math.max(18, Math.min(plotH - 18, ySl));
          const slPnl = projectedPnl(pos, activeSl);
          const row = document.createElement('div');
          row.className = 'lwc-order-row lwc-sl-row' + (state.drag && state.drag.posId === pos.id && state.drag.kind === 'sl' ? ' is-dragging' : '');
          row.dataset.posId = pos.id;
          row.dataset.levelKind = 'sl';
          row.style.top = clampedY + 'px';

          const line = document.createElement('div');
          line.className = 'lwc-order-line';

          const handle = document.createElement('div');
          handle.className = 'lwc-drag-handle lwc-sl-handle';
          handle.dataset.handle = 'sl';
          handle.dataset.posId = pos.id;
          handle.setAttribute('role', 'slider');
          handle.setAttribute('aria-label', 'Drag Stop Loss for position ' + tagNum);
          handle.setAttribute('aria-valuenow', String(activeSl));
          handle.title = 'Drag up or down to move Stop Loss';
          handle.textContent = '⇅ SL ' + tagNum + '  ' + fmtPrice(activeSl) + '  (' + fmtMoneySigned(slPnl) + ')';
          handle.addEventListener('pointerdown', (e) => startDrag(e, pos, 'sl'));
          const slClear = makeClearLevelBtn(pos, 'sl', tagNum);

          row.append(line, handle, slClear);
          frag.appendChild(row);
        }
      }

      ordersOverlay.replaceChildren(frag);
    }

    function startDrag(e, pos, kind) {
      e.preventDefault();
      e.stopPropagation();
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch (_) { /* synthetic event fallback */ }
      chart.applyOptions({
        handleScroll: { mouseWheel: false, pressedMouseMove: false, horzTouchDrag: false, vertTouchDrag: false },
        handleScale: { axisPressedMouseMove: false, mouseWheel: false, pinch: false }
      });
      state.drag = {
        posId: pos.id,
        kind,
        pos,
        price: kind === 'tp' ? pos.target : pos.stop,
        lastCommitMs: 0
      };
      renderOrdersOverlay();
    }

    function onWindowPointerMove(e) {
      if (!state.drag) return;
      e.preventDefault();
      const rect = stage.getBoundingClientRect();
      const plotH = Math.max(40, rect.height - 28);
      const localY = Math.max(10, Math.min(plotH - 10, e.clientY - rect.top));
      const rawPrice = candleSeries.coordinateToPrice(localY);
      if (rawPrice === null || !Number.isFinite(rawPrice)) return;
      const clamped = clampDragPrice(state.drag.pos, state.drag.kind, rawPrice);
      state.drag.price = clamped;
      const now = performance.now();
      if (now - state.drag.lastCommitMs >= 50 && typeof callbacks.onUpdateLevels === 'function') {
        state.drag.lastCommitMs = now;
        const payload = { positionId: state.drag.posId };
        if (state.drag.kind === 'tp') payload.target = clamped;
        else payload.stop = clamped;
        callbacks.onUpdateLevels(payload);
      }
      renderOrdersOverlay();
    }

    function onWindowPointerUp() {
      if (!state.drag) return;
      const d = state.drag;
      state.drag = null;
      chart.applyOptions({
        handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
        handleScale: { axisPressedMouseMove: true, mouseWheel: true, pinch: true }
      });
      if (typeof callbacks.onUpdateLevels === 'function') {
        const payload = { positionId: d.posId };
        if (d.kind === 'tp') payload.target = d.price;
        else payload.stop = d.price;
        callbacks.onUpdateLevels(payload);
      }
      scheduleSync();
    }

    window.addEventListener('pointermove', onWindowPointerMove, { passive: false });
    window.addEventListener('pointerup', onWindowPointerUp);
    window.addEventListener('pointercancel', onWindowPointerUp);

    // Keep drawings & order bars synced on pan/zoom/price-axis drag
    chart.timeScale().subscribeVisibleLogicalRangeChange(scheduleSync);
    chart.timeScale().subscribeVisibleTimeRangeChange(scheduleSync);
    chartDiv.addEventListener('pointermove', (e) => {
      if (e.buttons) scheduleSync();
    });
    chartDiv.addEventListener('wheel', scheduleSync, { passive: true });

    // ---------- Public API ----------
    function setSymbol({ symbol, digits, timeframe }) {
      const changed = symbol !== state.symbol;
      state.symbol = symbol || state.symbol;
      state.digits = Number.isFinite(digits) ? digits : 2;
      state.timeframe = timeframe || state.timeframe;
      state.intervalSec = tfToSec(state.timeframe);
      candleSeries.applyOptions({
        priceFormat: {
          type: 'price',
          precision: state.digits,
          minMove: Math.pow(10, -state.digits)
        }
      });
      if (changed) {
        state.pendingPoint = null;
        state.hoverPoint = null;
        state.hasFitted = false;
      }
      scheduleSync();
    }

    function setData({ bars, lastPrice, openPositions, selectedSignal }) {
      state.lastPrice = Number.isFinite(lastPrice) ? lastPrice : state.lastPrice;
      state.openPositions = Array.isArray(openPositions) ? openPositions : [];
      state.selectedSignal = selectedSignal || null;

      if (Array.isArray(bars) && bars.length) {
        const byTime = new Map();
        for (const b of bars) {
          const ms = Date.parse(b.timestampUtc);
          if (!Number.isFinite(ms)) continue;
          const t = Math.floor(ms / 1000);
          byTime.set(t, {
            time: t,
            open: b.open,
            high: b.high,
            low: b.low,
            close: b.close,
            volume: Number.isFinite(b.volume) ? b.volume : 0
          });
        }
        const sorted = Array.from(byTime.values()).sort((a, b) => a.time - b.time);
        const prev = state.bars;
        const prevLast = prev.length ? prev[prev.length - 1] : null;
        const nextLast = sorted.length ? sorted[sorted.length - 1] : null;
        const canIncremental = prev.length > 0 && sorted.length >= prev.length && sorted.length - prev.length <= 2 &&
          prev[0].time === sorted[0].time && prevLast && nextLast && nextLast.time >= prevLast.time;
        state.bars = sorted;
        if (canIncremental) {
          const startIdx = Math.max(0, prev.length - 1);
          for (let i = startIdx; i < sorted.length; i++) {
            const b = sorted[i];
            candleSeries.update({ time: b.time, open: b.open, high: b.high, low: b.low, close: b.close });
            volumeSeries.update({
              time: b.time,
              value: b.volume,
              color: b.close >= b.open ? 'rgba(38, 166, 154, 0.34)' : 'rgba(239, 83, 80, 0.34)'
            });
          }
        } else {
          candleSeries.setData(sorted.map(b => ({ time: b.time, open: b.open, high: b.high, low: b.low, close: b.close })));
          volumeSeries.setData(sorted.map(b => ({
            time: b.time,
            value: b.volume,
            color: b.close >= b.open ? 'rgba(38, 166, 154, 0.34)' : 'rgba(239, 83, 80, 0.34)'
          })));
          if (!state.hasFitted && sorted.length > 2) {
            chart.timeScale().fitContent();
            state.hasFitted = true;
          }
        }
      }
      scheduleSync();
    }

    function destroy() {
      if (state.rafId !== null) cancelAnimationFrame(state.rafId);
      if (ro) ro.disconnect();
      window.removeEventListener('pointermove', onWindowPointerMove);
      window.removeEventListener('pointerup', onWindowPointerUp);
      window.removeEventListener('pointercancel', onWindowPointerUp);
      chart.remove();
    }

    syncSizes();

    return {
      setSymbol,
      setData,
      setTool,
      undoDrawing,
      clearDrawings,
      getDrawings: () => state.drawings.slice(),
      setDrawings,
      resize: syncSizes,
      destroy
    };
  }

  return { create, TOOLS };
})();
if (typeof module !== 'undefined') module.exports = Tr001InteractiveChart;
if (typeof globalThis !== 'undefined') globalThis.Tr001InteractiveChart = Tr001InteractiveChart;
