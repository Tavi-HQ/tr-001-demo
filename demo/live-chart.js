'use strict';
/**
 * TR-001 · live-chart.js (Tavi) — Milestone 2
 * Zero-dependency high-DPI canvas candlestick chart for the live paper demo.
 * Draws candles, EMA 9/21/50, FVG zones, swing liquidity levels, live price line,
 * selected signal / open paper position entry-stop-target overlays and a hover crosshair.
 * Supports zoom (wheel / buttons), pan (drag) and auto-follow of the latest candle.
 * Pure rendering: never places orders. CommonJS + browser global (globalThis.Tr001LiveChart).
 */
const Tr001LiveChart = (() => {
  const COLORS = {
    bg: '#101017', grid: '#2c2a35', text: '#c7bccb', up: '#7acbb4', down: '#e89090',
    ema9: '#f4c693', ema21: '#76d8c3', ema50: '#a892c6',
    fvgBull: 'rgba(122,203,180,0.16)', fvgBear: 'rgba(232,144,144,0.16)',
    fvgBullEdge: 'rgba(122,203,180,0.55)', fvgBearEdge: 'rgba(232,144,144,0.55)',
    liquidity: '#93a6c3', entry: '#f8a9e2', stop: '#f1a1a1', target: '#86e2b9', price: '#ffe0c0', cross: '#8d8494'
  };

  function createChart(canvas, opts = {}) {
    const state = {
      bars: [], indicators: null, fvgZones: [], liquidityLevels: null,
      overlay: null, digits: 2, visible: 90, offset: 0, hover: null, drag: null,
      symbol: '', timeframe: '', lastLayout: null
    };
    const ctx = canvas.getContext('2d');

    function resize() {
      const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
      const rect = canvas.getBoundingClientRect();
      const w = Math.max(280, Math.floor(rect.width || canvas.clientWidth || 600));
      const h = Math.max(220, Math.floor(rect.height || canvas.clientHeight || 360));
      if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
        canvas.width = Math.floor(w * dpr); canvas.height = Math.floor(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      return { w, h };
    }

    const fmt = p => (p === null || p === undefined || !Number.isFinite(p)) ? '—' : p.toFixed(state.digits);

    function layout() {
      const { w, h } = resize();
      const right = w - 78, top = 14, bottom = h - 26;
      const n = state.bars.length;
      const visible = Math.max(15, Math.min(state.visible, Math.max(15, n)));
      const maxOffset = Math.max(0, n - visible);
      state.offset = Math.max(0, Math.min(state.offset, maxOffset));
      const end = n - state.offset;
      const start = Math.max(0, end - visible);
      return { w, h, right, top, bottom, start, end, visible, step: (right - 10) / visible };
    }

    function draw() {
      const L = layout();
      state.lastLayout = L;
      const { w, h, right, top, bottom, start, end, step } = L;
      ctx.fillStyle = COLORS.bg; ctx.fillRect(0, 0, w, h);
      const bars = state.bars;
      if (!bars.length) {
        ctx.fillStyle = COLORS.text; ctx.font = '13px system-ui';
        ctx.fillText('Waiting for market data…', 16, h / 2);
        return;
      }
      const view = bars.slice(start, end);
      let min = Infinity, max = -Infinity;
      for (const b of view) { min = Math.min(min, b.low); max = Math.max(max, b.high); }
      const ov = state.overlay;
      if (ov) for (const p of [ov.entry, ov.stop, ov.target]) if (Number.isFinite(p)) { min = Math.min(min, p); max = Math.max(max, p); }
      const pad = (max - min) * 0.08 || Math.abs(max) * 0.001 || 1;
      min -= pad; max += pad;
      const y = p => bottom - (p - min) / (max - min) * (bottom - top);
      const x = i => 10 + (i - start + 0.5) * step;

      ctx.font = '11px system-ui'; ctx.lineWidth = 1;
      for (let r = 0; r <= 4; r++) {
        const p = min + (max - min) * r / 4, yy = y(p);
        ctx.strokeStyle = COLORS.grid; ctx.beginPath(); ctx.moveTo(8, yy); ctx.lineTo(right, yy); ctx.stroke();
        ctx.fillStyle = COLORS.text; ctx.fillText(fmt(p), right + 6, yy + 4);
      }
      const labelEvery = Math.max(1, Math.round(view.length / 6));
      for (let i = start; i < end; i += labelEvery) {
        const t = bars[i].timestampUtc || bars[i].timestamp;
        if (!t) continue;
        ctx.fillStyle = COLORS.text;
        const d = new Date(t);
        ctx.fillText(String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0'), x(i) - 14, h - 8);
      }

      for (const z of state.fvgZones || []) {
        if (z.formedAt < start - 5 && z.mitigated) continue;
        const x1 = Math.max(8, x(Math.max(z.formedAt - 2, start)) - step / 2);
        const x2 = z.mitigated && z.mitigatedAt !== null ? Math.min(right, x(z.mitigatedAt) + step / 2) : right;
        if (x2 <= x1) continue;
        const yt = y(z.upper), yb = y(z.lower);
        ctx.fillStyle = z.type === 'bullish' ? COLORS.fvgBull : COLORS.fvgBear;
        ctx.fillRect(x1, yt, x2 - x1, Math.max(1, yb - yt));
        ctx.strokeStyle = z.type === 'bullish' ? COLORS.fvgBullEdge : COLORS.fvgBearEdge;
        ctx.setLineDash(z.mitigated ? [2, 3] : []);
        ctx.strokeRect(x1, yt, x2 - x1, Math.max(1, yb - yt));
        ctx.setLineDash([]);
      }

      const ll = state.liquidityLevels;
      if (ll) {
        ctx.setLineDash([3, 5]); ctx.strokeStyle = COLORS.liquidity;
        for (const [p, label] of [[ll.swingHigh, 'BSL'], [ll.swingLow, 'SSL']]) {
          if (!Number.isFinite(p) || p < min || p > max) continue;
          ctx.beginPath(); ctx.moveTo(8, y(p)); ctx.lineTo(right, y(p)); ctx.stroke();
          ctx.fillStyle = COLORS.liquidity; ctx.fillText(label + ' ' + fmt(p), 12, y(p) - 3);
        }
        ctx.setLineDash([]);
      }

      const body = Math.max(1, Math.min(18, step * 0.62));
      for (let i = start; i < end; i++) {
        const b = bars[i], up = b.close >= b.open, color = up ? COLORS.up : COLORS.down;
        ctx.strokeStyle = color; ctx.beginPath(); ctx.moveTo(x(i), y(b.high)); ctx.lineTo(x(i), y(b.low)); ctx.stroke();
        ctx.fillStyle = color;
        ctx.fillRect(x(i) - body / 2, y(Math.max(b.open, b.close)), body, Math.max(1.5, Math.abs(y(b.open) - y(b.close))));
      }

      const ind = state.indicators;
      if (ind) {
        for (const [key, color] of [['ema50', COLORS.ema50], ['ema21', COLORS.ema21], ['ema9', COLORS.ema9]]) {
          const series = ind[key]; if (!series) continue;
          ctx.strokeStyle = color; ctx.lineWidth = 1.4; ctx.beginPath();
          let started = false;
          for (let i = start; i < end; i++) {
            const v = series[i]; if (v === null || v === undefined) continue;
            if (!started) { ctx.moveTo(x(i), y(v)); started = true; } else ctx.lineTo(x(i), y(v));
          }
          ctx.stroke(); ctx.lineWidth = 1;
        }
      }

      if (ov) {
        for (const [p, color, label] of [[ov.entry, COLORS.entry, 'Entry'], [ov.stop, COLORS.stop, 'Stop'], [ov.target, COLORS.target, 'Target']]) {
          if (!Number.isFinite(p)) continue;
          ctx.strokeStyle = color; ctx.lineWidth = 1.5; ctx.setLineDash([6, 4]);
          ctx.beginPath(); ctx.moveTo(8, y(p)); ctx.lineTo(right, y(p)); ctx.stroke();
          ctx.setLineDash([]); ctx.lineWidth = 1;
          ctx.fillStyle = color; ctx.fillText(label + ' ' + fmt(p), right - 110, y(p) - 4);
        }
        if (Number.isInteger(ov.barIndex) && ov.barIndex >= start && ov.barIndex < end) {
          ctx.fillStyle = COLORS.entry;
          const b = bars[ov.barIndex];
          const yy = ov.direction === 'Short' ? y(b.high) - 8 : y(b.low) + 12;
          ctx.beginPath(); ctx.arc(x(ov.barIndex), yy, 4, 0, Math.PI * 2); ctx.fill();
        }
      }

      const last = bars[bars.length - 1];
      if (state.offset === 0 && last) {
        const yy = y(last.close);
        ctx.strokeStyle = COLORS.price; ctx.setLineDash([2, 3]);
        ctx.beginPath(); ctx.moveTo(8, yy); ctx.lineTo(right, yy); ctx.stroke(); ctx.setLineDash([]);
        ctx.fillStyle = COLORS.price; ctx.fillRect(right + 2, yy - 8, w - right - 4, 16);
        ctx.fillStyle = '#25190f'; ctx.fillText(fmt(last.close), right + 5, yy + 4);
      }

      if (state.hover) {
        const idx = Math.round((state.hover.x - 10) / step - 0.5) + start;
        if (idx >= start && idx < end) {
          const b = bars[idx];
          ctx.strokeStyle = COLORS.cross; ctx.setLineDash([3, 3]);
          ctx.beginPath(); ctx.moveTo(x(idx), top); ctx.lineTo(x(idx), bottom); ctx.stroke();
          ctx.beginPath(); ctx.moveTo(8, state.hover.y); ctx.lineTo(right, state.hover.y); ctx.stroke();
          ctx.setLineDash([]);
          const t = (b.timestampUtc || '').replace('T', ' ').replace('Z', ' UTC');
          const lines = [state.symbol + ' ' + state.timeframe + '  ' + t,
            'O ' + fmt(b.open) + '  H ' + fmt(b.high), 'L ' + fmt(b.low) + '  C ' + fmt(b.close), 'Vol ' + (Number.isFinite(b.volume) ? b.volume.toFixed(2) : '—')];
          ctx.font = '11px system-ui';
          const bw = Math.max(...lines.map(s => ctx.measureText(s).width)) + 12, bh = lines.length * 14 + 8;
          const bx = state.hover.x + bw + 16 > right ? state.hover.x - bw - 10 : state.hover.x + 10;
          ctx.fillStyle = 'rgba(24,24,32,0.92)'; ctx.fillRect(bx, top + 4, bw, bh);
          ctx.strokeStyle = COLORS.grid; ctx.strokeRect(bx, top + 4, bw, bh);
          lines.forEach((s, k) => { ctx.fillStyle = k === 0 ? COLORS.price : COLORS.text; ctx.fillText(s, bx + 6, top + 19 + k * 14); });
        }
      }
    }

    function setData(data) { Object.assign(state, data); draw(); }

    if (typeof canvas.addEventListener === 'function') {
      canvas.addEventListener('mousemove', e => {
        const r = canvas.getBoundingClientRect();
        if (state.drag) {
          const L = state.lastLayout; if (!L) return;
          state.offset = Math.round(state.drag.offset + (e.clientX - state.drag.x) / L.step);
          draw(); return;
        }
        state.hover = { x: e.clientX - r.left, y: e.clientY - r.top }; draw();
      });
      canvas.addEventListener('mouseleave', () => { state.hover = null; state.drag = null; draw(); });
      canvas.addEventListener('mousedown', e => { state.drag = { x: e.clientX, offset: state.offset }; });
      if (typeof window !== 'undefined') window.addEventListener('mouseup', () => { state.drag = null; });
      canvas.addEventListener('dblclick', () => { state.offset = 0; draw(); });
      canvas.addEventListener('wheel', e => {
        e.preventDefault();
        state.visible = Math.max(15, Math.min(400, Math.round(state.visible * (e.deltaY > 0 ? 1.15 : 0.87))));
        draw();
      }, { passive: false });
      if (typeof window !== 'undefined') window.addEventListener('resize', draw);
    }

    return {
      setData, draw, state,
      zoom(factor) { state.visible = Math.max(15, Math.min(400, Math.round(state.visible * factor))); draw(); },
      follow() { state.offset = 0; draw(); }
    };
  }

  return { createChart, COLORS };
})();
if (typeof module !== 'undefined') module.exports = Tr001LiveChart;
if (typeof globalThis !== 'undefined') globalThis.Tr001LiveChart = Tr001LiveChart;
