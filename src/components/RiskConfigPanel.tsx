import React, { useEffect, useState } from 'react';
import type { LotSizingBreakdown, RiskConfig, TradingFrequency, TradingMode } from '../types.ts';

interface Props {
  riskConfig: RiskConfig;
  mode: TradingMode;
  liveTradingUnlocked: boolean;
  canControl: boolean;
  onSaveConfig: (patch: Partial<RiskConfig>) => Promise<void>;
  onSwitchMode: (mode: TradingMode) => Promise<void>;
  onToggleLiveUnlock: (unlocked: boolean) => Promise<void>;
  accountEquity?: number;
  lotSizing?: LotSizingBreakdown | null;
}

const FREQUENCIES: Array<{ id: TradingFrequency; label: string; desc: string }> = [
  { id: 'AGGRESSIVE', label: 'Aggressive (Default)', desc: '54+ score · 3s cadence · $0.35 spacing' },
  { id: 'ACTIVE', label: 'Active', desc: '62+ score · 6s cadence · $0.55 spacing' },
  { id: 'SELECTIVE', label: 'Selective', desc: '72+ score · 12s cadence · $0.85 spacing' },
];

export const RiskConfigPanel: React.FC<Props> = ({
  riskConfig,
  mode,
  liveTradingUnlocked,
  canControl,
  onSaveConfig,
  onSwitchMode,
  onToggleLiveUnlock,
  accountEquity,
  lotSizing,
}) => {
  const [draft, setDraft] = useState<RiskConfig>(riskConfig);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    setDraft(riskConfig);
  }, [riskConfig]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setFeedback(null);
    try {
      await onSaveConfig(draft);
      setFeedback('Capital, frequency & basket parameters persisted to backend.');
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  const numField = (
    label: string,
    key: keyof RiskConfig,
    step: string,
    suffix = ''
  ) => (
    <label className="flex flex-col gap-1.5 text-xs">
      <span className="text-slate-400">{label}</span>
      <div className="flex items-center bg-[#090D16] border border-slate-800 rounded-md px-3 py-2">
        <input
          type="number"
          step={step}
          value={Number(draft[key] ?? 0)}
          disabled={!canControl}
          onChange={(e) =>
            setDraft((prev) => ({ ...prev, [key]: Number(e.target.value) }))
          }
          className="w-full bg-transparent text-slate-100 font-mono tabular-nums focus:outline-none disabled:opacity-50"
        />
        {suffix && <span className="text-slate-500 font-mono ml-1.5">{suffix}</span>}
      </div>
    </label>
  );

  return (
    <div className="grid grid-cols-1 xl:grid-cols-3 gap-6">
      <form
        onSubmit={handleSave}
        className="xl:col-span-2 bg-[#111827] border border-slate-800 rounded-lg p-5 flex flex-col gap-5"
      >
        <div className="flex items-center justify-between gap-4 pb-4 border-b border-slate-800">
          <div>
            <h2 className="text-base font-semibold text-slate-100">
              Capital-Responsive Sizing, Frequency & Basket Configuration
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Centralized basket-exit architecture with separate emergency connectivity, feed-staleness & exposure protection
            </p>
          </div>
          <button
            type="submit"
            disabled={!canControl || saving}
            className="px-4 py-2 text-xs font-semibold rounded-md bg-amber-500 text-slate-950 hover:bg-amber-400 disabled:opacity-40 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0"
          >
            {saving ? 'Saving...' : 'Save Parameters'}
          </button>
        </div>

        {/* Permanent 24/7 Aggressive Trading Mode */}
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between text-xs">
            <span className="text-slate-400">Autonomous Execution Frequency Mode</span>
            <span className="font-mono text-emerald-400">PERMANENTLY ACTIVE 24/7</span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            {FREQUENCIES.map((f) => {
              const isAggressive = f.id === 'AGGRESSIVE';
              return (
                <div
                  key={f.id}
                  className={`text-left p-3 rounded-md border transition-colors ${
                    isAggressive
                      ? 'bg-amber-500/10 border-amber-500 text-slate-100'
                      : 'bg-[#090D16] border-slate-800/70 text-slate-500 opacity-55'
                  }`}
                >
                  <div className="flex items-center justify-between text-xs font-semibold">
                    <span>{isAggressive ? 'Aggressive (24/7 Locked)' : f.label}</span>
                    {isAggressive && <span className="text-[10px] font-mono text-emerald-400">ACTIVE</span>}
                  </div>
                  <div className="text-[11px] text-slate-400 mt-0.5 font-mono">{f.desc}</div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          {numField('Simultaneous Orders', 'simultaneousOrdersCount', '1', 'orders')}
          {numField('Reference Balance', 'referenceCapitalUsd', '1', '$')}
          {numField('Reference Lot Size', 'referenceLotSize', '0.001', 'lot')}
          {numField('Strict Profit / 0.01L', 'strictBasketProfitPer001LotUsd', '0.05', '$')}
          {numField('Max Basket Exposure', 'maxBasketExposureLots', '0.1', 'lot')}
          {numField('Max Margin Util', 'maxMarginUtilizationPct', '1', '%')}
          {numField('Manual Lot (0=Bal)', 'baseLotSizeOverride', '0.01', 'lot')}
          {numField('Basket Take Profit', 'basketTakeProfitUsd', '0.5', '$')}
          {numField('Basket Stop Loss', 'basketMaxLossUsd', '0.5', '$')}
          {numField('Trailing Activation', 'basketTrailingActivationUsd', '0.5', '$')}
          {numField('Trailing Distance', 'basketTrailingDistanceUsd', '0.5', '$')}
          {numField('PRO Breakeven Buffer', 'breakevenLockBufferUsd', '0.1', '$')}
          {numField('Study Cooldown', 'studyCooldownSec', '1', 'sec')}
          {numField('Min Profit to Close', 'minProfitBeforeCloseUsd', '0.01', '$')}
          {numField('Max Basket Duration', 'maxBasketDurationSec', '30', 'sec')}
          {numField('Max Spread Cap', 'maxSpreadPoints', '1', 'pts')}
          {numField('Min Signal Score', 'minSignalConfidence', '1', '/100')}
          {numField('Emergency Feed Stale', 'emergencyFeedStaleSec', '1', 'sec')}
          {numField('Emergency Margin Flr', 'emergencyMarginFloorPct', '10', '%')}
          {numField('Max Slippage', 'maxSlippagePoints', '1', 'pts')}
          {numField('Round-Turn Comm/Lot', 'commissionPerLotRoundTurn', '0.5', '$')}
        </div>

        {/* Live Balance-Based Proportional Formula Card ($1+ Capital Adaptive) */}
        <div className="p-4 rounded-md bg-[#090D16] border border-slate-800 flex flex-col gap-2.5">
          <div className="flex items-center justify-between text-xs gap-2 flex-wrap">
            <span className="font-semibold text-slate-200">
              Capital-Adaptive {lotSizing?.effectiveOrdersCount ?? draft.simultaneousOrdersCount ?? 5}-Order Formula ($1+ Supported)
            </span>
            <span className="font-mono text-amber-400 font-medium">
              LOT_PER_POSITION = MAX(VOL_MIN, (CAPITAL / ${draft.referenceCapitalUsd ?? 10}) * {draft.referenceLotSize ?? 0.01})
            </span>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs font-mono tabular-nums">
            <div>
              <span className="text-slate-400 block font-sans text-[11px]">Adapted Orders</span>
              <span className="text-slate-200">
                {lotSizing
                  ? `${lotSizing.effectiveOrdersCount ?? lotSizing.simultaneousOrdersCount} / ${lotSizing.configuredOrdersCount ?? draft.simultaneousOrdersCount}`
                  : `— / ${draft.simultaneousOrdersCount ?? 5}`}
              </span>
            </div>
            <div>
              <span className="text-slate-400 block font-sans text-[11px]">Calculated Per Order</span>
              <span className="text-emerald-400 font-semibold">
                {lotSizing
                  ? `${lotSizing.lotPerOrder.toFixed(lotSizing.lotPerOrder > 0 && lotSizing.lotPerOrder < 0.01 ? 3 : 2)} lot`
                  : '—'}
              </span>
            </div>
            <div>
              <span className="text-slate-400 block font-sans text-[11px]">Total Basket Volume</span>
              <span className="text-slate-100 font-semibold">
                {lotSizing
                  ? `${lotSizing.totalBasketVolume.toFixed(lotSizing.lotPerOrder > 0 && lotSizing.lotPerOrder < 0.01 ? 3 : 2)} lots`
                  : '—'}
              </span>
            </div>
            <div>
              <span className="text-slate-400 block font-sans text-[11px]">Margin Req / Avail</span>
              <span className="text-amber-300">
                {lotSizing
                  ? `$${lotSizing.estimatedMarginRequiredUsd.toFixed(2)} / $${lotSizing.actualAvailableMarginUsd.toFixed(2)}`
                  : '—'}
              </span>
            </div>
          </div>
          {lotSizing?.rejectedReason && (
            <div className="text-[11px] font-mono text-rose-300 pt-1 border-t border-slate-800">
              Safety Rejection Guard: {lotSizing.rejectedReason}
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-3 border-t border-slate-800 text-xs">
          <label className="flex items-center gap-2.5 cursor-pointer text-slate-200">
            <input
              type="checkbox"
              checked={draft.dynamicLotSizing}
              disabled={!canControl}
              onChange={(e) =>
                setDraft((p) => ({ ...p, dynamicLotSizing: e.target.checked }))
              }
              className="accent-amber-500 w-4 h-4"
            />
            <span>Capital-responsive dynamic lot sizing (no martingale)</span>
          </label>
          <label className="flex items-center gap-2.5 cursor-pointer text-slate-200">
            <input
              type="checkbox"
              checked={draft.enableBasketProfitClosing}
              disabled={!canControl}
              onChange={(e) =>
                setDraft((p) => ({ ...p, enableBasketProfitClosing: e.target.checked }))
              }
              className="accent-amber-500 w-4 h-4"
            />
            <span>Enable automatic basket-profit & SL closing</span>
          </label>
          <label className="flex items-center gap-2.5 cursor-pointer text-slate-200">
            <input
              type="checkbox"
              checked={draft.enableBasketBreakeven ?? true}
              disabled={!canControl}
              onChange={(e) =>
                setDraft((p) => ({ ...p, enableBasketBreakeven: e.target.checked }))
              }
              className="accent-amber-500 w-4 h-4"
            />
            <span>PRO-AREA Basket Breakeven &amp; Stepped Profit Locking (&gt; $0)</span>
          </label>
          <label className="flex items-center gap-2.5 cursor-pointer text-slate-200">
            <input
              type="checkbox"
              checked={draft.closeOnAnyProfit}
              disabled={!canControl}
              onChange={(e) =>
                setDraft((p) => ({ ...p, closeOnAnyProfit: e.target.checked }))
              }
              className="accent-amber-500 w-4 h-4"
            />
            <span>Close immediately on $0.01 (off = Core TP/SL + PRO Breakeven)</span>
          </label>
          <label className="flex items-center gap-2.5 cursor-pointer text-slate-200">
            <input
              type="checkbox"
              checked={draft.dynamicBasketPlSl}
              disabled={!canControl}
              onChange={(e) =>
                setDraft((p) => ({ ...p, dynamicBasketPlSl: e.target.checked }))
              }
              className="accent-amber-500 w-4 h-4"
            />
            <span>Dynamic trade-adjusted Basket TP/SL (lot, ATR &amp; equity)</span>
          </label>
          <label className="flex items-center gap-2.5 cursor-pointer text-slate-200">
            <input
              type="checkbox"
              checked={draft.enableBasketTrailing}
              disabled={!canControl}
              onChange={(e) =>
                setDraft((p) => ({ ...p, enableBasketTrailing: e.target.checked }))
              }
              className="accent-amber-500 w-4 h-4"
            />
            <span>Enable basket trailing profit protection</span>
          </label>
          <label className="flex items-center gap-2.5 cursor-pointer text-emerald-300 font-semibold bg-emerald-950/40 p-2.5 rounded border border-emerald-500/40">
            <input
              type="checkbox"
              checked={draft.enforceStrictBasketProfitRule !== false}
              disabled={!canControl}
              onChange={(e) =>
                setDraft((p) => ({
                  ...p,
                  enforceStrictBasketProfitRule: e.target.checked,
                  closeAtStrictMinTarget: e.target.checked,
                }))
              }
              className="accent-emerald-500 w-4 h-4"
            />
            <div className="flex flex-col">
              <span>STRICT RULE: ${(draft.strictBasketProfitPer001LotUsd ?? 0.50).toFixed(2)} Minimum Net Profit / 0.01 Lot</span>
              <span className="text-[11px] text-emerald-400/80 font-normal">
                Never closes a profitable basket below (Total Lots / 0.01) × $0.50. Margin emergency protection still overrides if account enters danger.
              </span>
            </div>
          </label>
          <label className="flex items-center gap-2.5 cursor-pointer text-slate-200">
            <input
              type="checkbox"
              checked={draft.enableTrendHold !== false}
              disabled={!canControl}
              onChange={(e) =>
                setDraft((p) => ({ ...p, enableTrendHold: e.target.checked }))
              }
              className="accent-amber-500 w-4 h-4"
            />
            <span>Professional Trend Hold (hold through ordinary pullbacks until confirmed structural invalidation)</span>
          </label>
          <label className="flex items-center gap-2.5 cursor-pointer text-slate-200">
            <input
              type="checkbox"
              checked={draft.volatilityNewsGuard !== false}
              disabled={!canControl}
              onChange={(e) =>
                setDraft((p) => ({ ...p, volatilityNewsGuard: e.target.checked }))
              }
              className="accent-amber-500 w-4 h-4"
            />
            <span>Volatility &amp; News Guard (monitor US CPI, FOMC, NFP &amp; spread expansion spikes)</span>
          </label>
          <div className="flex items-center gap-2.5 text-amber-300 font-medium">
            <span className="w-2 h-2 rounded-full bg-amber-400 shrink-0" />
            <span>Strict Single-Direction Basket Mode permanently enforced (no hedging)</span>
          </div>
          <label className="flex items-center gap-2.5 cursor-pointer text-slate-200">
            <input
              type="checkbox"
              checked={draft.useIndividualPositionSlTp}
              disabled={!canControl}
              onChange={(e) =>
                setDraft((p) => ({
                  ...p,
                  useIndividualPositionSlTp: e.target.checked,
                  mandatoryStopLoss: e.target.checked,
                }))
              }
              className="accent-amber-500 w-4 h-4"
            />
            <span>Attach individual order SL/TP (off = Basket-only exits)</span>
          </label>
        </div>

        {feedback && <div className="text-xs text-amber-300 pt-1">{feedback}</div>}
      </form>

      {/* Direct Exness Public Trader API Mode & Live Gate */}
      <section className="bg-[#111827] border border-slate-800 rounded-lg p-5 flex flex-col gap-4">
        <div className="pb-4 border-b border-slate-800">
          <h2 className="text-base font-semibold text-slate-100">
            Exness Direct API & Execution Gate
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Connects directly to Exness Public Trader API using Ed25519 signing (no MT5 required).
          </p>
        </div>

        <div className="flex flex-col gap-2.5">
          {(
            [
              {
                id: 'EXNESS_API',
                title: 'Exness Public Trader API (Direct)',
                desc: 'Real Exness balance, equity, margin, WebSocket ticks & live order execution',
              },
              {
                id: 'DEMO_SANDBOX',
                title: 'Offline Verification Harness',
                desc: 'Isolated verification mode when Exness Secrets are not yet configured',
              },
            ] as const
          ).map((item) => {
            const active = mode === item.id;
            return (
              <button
                key={item.id}
                type="button"
                disabled={!canControl}
                onClick={() => onSwitchMode(item.id)}
                className={`text-left p-3.5 rounded-md border transition-colors disabled:opacity-50 ${
                  active
                    ? 'bg-amber-500/10 border-amber-500 text-slate-100'
                    : 'bg-[#090D16] border-slate-800 text-slate-300 hover:border-slate-700'
                }`}
              >
                <div className="flex items-center justify-between text-xs font-semibold">
                  <span>{item.title}</span>
                  {active && <span className="text-amber-400 font-mono">ACTIVE</span>}
                </div>
                <div className="text-[11px] text-slate-400 mt-1">{item.desc}</div>
              </button>
            );
          })}
        </div>

        <div className="pt-3 border-t border-slate-800 flex items-center justify-between gap-3">
          <div className="text-xs">
            <div className="text-slate-200 font-medium">Live Capital Execution Gate</div>
            <div className="text-slate-400">
              {liveTradingUnlocked
                ? 'Unlocked by operator for non-demo Exness accounts'
                : 'Locked — blocks non-demo live orders (Exness Demo runs directly)'}
            </div>
          </div>
          <button
            type="button"
            disabled={!canControl}
            onClick={() => onToggleLiveUnlock(!liveTradingUnlocked)}
            className={`px-3 py-1.5 text-xs font-medium rounded border transition-colors disabled:opacity-40 whitespace-nowrap shrink-0 ${
              liveTradingUnlocked
                ? 'border-emerald-500/50 text-emerald-300 hover:bg-emerald-500/10'
                : 'border-slate-700 text-slate-300 hover:bg-slate-800'
            }`}
          >
            {liveTradingUnlocked ? 'Lock Live Gate' : 'Unlock Live Gate'}
          </button>
        </div>
      </section>
    </div>
  );
};
