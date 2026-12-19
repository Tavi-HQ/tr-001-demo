'use strict';
/**
 * TR-001 · offline-replay-ui.js
 *
 * Browser UI controller for the "$5,000 Offline Multi-Bar Replay & Risk Ledger"
 * panel inside projects/tr-001/demo/index.html.
 * Wires Tr001FvgAdapter + Tr001ReplayLedger + Tr001OfflineSample + Tr001Threshold
 * with zero external dependencies and zero live market or broker connections.
 */
(() => {
  if (typeof document === 'undefined') return;
  const $ = id => document.getElementById(id);
  const form = $('replay-config-form');
  if (!form) return;

  const fmtMoney = n => (n < 0 ? '-$' : '$') + Math.abs(n).toFixed(2);
  const fmtPct = n => n.toFixed(2) + '%';

  function cell(text) {
    const td = document.createElement('td');
    td.textContent = text;
    return td;
  }

  function runDemoReplay(event) {
    if (event) event.preventDefault();
    const status = $('replay-status');
    try {
      const startingBalance = Number($('replay-balance').value);
      const riskFraction = Number($('replay-risk-pct').value) / 100;
      const dailyLossLimit = Number($('replay-daily-limit').value);
      const rawThreshold = Number($('replay-threshold').value);
      const slippage = Number($('replay-slippage').value);
      const commissionPerUnit = Number($('replay-comm-unit').value);
      const commissionFlat = Number($('replay-comm-flat').value);
      const requestedAuto = Boolean($('replay-auto').checked);

      const evaluator = globalThis.Tr001FvgAdapter.createFvgEvaluator({
        engine: globalThis.Trading,
        threshold: rawThreshold,
        autoExecute: requestedAuto,
        scale: 1,
        digits: 2
      });

      // Reflect safe normalized threshold & opt-in flag back into the UI controls
      $('replay-threshold').value = String(evaluator.policy.threshold);
      $('replay-auto').checked = evaluator.policy.autoExecute;

      const sample = globalThis.Tr001OfflineSample;
      const result = globalThis.Tr001ReplayLedger.runReplay({
        bars: sample.BARS,
        durationMs: sample.DURATION_MS,
        evaluate: evaluator,
        startingBalance,
        autoExecute: evaluator.policy.autoExecute,
        riskFraction,
        dailyLossLimit,
        maxNotional: startingBalance,
        cost: {
          instrumentMultiplier: 1,
          slippage,
          slippageMode: 'price',
          commissionPerUnit,
          commissionFlat,
          spread: 0
        }
      });

      const netPnl = result.endingBalance - result.startingBalance;
      const dd = result.drawdown;
      const locks = result.dailyRisk.lockEvents.length;

      $('m-ending').textContent = fmtMoney(result.endingBalance);
      $('m-net-pnl').textContent = (netPnl >= 0 ? '+' : '') + fmtMoney(netPnl);
      $('m-closed-dd').textContent = fmtMoney(dd.maxClosedTradeDrawdown) + ' (' + fmtPct(dd.maxClosedTradeDrawdownPct) + ')';
      $('m-mtm-dd').textContent = fmtMoney(dd.maxMarkedToMarketDrawdown) + ' (' + fmtPct(dd.maxMarkedToMarketDrawdownPct) + ')';
      $('m-trades').textContent = result.trades.length + ' trades / ' + result.fills.length + ' fills';
      $('m-locks').textContent = String(locks) + (result.dailyRisk.dailyLossLocked ? ' (Locked)' : ' (Reset/Open)');

      const fillsBody = $('replay-fills-body');
      fillsBody.replaceChildren(...result.fills.map(f => {
        const tr = document.createElement('tr');
        const totalCost = f.slippageCost + f.commission;
        tr.append(
          cell(f.fillId),
          cell(f.timestampUtc),
          cell(f.kind),
          cell(f.direction),
          cell(String(f.size)),
          cell(f.referencePrice.toFixed(2)),
          cell(f.fillPrice.toFixed(2)),
          cell(fmtMoney(totalCost)),
          cell(f.realizedPnl === null ? '—' : (f.realizedPnl >= 0 ? '+' : '') + fmtMoney(f.realizedPnl)),
          cell(f.reason)
        );
        return tr;
      }));

      const decBody = $('replay-decisions-body');
      decBody.replaceChildren(...result.decisions.map(d => {
        const tr = document.createElement('tr');
        if (d.signal) {
          const s = d.signal;
          tr.append(
            cell(d.timestampUtc),
            cell(s.decision),
            cell(s.score + ' / ' + s.threshold),
            cell(s.direction || '—'),
            cell(s.plan ? (s.plan.stop + ' / ' + s.plan.target) : '—')
          );
        } else {
          tr.append(
            cell(d.timestampUtc),
            cell(d.reason || 'Gate'),
            cell('—'),
            cell('—'),
            cell('—')
          );
        }
        return tr;
      }));

      $('replay-metrics').hidden = false;
      $('replay-tables').hidden = false;
      status.textContent = evaluator.policy.requiresUserReview
        ? 'Legacy threshold > 85 was clamped to 85 and automation disabled for review. ' + result.marks.length + ' synthetic bars replayed.'
        : 'Replayed ' + result.marks.length + ' synthetic bars (' + result.mode + '). ' +
          (evaluator.policy.autoExecute ? 'Opt-in auto paper orders enabled.' : 'Automation OFF (review-only mode; 0 fills).');
    } catch (err) {
      status.textContent = 'Replay error: ' + (err && err.message ? err.message : String(err));
    }
  }

  form.addEventListener('submit', runDemoReplay);
})();
