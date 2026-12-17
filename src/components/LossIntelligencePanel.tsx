import React from 'react';
import type { IntelligentLossMonitorState } from '../types.ts';

interface Props {
  lossIntelligence: IntelligentLossMonitorState | null | undefined;
  compact?: boolean;
}

export const LossIntelligencePanel: React.FC<Props> = ({
  lossIntelligence,
  compact = false,
}) => {
  if (!lossIntelligence) return null;

  const cls = lossIntelligence.marketClassification;
  const clsColor =
    cls === 'HEALTHY'
      ? 'text-emerald-400'
      : cls === 'MINOR_NOISE' || cls === 'TEMPORARY_PULLBACK'
      ? 'text-sky-400'
      : cls === 'STRUCTURAL_WEAKNESS'
      ? 'text-amber-400'
      : 'text-rose-400';

  const act = lossIntelligence.recommendedAction;
  const actColor =
    act === 'NONE' || act === 'HOLD_PULLBACK'
      ? 'text-emerald-400'
      : act === 'TIGHTEN_PROTECTION' || act === 'PARTIAL_RISK_REDUCTION'
      ? 'text-amber-400'
      : 'text-rose-400';

  const lp = lossIntelligence.learningProfile;

  return (
    <section className="bg-[#111827] border border-slate-800 rounded-lg p-5 flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-4 pb-3 border-b border-slate-800">
        <div>
          <h2 className="text-base font-semibold text-slate-100">
            Intelligent Loss Monitoring, Adaptive Risk &amp; Recovery Engine
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">{lossIntelligence.actionReason}</p>
        </div>

        <div className="flex items-center gap-4 text-xs font-mono">
          <span className={clsColor}>
            <strong>{cls}</strong>
          </span>
          <span className="text-slate-500">·</span>
          <span className={actColor}>
            Action: <strong>{act}</strong>
          </span>
          <span className="text-slate-500">·</span>
          <span className="text-emerald-400">Non-Martingale</span>
        </div>
      </div>

      {/* Key Operational Telemetry Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4 text-xs">
        <div>
          <div className="text-slate-400">Floating Drawdown</div>
          <div
            className={`mt-1 font-mono font-semibold tabular-nums ${
              lossIntelligence.floatingDrawdownUsd > 0 ? 'text-rose-400' : 'text-emerald-400'
            }`}
          >
            {lossIntelligence.floatingDrawdownUsd > 0
              ? `-$${lossIntelligence.floatingDrawdownUsd.toFixed(2)} (-${lossIntelligence.floatingDrawdownPct.toFixed(2)}%)`
              : '$0.00 (0.00%)'}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500 font-mono">
            Mode: {lossIntelligence.activeModeProfile.modeLabel}
          </div>
        </div>

        <div>
          <div className="text-slate-400">Pullback vs Reversal</div>
          <div className="mt-1 font-mono font-semibold tabular-nums text-slate-100">
            PB {lossIntelligence.pullbackConfidence}% · REV {lossIntelligence.reversalConfidence}%
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500 font-mono">
            Bias: {lossIntelligence.structureBias} · Tol {lossIntelligence.activeModeProfile.pullbackAtrTolerance} ATR
          </div>
        </div>

        <div>
          <div className="text-slate-400">Adaptive Scaling</div>
          <div
            className={`mt-1 font-mono font-semibold tabular-nums ${
              lp.riskRegimeLabel === 'OPTIMAL'
                ? 'text-emerald-400'
                : lp.riskRegimeLabel === 'CAUTIOUS'
                ? 'text-amber-400'
                : 'text-rose-400'
            }`}
          >
            {lp.lotScaleMultiplier.toFixed(2)}x ({lp.riskRegimeLabel})
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500 font-mono">
            Conf +{lp.confidenceAdjustment} · LossStreak {lp.lossStreak}
          </div>
        </div>

        <div>
          <div className="text-slate-400">Loss Prevention Gate</div>
          <div
            className={`mt-1 font-mono font-semibold ${
              lossIntelligence.lossPreventionBlocked ? 'text-rose-400' : 'text-emerald-400'
            }`}
          >
            {lossIntelligence.lossPreventionBlocked ? 'GUARDED' : 'CLEAR'}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500 font-mono tabular-nums">
            SpreadRisk {lossIntelligence.spreadRiskScore}/100 · Slip {lossIntelligence.slippageRiskScore}/100
          </div>
        </div>

        <div>
          <div className="text-slate-400">Edge &amp; Profit Factor</div>
          <div className="mt-1 font-mono font-semibold tabular-nums text-slate-100">
            WR {lp.recentWinRatePct.toFixed(1)}% · PF {lp.profitFactor.toFixed(2)}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500 font-mono tabular-nums">
            Sample: {lp.sampleSize} trades · Blocked: {lp.blockedSetups.length}
          </div>
        </div>

        <div>
          <div className="text-slate-400">Mode Risk Ceilings</div>
          <div className="mt-1 font-mono font-semibold tabular-nums text-slate-200">
            Trim {lossIntelligence.activeModeProfile.partialTrimDrawdownPct}% / Exit{' '}
            {lossIntelligence.activeModeProfile.defensiveExitDrawdownPct}%
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500 font-mono tabular-nums">
            Cooldown: {lossIntelligence.lossCooldownRemainingSec}s
          </div>
        </div>
      </div>

      {lossIntelligence.lossPreventionReasons.length > 0 && (
        <div className="p-3 rounded bg-[#090D16] border border-amber-500/30 text-xs font-mono text-amber-300">
          {lossIntelligence.lossPreventionReasons.join(' | ')}
        </div>
      )}

      {!compact && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {/* Open Leg Drawdown Risk Breakdown */}
          <div className="p-3.5 rounded bg-[#090D16] border border-slate-800">
            <div className="flex items-center justify-between text-xs pb-2 border-b border-slate-800">
              <span className="font-semibold text-slate-200">
                Real-Time Open Position Risk ({lossIntelligence.openLegRisks.length})
              </span>
              <span className="font-mono text-slate-400">
                Worst: {lossIntelligence.worstLegExecutionId ?? 'None'}
              </span>
            </div>
            {lossIntelligence.openLegRisks.length === 0 ? (
              <div className="py-4 text-xs text-slate-500">
                No active losing or open legs — account exposure flat.
              </div>
            ) : (
              <div className="mt-2 overflow-x-auto">
                <table className="w-full text-left text-[11px] font-mono tabular-nums">
                  <thead>
                    <tr className="text-slate-500 border-b border-slate-800/80">
                      <th className="py-1.5 pr-2 font-medium">Leg ID</th>
                      <th className="py-1.5 pr-2 font-medium">Dir</th>
                      <th className="py-1.5 pr-2 font-medium text-right">Net P/L</th>
                      <th className="py-1.5 pr-2 font-medium text-right">DD%</th>
                      <th className="py-1.5 pr-2 font-medium text-right">ATR</th>
                      <th className="py-1.5 font-medium text-right">Risk State</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60">
                    {lossIntelligence.openLegRisks.map((leg) => (
                      <tr key={leg.executionId}>
                        <td className="py-1.5 pr-2 text-slate-300">{leg.executionId}</td>
                        <td
                          className={`py-1.5 pr-2 ${
                            leg.direction === 'BUY' ? 'text-emerald-400' : 'text-rose-400'
                          }`}
                        >
                          {leg.direction}
                        </td>
                        <td
                          className={`py-1.5 pr-2 text-right ${
                            leg.netProfit >= 0 ? 'text-emerald-400' : 'text-rose-400'
                          }`}
                        >
                          {leg.netProfit >= 0 ? '+' : '-'}${Math.abs(leg.netProfit).toFixed(2)}
                        </td>
                        <td className="py-1.5 pr-2 text-right text-slate-300">
                          {leg.drawdownPctOfEquity.toFixed(2)}%
                        </td>
                        <td className="py-1.5 pr-2 text-right text-slate-400">
                          {leg.adverseAtrMultiple.toFixed(2)}x
                        </td>
                        <td
                          className={`py-1.5 text-right ${
                            leg.riskStatus === 'PROFITABLE'
                              ? 'text-emerald-400'
                              : leg.riskStatus === 'CRITICAL'
                              ? 'text-rose-400'
                              : leg.riskStatus === 'AT_RISK'
                              ? 'text-amber-400'
                              : 'text-sky-400'
                          }`}
                        >
                          {leg.riskStatus}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Recovery Action Verification Ledger */}
          <div className="p-3.5 rounded bg-[#090D16] border border-slate-800">
            <div className="flex items-center justify-between text-xs pb-2 border-b border-slate-800">
              <span className="font-semibold text-slate-200">
                Recovery Action Outcome Verifications
              </span>
              <span className="font-mono text-slate-400">
                {lossIntelligence.recentVerifications.length} logged
              </span>
            </div>
            {lossIntelligence.recentVerifications.length === 0 ? (
              <div className="py-4 text-xs text-slate-500">
                No defensive trim/exit actions triggered yet — baseline risk healthy.
              </div>
            ) : (
              <div className="mt-2 max-h-[210px] overflow-y-auto divide-y divide-slate-800/70 text-[11px] font-mono tabular-nums">
                {lossIntelligence.recentVerifications.slice(0, 8).map((v) => (
                  <div key={v.id} className="py-2 flex flex-col gap-0.5">
                    <div className="flex items-center justify-between">
                      <span className="text-slate-200 font-semibold">
                        {v.action} · {v.classification}
                      </span>
                      <span
                        className={
                          v.outcome === 'IMPROVING' || v.outcome === 'STABILIZED'
                            ? 'text-emerald-400 font-semibold'
                            : v.outcome === 'ESCALATED_RISK'
                            ? 'text-rose-400 font-semibold'
                            : 'text-amber-400 font-semibold'
                        }
                      >
                        {v.outcome}
                      </span>
                    </div>
                    <div className="text-slate-400 font-sans truncate">{v.reason}</div>
                    <div className="text-slate-500">
                      Trigger: Net ${v.triggerNetProfitUsd.toFixed(2)} ({v.triggerExposureLots.toFixed(2)}L)
                      {v.postActionExposureLots !== null
                        ? ` → Post: Net $${(v.postActionNetProfitUsd ?? 0).toFixed(2)} (${v.postActionExposureLots.toFixed(2)}L)`
                        : ' → Awaiting post-action window'}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      <div className="text-[11px] text-slate-400 font-mono">{lp.rationale}</div>
    </section>
  );
};
