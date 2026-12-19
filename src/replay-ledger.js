'use strict';
// Offline single-instrument simulation. No network, credentials or live order transport.
// Supports CommonJS (Node) and browser globals (globalThis.Tr001ReplayLedger).
const Tr001ReplayLedger = (() => {
  const { sizePosition } = typeof require === 'function'
    ? require('./position-sizing.js')
    : globalThis.Tr001PositionSizing;
  const { createRiskTracker } = typeof require === 'function'
    ? require('./risk-drawdown.js')
    : globalThis.Tr001RiskDrawdown;
  const V='tr001-interfaces-v1', round=n=>Number(n.toFixed(8));
  const positive=n=>typeof n==='number'&&Number.isFinite(n)&&n>0;
  const nonnegative=n=>typeof n==='number'&&Number.isFinite(n)&&n>=0;
  function utc(s){
    if(typeof s!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(s))throw Error('Invalid UTC timestamp');
    const n=Date.parse(s);if(!Number.isFinite(n)||new Date(n).toISOString()!==s.replace(/(?<!\.\d{3})Z$/,'.000Z'))throw Error('Invalid UTC timestamp');
    return n;
  }
  const iso=n=>new Date(n).toISOString();
  function validateBars(bars,durationMs){
    if(!Array.isArray(bars)||!bars.length||!Number.isSafeInteger(durationMs)||durationMs<=0)throw Error('bars and positive duration required');
    let last=-Infinity;
    return bars.map(b=>{
      const t=utc(b.timestampUtc);
      if(b.interfaceVersion!==V||t<last+durationMs)throw Error('Overlapping, duplicate or out-of-order bars');
      if(![b.open,b.high,b.low,b.close].every(positive)||b.low>Math.min(b.open,b.close)||b.high<Math.max(b.open,b.close)||b.high<b.low|| (b.volume!==undefined&&!nonnegative(b.volume)))throw Error('Invalid OHLC');
      last=t;return Object.freeze({...b,t,closeTime:iso(t+durationMs)});
    });
  }
  function runReplay({bars,durationMs,evaluate,startingBalance=5000,autoExecute=false,riskFraction,dailyLossLimit,cost,maxNotional,sizeStep,minSize,maxSize,halt=()=>false}){
    const series=validateBars(bars,durationMs);
    if(typeof evaluate!=='function'||!positive(startingBalance)||!positive(riskFraction)||riskFraction>1||!positive(dailyLossLimit)||!positive(maxNotional))throw Error('Explicit risk and exposure configuration required');
    const c=cost||{};
    if(!positive(c.instrumentMultiplier)||![c.slippage,c.commissionPerUnit,c.commissionFlat,c.spread??0].every(nonnegative)||!['price','bps','ticks'].includes(c.slippageMode)||(c.slippageMode==='ticks'&&!positive(c.tickSize)))throw Error('Invalid cost configuration');
    const m=c.instrumentMultiplier,risk=createRiskTracker({startingBalance,dailyLossLimit});
    let pending=null,pos=null,balance=startingBalance,seq=0,halted=false;
    const fills=[],decisions=[],trades=[],marks=[];
    function impact(ref){return (c.slippageMode==='bps'?ref*c.slippage/10000:c.slippageMode==='ticks'?c.slippage*c.tickSize:c.slippage)+(c.spread??0)/2;}
    function fill(ref,kind,reason,t){
      const buy=(pos.direction==='Long')===(kind==='entry');
      const price=ref+(buy?1:-1)*impact(ref);
      if(!positive(price))throw Error('Invalid modeled fill price');
      const f={fillId:String(fills.length+1),orderId:pos.id,timestampUtc:t,kind,direction:pos.direction,side:buy?'buy':'sell',size:pos.size,instrumentMultiplier:m,referencePrice:ref,fillPrice:price,slippageCost:round(Math.abs(price-ref)*pos.size*m),commission:round(c.commissionFlat+c.commissionPerUnit*pos.size),grossPnl:null,realizedPnl:null,reason};
      if(kind==='exit'){
        f.grossPnl=round((ref-pos.entry.referencePrice)*(pos.direction==='Long'?1:-1)*pos.size*m);
        f.realizedPnl=round(f.grossPnl-pos.entry.slippageCost-pos.entry.commission-f.slippageCost-f.commission);
      }
      fills.push(f);return f;
    }
    function close(ref,reason,t){
      const f=fill(ref,'exit',reason,t);balance=round(balance+f.realizedPnl);
      risk.recordClosedTrade(t,f.realizedPnl);trades.push({entry:pos.entry,exit:f});pos=null;
    }
    for(let i=0;i<series.length;i++){
      const b=series[i],t=b.timestampUtc;
      // Halt uses only completed history; never passes current high/low/close.
      halted=halted||Boolean(halt(Object.freeze(series.slice(0,i))));
      if(halted){pending=null;if(pos)close(b.open,'Halt',t);}
      if(pending&&!pos&&!halted){
        const s=pending;pending=null;const long=s.direction==='Long';
        // Reject a gap that invalidates entry bracket; no retroactive fill.
        const bracket=long?s.plan.stop<b.open&&b.open<s.plan.target:s.plan.target<b.open&&b.open<s.plan.stop;
        const gate=risk.canOpenNewEntry(t);
        if(bracket&&gate.allowed){
          const entryPrice=b.open+(long?1:-1)*impact(b.open);
          // Reserve flat fees before sizing, plus per-unit price impact/commissions.
          const available=balance-2*c.commissionFlat/riskFraction;
          const sizingInput={accountEquity:available,riskFraction,entry:b.open,stop:s.plan.stop,direction:s.direction,instrumentMultiplier:m,maxNotional:Math.min(maxNotional,balance)*b.open/Math.max(b.open,entryPrice),costPerUnitReserve:(impact(b.open)+impact(s.plan.stop))*m+2*c.commissionPerUnit};
          if(sizeStep!==undefined)sizingInput.sizeStep=sizeStep;
          if(minSize!==undefined)sizingInput.minSize=minSize;
          if(maxSize!==undefined)sizingInput.maxSize=maxSize;
          const sizing=sizePosition(sizingInput);
          if(sizing.ok&&positive(entryPrice)){
            pos={id:String(++seq),direction:s.direction,size:sizing.size,stop:s.plan.stop,target:s.plan.target};
            pos.entry=fill(b.open,'entry','Signal entry',t);
          }else decisions.push({timestampUtc:t,reason:'SIZE_REJECTED'});
        }else decisions.push({timestampUtc:t,reason:gate.allowed?'ENTRY_GAP_INVALIDATED':gate.reason});
      }
      if(pos){
        const long=pos.direction==='Long',stop=long?b.low<=pos.stop:b.high>=pos.stop,target=long?b.high>=pos.target:b.low<=pos.target;
        const gap=long?b.open<=pos.stop:b.open>=pos.stop;
        const targetGap=long?b.open>=pos.target:b.open<=pos.target;
        if(gap)close(b.open,'Gap through stop',t);
        else if(targetGap)close(pos.target,'Take-profit reached',t);
        else if(stop)close(pos.stop,'Stop-loss triggered',b.closeTime);
        else if(target)close(pos.target,'Take-profit reached',b.closeTime);
      }
      if(i===series.length-1&&pos)close(b.close,'Replay ended',b.closeTime);
      const unrealized=pos?round((b.close-pos.entry.referencePrice)*(pos.direction==='Long'?1:-1)*pos.size*m-pos.entry.slippageCost-pos.entry.commission):0;
      const snap=risk.markToMarket(b.closeTime,unrealized);
      marks.push({timestampUtc:b.closeTime,cash:round(balance-(pos?pos.entry.commission:0)),equity:snap.equity,exposure:pos?round(pos.size*b.close*m):0});
      const s=evaluate(Object.freeze(series.slice(0,i+1)));
      if(s){
        decisions.push({timestampUtc:b.closeTime,signal:s});
        if(!halted&&autoExecute&&!pos&&i+1<series.length&&s.interfaceVersion===V&&s.signalTimestampUtc===b.closeTime&&s.autoExecuteEnabled===true&&s.decision==='Auto paper order'&&Number.isInteger(s.threshold)&&s.threshold>=50&&s.threshold<=85&&Number.isFinite(s.score)&&s.score>=s.threshold&&s.score<=85&&['Long','Short'].includes(s.direction)&&positive(s.plan?.stop)&&positive(s.plan?.target))pending={...s,plan:{...s.plan}};
      }
    }
    return {startingBalance,endingBalance:balance,fills,trades,decisions,marks,drawdown:risk.snapshot(),dailyRisk:risk.dailyRiskState(),mode:'OFFLINE_SIMULATION'};
  }
  return {validateBars,runReplay,V};
})();
if(typeof module!=='undefined')module.exports=Tr001ReplayLedger;
if(typeof globalThis!=='undefined')globalThis.Tr001ReplayLedger=Tr001ReplayLedger;
