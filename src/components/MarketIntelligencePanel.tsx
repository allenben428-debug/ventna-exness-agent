import React from 'react';
import type {
  DecisionEngineOutput,
  ExecutionGateResult,
  ExecutionMetricsSummary,
  GateStatusLabel,
  MarketFeaturesSnapshot,
  SignalHistoryRecord,
} from '../types.ts';

interface Props {
  features: MarketFeaturesSnapshot | null;
  decision: DecisionEngineOutput | null;
  gate: ExecutionGateResult | null;
  signalHistory: SignalHistoryRecord[];
  metrics?: ExecutionMetricsSummary | null;
  digits?: number;
}

function gateTone(label?: GateStatusLabel): string {
  switch (label) {
    case 'EXECUTION AUTHORIZED':
    case 'MOMENTUM CONFIRMED':
      return 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300';
    case 'TREND CONFIRMED':
      return 'border-sky-500/40 bg-sky-500/15 text-sky-300';
    case 'WAITING FOR TICK CONFIRMATION':
      return 'border-amber-500/40 bg-amber-500/15 text-amber-300';
    case 'SPREAD TOO HIGH':
    case 'SIGNAL REJECTED':
      return 'border-rose-500/40 bg-rose-500/15 text-rose-300';
    case 'RANGE MARKET':
    default:
      return 'border-slate-700 bg-slate-800/80 text-slate-300';
  }
}

function candleLabel(type?: string): string {
  if (!type) return 'NEUTRAL';
  return type.replace(/_/g, ' ').toUpperCase();
}

function candleTone(type?: string): string {
  if (type === 'bullish_impulse' || type === 'bullish_rejection') return 'text-emerald-400';
  if (type === 'bearish_impulse' || type === 'bearish_rejection') return 'text-rose-400';
  if (type === 'doji_indecision') return 'text-amber-400';
  return 'text-slate-300';
}

function accelTone(cond?: string): string {
  if (!cond) return 'text-slate-300';
  if (cond.includes('BULLISH_BUILDING')) return 'text-emerald-400';
  if (cond.includes('BEARISH_BUILDING')) return 'text-rose-400';
  if (cond.includes('REVERSAL') || cond.includes('UNSTABLE')) return 'text-amber-400';
  if (cond.includes('STALLING')) return 'text-slate-300';
  return 'text-slate-400';
}

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString('en-US', {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return '—';
  }
}

export const MarketIntelligencePanel: React.FC<Props> = ({
  features,
  decision,
  gate,
  signalHistory,
  metrics,
  digits = 3,
}) => {
  const f = features;
  const statusLabel: GateStatusLabel = gate?.statusLabel ?? 'WAITING FOR TICK CONFIRMATION';
  const buyPct = Math.round(f?.signal_alignment.buyScore ?? 0);
  const sellPct = Math.round(f?.signal_alignment.sellScore ?? 0);
  const bullTickPct = Math.round((f?.tick_momentum.bullishTickRatio ?? 0) * 100);
  const bearTickPct = Math.round((f?.tick_momentum.bearishTickRatio ?? 0) * 100);

  return (
    <section className="bg-[#111827] border border-slate-800 rounded-lg p-4 sm:p-5 flex flex-col gap-5">
      {/* Header & Gate Verdict */}
      <div className="flex flex-wrap items-start justify-between gap-4 pb-4 border-b border-slate-800">
        <div>
          <h2 className="text-base font-semibold text-slate-100">
            Market Microstructure &amp; Deterministic Execution Gate
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Precomputed candle action, EMA 9/21/50 regime, tick velocity &amp; hard safety authorization
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 text-xs">
          <span className={`px-2.5 py-1 rounded border font-mono font-semibold ${gateTone(statusLabel)}`}>
            {statusLabel}
          </span>
          {decision && (
            <span className="px-2.5 py-1 rounded border border-slate-700 bg-[#090D16] font-mono text-slate-200 tabular-nums">
              Decision:{' '}
              <strong
                className={
                  decision.action === 'BUY'
                    ? 'text-emerald-400'
                    : decision.action === 'SELL'
                    ? 'text-rose-400'
                    : 'text-slate-300'
                }
              >
                {decision.action}
              </strong>{' '}
              ({decision.confidence}/100) ·{' '}
              <span className="text-slate-400">
                {decision.source === 'GEMINI_INTERACTIONS' ? 'AI Verified' : 'Deterministic'}
              </span>
            </span>
          )}
        </div>
      </div>

      {/* Active Gate Reasons / Decision Explanation */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 text-xs">
        <div className="p-3 rounded-md bg-[#090D16] border border-slate-800 flex flex-col gap-1.5">
          <div className="flex items-center justify-between text-[11px] font-mono text-slate-400">
            <span>EXECUTION GATE VERDICT</span>
            <span className={gate?.authorized ? 'text-emerald-400' : 'text-amber-400'}>
              {gate?.authorized ? 'AUTHORIZED' : 'BLOCKED'}
            </span>
          </div>
          {gate?.rejectionReasons && gate.rejectionReasons.length > 0 ? (
            <ul className="text-rose-300/95 font-mono text-[11px] space-y-0.5">
              {gate.rejectionReasons.slice(0, 3).map((r, idx) => (
                <li key={idx}>• {r}</li>
              ))}
            </ul>
          ) : (
            <div className="text-emerald-300 font-mono text-[11px]">
              {gate?.passedChecks?.slice(0, 3).join(' · ') || 'All microstructure & risk checks aligned'}
            </div>
          )}
        </div>

        <div className="p-3 rounded-md bg-[#090D16] border border-slate-800 flex flex-col gap-1.5">
          <div className="flex items-center justify-between text-[11px] font-mono text-slate-400">
            <span>DECISION ENGINE OUTPUT</span>
            <span className="tabular-nums">
              {decision ? (decision.valid ? 'VALID SCHEMA' : 'INVALID / EXPIRED') : 'AWAITING'}
            </span>
          </div>
          <div className="text-slate-300 leading-relaxed">
            {decision?.explanation || 'Waiting for completed candle and validated microstructure snapshot.'}
          </div>
          {decision && decision.action !== 'HOLD' && decision.suggestedStopLoss > 0 && (
            <div className="font-mono text-[11px] text-slate-400 tabular-nums">
              Suggested SL {decision.suggestedStopLoss.toFixed(digits)} · TP{' '}
              {decision.suggestedTakeProfit.toFixed(digits)}
            </div>
          )}
        </div>
      </div>

      {/* 4-Card Responsive Microstructure Grid (2 cols mobile 375px, 4 cols xl) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3.5 text-xs">
        {/* 1. Completed Candle Classification */}
        <div className="p-3.5 rounded-md bg-[#090D16] border border-slate-800 flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <span className="text-slate-400 font-medium">Completed Candle</span>
            <span className="font-mono text-[11px] text-slate-500">
              {f?.candle.timeframe ?? 'M1'}
            </span>
          </div>
          <div className={`text-sm font-mono font-semibold ${candleTone(f?.candle_type)}`}>
            {candleLabel(f?.candle_type)}
          </div>
          <div className="grid grid-cols-3 gap-2 pt-1 border-t border-slate-800/80 font-mono tabular-nums text-[11px]">
            <div>
              <span className="text-slate-500 block">Body</span>
              <span className="text-slate-200">{((f?.candle.bodyRatio ?? 0) * 100).toFixed(0)}%</span>
            </div>
            <div>
              <span className="text-slate-500 block">Upper</span>
              <span className="text-slate-200">{((f?.candle.upperWickRatio ?? 0) * 100).toFixed(0)}%</span>
            </div>
            <div>
              <span className="text-slate-500 block">Lower</span>
              <span className="text-slate-200">{((f?.candle.lowerWickRatio ?? 0) * 100).toFixed(0)}%</span>
            </div>
          </div>
          <div className="text-[11px] font-mono tabular-nums text-slate-400 truncate">
            {f
              ? `O ${f.candle.open.toFixed(digits)} · C ${f.candle.close.toFixed(digits)}`
              : 'Awaiting bar close'}
          </div>
        </div>

        {/* 2. Trend Regime (EMA 9/21/50) */}
        <div className="p-3.5 rounded-md bg-[#090D16] border border-slate-800 flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <span className="text-slate-400 font-medium">Trend Regime</span>
            <span className="font-mono text-[11px] text-slate-500 tabular-nums">
              {f?.trend_detail.confirmedBars ?? 0} bars
            </span>
          </div>
          <div
            className={`text-sm font-mono font-semibold ${
              f?.trend_regime === 'UPTREND'
                ? 'text-emerald-400'
                : f?.trend_regime === 'DOWNTREND'
                ? 'text-rose-400'
                : 'text-slate-300'
            }`}
          >
            {f?.trend_regime ?? 'RANGE'}
          </div>
          <div className="grid grid-cols-3 gap-2 pt-1 border-t border-slate-800/80 font-mono tabular-nums text-[11px]">
            <div>
              <span className="text-slate-500 block">EMA 9</span>
              <span className="text-slate-200">{f ? f.trend_detail.ema9.toFixed(digits) : '—'}</span>
            </div>
            <div>
              <span className="text-slate-500 block">EMA 21</span>
              <span className="text-slate-200">{f ? f.trend_detail.ema21.toFixed(digits) : '—'}</span>
            </div>
            <div>
              <span className="text-slate-500 block">EMA 50</span>
              <span className="text-slate-200">{f ? f.trend_detail.ema50.toFixed(digits) : '—'}</span>
            </div>
          </div>
          <div className="text-[11px] font-mono tabular-nums text-slate-400 truncate">
            Spread {(f?.trend_detail.emaSpreadAtr ?? 0).toFixed(2)}x ATR · ATR{' '}
            {(f?.volatility.atr14 ?? 0).toFixed(digits)}
          </div>
        </div>

        {/* 3. Price Velocity & Acceleration */}
        <div className="p-3.5 rounded-md bg-[#090D16] border border-slate-800 flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <span className="text-slate-400 font-medium">Velocity &amp; Accel</span>
            <span className="font-mono text-[11px] text-slate-500">
              {f?.price_velocity.strength ?? 'NONE'}
            </span>
          </div>
          <div className={`text-sm font-mono font-semibold ${accelTone(f?.price_acceleration.condition)}`}>
            {f?.price_acceleration.condition.replace(/_/g, ' ') ?? 'NEUTRAL'}
          </div>
          <div className="grid grid-cols-3 gap-2 pt-1 border-t border-slate-800/80 font-mono tabular-nums text-[11px]">
            <div>
              <span className="text-slate-500 block">Vel 5s</span>
              <span className="text-slate-200">
                {(f?.price_velocity.shortTerm ?? 0) >= 0 ? '+' : ''}
                {(f?.price_velocity.shortTerm ?? 0).toFixed(4)}
              </span>
            </div>
            <div>
              <span className="text-slate-500 block">Vel 20s</span>
              <span className="text-slate-200">
                {(f?.price_velocity.mediumTerm ?? 0) >= 0 ? '+' : ''}
                {(f?.price_velocity.mediumTerm ?? 0).toFixed(4)}
              </span>
            </div>
            <div>
              <span className="text-slate-500 block">Accel</span>
              <span className="text-slate-200">
                {(f?.price_acceleration.smoothedValue ?? 0) >= 0 ? '+' : ''}
                {(f?.price_acceleration.smoothedValue ?? 0).toFixed(4)}
              </span>
            </div>
          </div>
          <div className="text-[11px] font-mono tabular-nums text-slate-400">
            ATR Vel {(f?.price_velocity.atrNormalized ?? 0).toFixed(2)} · Dir{' '}
            {f?.price_velocity.direction ?? 'FLAT'}
          </div>
        </div>

        {/* 4. Tick Momentum & Alignment + Spread Health */}
        <div className="p-3.5 rounded-md bg-[#090D16] border border-slate-800 flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <span className="text-slate-400 font-medium">Tick &amp; Spread Health</span>
            <span
              className={`font-mono text-[11px] ${
                f?.spread_health.healthy ? 'text-emerald-400' : 'text-rose-400'
              }`}
            >
              {f ? `${f.spread_health.spreadPoints} / ${f.spread_health.maxSpreadPoints} pts` : '—'}
            </span>
          </div>

          <div className="flex items-center justify-between font-mono tabular-nums text-[11px]">
            <span className="text-emerald-400">Bull Ticks {bullTickPct}%</span>
            <span className="text-slate-500">{(f?.tick_momentum.quoteUpdateFrequencyHz ?? 0).toFixed(1)} Hz</span>
            <span className="text-rose-400">Bear Ticks {bearTickPct}%</span>
          </div>

          <div className="w-full h-1.5 rounded bg-slate-800 overflow-hidden flex">
            <div
              className="bg-emerald-500 h-full transition-all"
              style={{ width: `${bullTickPct}%` }}
            />
            <div
              className="bg-rose-500 h-full transition-all"
              style={{ width: `${bearTickPct}%` }}
            />
          </div>

          <div className="grid grid-cols-2 gap-2 pt-1 border-t border-slate-800/80 font-mono tabular-nums text-[11px]">
            <div>
              <span className="text-slate-500 block">BUY Align</span>
              <span className="text-emerald-400 font-semibold">{buyPct}/100</span>
            </div>
            <div>
              <span className="text-slate-500 block">SELL Align</span>
              <span className="text-rose-400 font-semibold">{sellPct}/100</span>
            </div>
          </div>

          <div className="text-[11px] font-mono tabular-nums text-slate-400 truncate">
            Up {f?.tick_momentum.consecutiveUpTicks ?? 0} · Down {f?.tick_momentum.consecutiveDownTicks ?? 0} · Age{' '}
            {f?.tick_momentum.dataFreshnessMs ?? 0}ms
          </div>
        </div>
      </div>

      {/* Quantitative Execution Metrics Bar */}
      {metrics && (
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2.5 p-3 rounded-md bg-[#090D16] border border-slate-800 text-xs font-mono tabular-nums">
          <div>
            <span className="text-[11px] font-sans text-slate-500 block">Win Rate</span>
            <span className="text-slate-100 font-semibold">{metrics.winRatePct.toFixed(1)}%</span>
          </div>
          <div>
            <span className="text-[11px] font-sans text-slate-500 block">Profit Factor</span>
            <span className="text-emerald-400 font-semibold">{metrics.profitFactor.toFixed(2)}</span>
          </div>
          <div>
            <span className="text-[11px] font-sans text-slate-500 block">Avg Win</span>
            <span className="text-emerald-400">+${metrics.avgWinUsd.toFixed(2)}</span>
          </div>
          <div>
            <span className="text-[11px] font-sans text-slate-500 block">Avg Loss</span>
            <span className="text-rose-400">-${Math.abs(metrics.avgLossUsd).toFixed(2)}</span>
          </div>
          <div>
            <span className="text-[11px] font-sans text-slate-500 block">Max Drawdown</span>
            <span className="text-slate-200">${metrics.maxDrawdownUsd.toFixed(2)}</span>
          </div>
          <div>
            <span className="text-[11px] font-sans text-slate-500 block">False Entry</span>
            <span className="text-slate-200">{metrics.falseEntryRatePct.toFixed(1)}%</span>
          </div>
          <div>
            <span className="text-[11px] font-sans text-slate-500 block">Rejected Rate</span>
            <span className="text-amber-400">{metrics.rejectedSignalRatePct.toFixed(1)}%</span>
          </div>
          <div>
            <span className="text-[11px] font-sans text-slate-500 block">Slip / Latency</span>
            <span className="text-slate-200">
              {metrics.avgSlippagePoints.toFixed(1)}p · {metrics.avgExecutionLatencyMs}ms
            </span>
          </div>
        </div>
      )}

      {/* Recent Signal History Audit Table */}
      <div>
        <div className="flex items-center justify-between mb-2">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Recent Signal &amp; Gate Evaluations ({signalHistory.length})
          </h3>
          <span className="text-[11px] font-mono text-slate-500 tabular-nums">
            Evaluated: {metrics?.totalEvaluatedSignals ?? signalHistory.length} · Rejected:{' '}
            {metrics?.totalRejectedSignals ?? 0}
          </span>
        </div>

        {signalHistory.length === 0 ? (
          <div className="py-4 text-center text-xs text-slate-500 bg-[#090D16] border border-slate-800 rounded">
            Signal evaluations will appear once market study completes and live candles are analyzed.
          </div>
        ) : (
          <div className="overflow-x-auto border border-slate-800 rounded-md bg-[#090D16]">
            <table className="w-full text-left text-[11px]">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400 whitespace-nowrap">
                  <th className="py-2 px-3 font-medium">Time</th>
                  <th className="py-2 px-3 font-medium">Candle</th>
                  <th className="py-2 px-3 font-medium">Regime</th>
                  <th className="py-2 px-3 font-medium text-right">Align B/S</th>
                  <th className="py-2 px-3 font-medium">Decision</th>
                  <th className="py-2 px-3 font-medium">Gate Status</th>
                  <th className="py-2 px-3 font-medium">Exec</th>
                  <th className="py-2 px-3 font-medium">Rejection / Note</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70 font-mono tabular-nums whitespace-nowrap">
                {signalHistory.slice(0, 8).map((item) => (
                  <tr key={item.id} className="hover:bg-slate-800/30">
                    <td className="py-2 px-3 text-slate-400">{formatTime(item.timestamp)}</td>
                    <td className={`py-2 px-3 ${candleTone(item.candleType)}`}>
                      {item.candleType}
                    </td>
                    <td className="py-2 px-3 text-slate-300">{item.trendRegime}</td>
                    <td className="py-2 px-3 text-right text-slate-300">
                      {item.buyAlignment} / {item.sellAlignment}
                    </td>
                    <td
                      className={`py-2 px-3 font-semibold ${
                        item.decisionAction === 'BUY'
                          ? 'text-emerald-400'
                          : item.decisionAction === 'SELL'
                          ? 'text-rose-400'
                          : 'text-slate-400'
                      }`}
                    >
                      {item.decisionAction} ({item.decisionConfidence})
                    </td>
                    <td className="py-2 px-3 text-slate-200">{item.statusLabel}</td>
                    <td
                      className={`py-2 px-3 font-semibold ${
                        item.executed ? 'text-emerald-400' : 'text-slate-500'
                      }`}
                    >
                      {item.executed ? 'YES' : 'NO'}
                    </td>
                    <td className="py-2 px-3 font-sans text-slate-400 max-w-[280px] truncate">
                      {item.rejectionReasons[0] || 'Authorized'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
};
