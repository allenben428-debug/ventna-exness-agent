import type {
  ActiveDirectionMode,
  BasketRecord,
  CapitalGrowthTarget,
  DirectionLockStatus,
  EngineState,
  LotSizingBreakdown,
  NeverIdleEngineStatus,
  RiskConfig,
} from '../types.ts';

interface Props {
  activeBasket: BasketRecord | null;
  recentBaskets: BasketRecord[];
  riskConfig: RiskConfig;
  engineState: EngineState;
  activeDirection: ActiveDirectionMode;
  directionLockStatus: DirectionLockStatus;
  directionLockBasketId?: string | null;
  directionLockReason?: string | null;
  basketClosureStatus: string;
  buyCount: number;
  sellCount: number;
  lastExecutionEvent?: string | null;
  onCloseAll: () => void;
  canControl: boolean;
  accountEquity?: number;
  accountBalance?: number;
  openPositionsTotalLots?: number;
  lotSizing?: LotSizingBreakdown | null;
  executionConfirmationCount?: string;
  capitalGrowth?: CapitalGrowthTarget;
  neverIdleStatus?: NeverIdleEngineStatus;
}

const ALL_STATES: EngineState[] = [
  'INITIALIZING',
  'CONNECTING',
  'SYNCHRONIZING',
  'MONITORING',
  'ANALYZING',
  'ENTRY_VALIDATED',
  'EXECUTING',
  'POSITION_MONITORING',
  'BASKET_PROFIT_MONITORING',
  'BASKET_CLOSING',
  'VERIFYING_CLOSURES',
  'RECOVERING',
  'PAUSED',
  'EMERGENCY_STOP',
];

export const BasketPanel: React.FC<Props> = ({
  activeBasket,
  recentBaskets,
  riskConfig,
  engineState,
  activeDirection,
  directionLockStatus,
  directionLockBasketId,
  directionLockReason,
  basketClosureStatus,
  buyCount,
  sellCount,
  lastExecutionEvent,
  onCloseAll,
  canControl,
  accountEquity,
  accountBalance,
  openPositionsTotalLots,
  lotSizing,
  executionConfirmationCount,
  capitalGrowth: _capitalGrowth,
  neverIdleStatus,
}) => {
  const net = activeBasket?.netProfit ?? 0;
  const closeOnAnyProfit = riskConfig?.closeOnAnyProfit ?? false;
  const strictRate = riskConfig?.strictBasketProfitPer001LotUsd ?? 0.50;
  const enforceStrict = riskConfig?.enforceStrictBasketProfitRule !== false;
  const simultaneousCount = riskConfig?.simultaneousOrdersCount ?? 5;
  const refCap = riskConfig?.referenceCapitalUsd ?? 10;
  const refLot = riskConfig?.referenceLotSize ?? 0.01;
  const sizingCapital = accountBalance && accountBalance > 0 ? accountBalance : accountEquity ?? 0;
  const lotPerOrder =
    lotSizing?.lotPerOrder ??
    (sizingCapital ? Math.floor(((sizingCapital / refCap) * refLot) / 0.01) * 0.01 : 0.01);
  const projectedBasketVolume =
    lotSizing?.totalBasketVolume ?? Number((lotPerOrder * simultaneousCount).toFixed(2));
  const activeBasketVolume =
    activeBasket && activeBasket.positionCount > 0
      ? Number((activeBasket.totalVolume ?? openPositionsTotalLots ?? projectedBasketVolume).toFixed(2))
      : 0;
  const targetLotsBasis = activeBasket ? activeBasketVolume : projectedBasketVolume;
  const strictCalculatedTarget = Number(((targetLotsBasis / 0.01) * strictRate).toFixed(2));
  const target =
    activeBasket?.minimumProfitTargetUsd ??
    activeBasket?.effectiveTakeProfitUsd ??
    (enforceStrict
      ? strictCalculatedTarget
      : closeOnAnyProfit
      ? Math.max(0.01, riskConfig?.minProfitBeforeCloseUsd ?? 0.01)
      : riskConfig?.basketTakeProfitUsd ?? 10);
  const maxLoss =
    activeBasket?.effectiveStopLossUsd ?? riskConfig?.basketMaxLossUsd ?? 8;
  const trailingActivation = riskConfig?.basketTrailingActivationUsd ?? 7;
  const enableTrailing = (riskConfig?.enableBasketTrailing ?? true) && !closeOnAnyProfit;
  const enableBreakeven = (riskConfig?.enableBasketBreakeven ?? true) && !closeOnAnyProfit;
  const proFloor = activeBasket?.breakevenFloorUsd ?? activeBasket?.trailingStopLevel ?? null;
  const profitStep = activeBasket?.profitLockStep ?? 0;
  const profitStepLabel = activeBasket?.profitLockStepLabel || 'STEP 0: INITIAL RISK (SL)';
  const progressPct =
    target > 0 ? Math.max(0, Math.min(100, (net / target) * 100)) : 0;

  const totalBasketVolume = projectedBasketVolume;
  const estMarginReq = lotSizing?.estimatedMarginRequiredUsd ?? 0;
  const availMargin = lotSizing?.actualAvailableMarginUsd ?? 0;
  const closingStatusDisplay =
    activeBasket?.closingStatus ||
    (basketClosureStatus && basketClosureStatus !== 'IDLE' ? basketClosureStatus : 'READY (FLAT)');

  const basketIdDisplay =
    activeBasket?.basketId || directionLockBasketId || 'NONE (FLAT)';

  const dirColor =
    activeDirection === 'BUY'
      ? 'text-emerald-400'
      : activeDirection === 'SELL'
      ? 'text-rose-400'
      : 'text-slate-200';

  const lockColor =
    directionLockStatus === 'LOCKED' ? 'text-amber-400' : 'text-emerald-400';

  const closureColor =
    basketClosureStatus === 'RECOVERY_REQUIRED'
      ? 'text-rose-400'
      : basketClosureStatus === 'CLOSING' || basketClosureStatus === 'VERIFYING_BROKERS'
      ? 'text-amber-400'
      : basketClosureStatus === 'CLOSED_VERIFIED'
      ? 'text-emerald-400'
      : 'text-slate-200';

  return (
    <section className="bg-[#111827] border border-slate-800 rounded-lg p-5 flex flex-col gap-5">
      <div className="flex items-center justify-between gap-4 pb-4 border-b border-slate-800">
        <div>
          <h2 className="text-base font-semibold text-slate-100">
            Single-Direction Basket Profit Manager
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            {activeBasket?.tradeAdjustmentNote ||
              directionLockReason ||
              lastExecutionEvent ||
              'Strict single-direction mode — one directional basket at a time'}
          </p>
        </div>
        <button
          type="button"
          onClick={onCloseAll}
          disabled={!canControl || !activeBasket || activeBasket.positionCount === 0}
          className="px-3.5 py-2 text-xs font-medium rounded-md border border-rose-500/40 text-rose-300 hover:bg-rose-500/10 disabled:opacity-40 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0"
        >
          Close Strategy Basket
        </button>
      </div>

      {/* STRICT BASKET PROFIT CLOSING RULE BANNER */}
      <div className="bg-emerald-950/40 border border-emerald-500/40 rounded-md p-3 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex items-center gap-2.5">
          <span className="w-2.5 h-2.5 rounded-full bg-emerald-400 animate-pulse shrink-0" />
          <div>
            <span className="font-bold text-emerald-300 tracking-wide">
              STRICT BASKET PROFIT TARGET: ${strictRate.toFixed(2)} PER 0.01 LOT
            </span>
            <span className="text-emerald-400/80 ml-2">
              Formula: (Total Lots / 0.01) × ${strictRate.toFixed(2)} · Never closes profitable basket below target · Margin Emergency Override Active
            </span>
          </div>
        </div>
        <div className="flex items-center gap-2 font-mono text-[11px]">
          <span className="px-2.5 py-0.5 rounded bg-emerald-900/60 border border-emerald-500/40 text-emerald-200 font-semibold">
            {closingStatusDisplay}
          </span>
          {activeBasket?.holdTrendActive && (
            <span className="px-2.5 py-0.5 rounded bg-amber-900/60 border border-amber-500/40 text-amber-200 font-semibold">
              TREND HOLD: ACTIVE
            </span>
          )}
        </div>
      </div>

      {activeBasket && (activeBasket.lastManagementAction || activeBasket.structuralInvalidationPrice || activeBasket.trendExitStage) && (
        <div className="bg-[#090D16] border border-slate-800 rounded-md p-2.5 flex flex-wrap items-center justify-between gap-2 text-xs font-mono">
          <div className="flex flex-wrap items-center gap-3 text-slate-300">
            <div>
              <span className="text-amber-400 font-semibold">ACTION:</span>{' '}
              <span>{activeBasket.lastManagementAction || 'Monitoring Structure'}</span>
            </div>
            {activeBasket.trendExitStage && (
              <div>
                <span className="text-sky-400 font-semibold">STAGE:</span>{' '}
                <span className="text-sky-200">{activeBasket.trendExitStage}</span>
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-3 text-slate-400">
            {activeBasket.atrTargetPrice && (
              <div>
                ATR Target: <strong className="text-emerald-300 font-mono">${activeBasket.atrTargetPrice.toFixed(3)}</strong>
              </div>
            )}
            {activeBasket.swingStopPrice && (
              <div>
                Swing Stop: <strong className="text-rose-300 font-mono">${activeBasket.swingStopPrice.toFixed(3)}</strong>
              </div>
            )}
            {activeBasket.structuralInvalidationPrice && (
              <div>
                Structural Invalidation: <strong className="text-slate-100 font-mono">${activeBasket.structuralInvalidationPrice.toFixed(3)}</strong>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Never-Idle Autonomous Engine & 10s Market-Study Status Bar */}
      {neverIdleStatus && (
        <div className="bg-[#090D16] border border-slate-800 rounded-md p-3 flex flex-col gap-2 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-3 font-mono text-[11px]">
              <span className="text-slate-300">
                ENGINE: <strong className={neverIdleStatus.engine === 'ALWAYS ON' ? 'text-emerald-400' : 'text-rose-400'}>{neverIdleStatus.engine}</strong>
              </span>
              <span className="text-slate-600">·</span>
              <span className="text-slate-300">
                MONITORING: <strong className={neverIdleStatus.marketMonitoring === 'ACTIVE' ? 'text-emerald-400' : 'text-rose-400'}>{neverIdleStatus.marketMonitoring}</strong>
              </span>
              <span className="text-slate-600">·</span>
              <span className="text-slate-300">
                API: <strong className={neverIdleStatus.apiConnection === 'CONNECTED' ? 'text-emerald-400' : 'text-rose-400'}>{neverIdleStatus.apiConnection}</strong>
              </span>
              <span className="text-slate-600">·</span>
              <span className="text-slate-300">
                PERMISSION: <strong className={neverIdleStatus.tradingPermission === 'ENABLED' ? 'text-emerald-400' : 'text-amber-400'}>{neverIdleStatus.tradingPermission}</strong>
              </span>
            </div>
            <div className="font-mono text-[11px]">
              {neverIdleStatus.studyStatus === 'STUDYING' ? (
                <span className="text-amber-300 font-semibold">
                  MARKET STUDY COOLDOWN: {neverIdleStatus.studyCooldownRemainingSec ?? 0}s / {riskConfig.studyCooldownSec ?? 10}s BEFORE ENTRY
                </span>
              ) : neverIdleStatus.studyStatus === 'IN_BASKET' ? (
                <span className="text-emerald-400 font-semibold">BASKET ACTIVE ({neverIdleStatus.openPositionsCountText})</span>
              ) : neverIdleStatus.studyStatus === 'READY' ? (
                <span className="text-emerald-400 font-semibold">STUDY COMPLETE · READY FOR ENTRY</span>
              ) : (
                <span className="text-slate-400">ENGINE PAUSED</span>
              )}
            </div>
          </div>
          {neverIdleStatus.priceStructureSummary && (
            <div className="text-[11px] font-mono text-slate-400 border-t border-slate-800/80 pt-1.5">
              Structure: <span className="text-slate-200">{neverIdleStatus.priceStructureSummary}</span>
            </div>
          )}
        </div>
      )}

      {/* Coordinated 5-Position Basket & Balance-Based Sizing Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2.5">
        <div className="bg-[#090D16] border border-slate-800 rounded-md p-2.5">
          <div className="text-[11px] text-slate-400">Account Balance</div>
          <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-slate-100">
            ${sizingCapital ? sizingCapital.toFixed(2) : '—'}
          </div>
        </div>
        <div className="bg-[#090D16] border border-slate-800 rounded-md p-2.5">
          <div className="text-[11px] text-slate-400">Reference Formula</div>
          <div className="mt-1 text-xs font-semibold font-mono text-amber-400">
            ${refCap} = {refLot}L/order
          </div>
        </div>
        <div className="bg-[#090D16] border border-slate-800 rounded-md p-2.5">
          <div className="text-[11px] text-slate-400">Calculated Lot/Order</div>
          <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-emerald-400">
            {lotPerOrder.toFixed(2)} lot
          </div>
        </div>
        <div className="bg-[#090D16] border border-slate-800 rounded-md p-2.5">
          <div className="text-[11px] text-slate-400">Simultaneous Orders</div>
          <div className="mt-1 text-sm font-semibold font-mono text-slate-200">
            {simultaneousCount} Orders
          </div>
        </div>
        <div className="bg-[#090D16] border border-slate-800 rounded-md p-2.5">
          <div className="text-[11px] text-slate-400">Total Basket Volume</div>
          <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-slate-100">
            {totalBasketVolume.toFixed(2)} lots
          </div>
        </div>
        <div className="bg-[#090D16] border border-slate-800 rounded-md p-2.5">
          <div className="text-[11px] text-slate-400">Est. Margin (5x)</div>
          <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-amber-300">
            ${estMarginReq.toFixed(2)}
          </div>
        </div>
        <div className="bg-[#090D16] border border-slate-800 rounded-md p-2.5">
          <div className="text-[11px] text-slate-400">Available Margin</div>
          <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-slate-200">
            ${availMargin.toFixed(2)}
          </div>
        </div>
        <div className="bg-[#090D16] border border-slate-800 rounded-md p-2.5">
          <div className="text-[11px] text-slate-400">Confirmation Count</div>
          <div className="mt-1 text-xs font-semibold font-mono text-emerald-400 truncate">
            {executionConfirmationCount || (activeBasket ? `${activeBasket.positionCount}/${simultaneousCount} confirmed` : `0/${simultaneousCount} (FLAT)`)}
          </div>
        </div>
      </div>

      {/* Strict Single-Direction Lock & Basket Identity Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        <div className="bg-[#090D16] border border-slate-800 rounded-md p-3">
          <div className="text-[11px] text-slate-400">Active Direction</div>
          <div className={`mt-1 text-base font-semibold font-mono ${dirColor}`}>
            {activeDirection} MODE
          </div>
        </div>
        <div className="bg-[#090D16] border border-slate-800 rounded-md p-3">
          <div className="text-[11px] text-slate-400">Direction Lock</div>
          <div className={`mt-1 text-base font-semibold font-mono ${lockColor}`}>
            {directionLockStatus}
          </div>
        </div>
        <div className="bg-[#090D16] border border-slate-800 rounded-md p-3">
          <div className="text-[11px] text-slate-400">Basket Identifier</div>
          <div className="mt-1 text-sm font-semibold font-mono text-slate-200 truncate">
            {basketIdDisplay}
          </div>
        </div>
        <div className="bg-[#090D16] border border-slate-800 rounded-md p-3">
          <div className="text-[11px] text-slate-400">BUY Positions</div>
          <div className="mt-1 text-base font-semibold font-mono tabular-nums text-emerald-400">
            {activeBasket?.buyCount ?? buyCount}
          </div>
        </div>
        <div className="bg-[#090D16] border border-slate-800 rounded-md p-3">
          <div className="text-[11px] text-slate-400">SELL Positions</div>
          <div className="mt-1 text-base font-semibold font-mono tabular-nums text-rose-400">
            {activeBasket?.sellCount ?? sellCount}
          </div>
        </div>
        <div className="bg-[#090D16] border border-slate-800 rounded-md p-3">
          <div className="text-[11px] text-slate-400">Basket Closure Status</div>
          <div className={`mt-1 text-sm font-semibold font-mono truncate ${closureColor}`}>
            {basketClosureStatus}
          </div>
        </div>
      </div>

      {/* Owner-Controlled Session Banner (No Daily Loss/Profit Limits) */}
      <div className="bg-[#090D16] border border-slate-800/90 rounded-md p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="text-slate-300 font-medium">
          Session Control:{' '}
          <strong className="text-amber-400">
            Owner Start / Stop Only — No Daily Loss Limit &amp; No Daily Profit Limit
          </strong>
        </span>
        <span className="font-mono tabular-nums text-slate-400">
          Margin Emergency Guard: &lt; {riskConfig?.emergencyMarginFloorPct ?? 150}% Floor Active
        </span>
      </div>

      {/* Primary Strict Basket Volume, Target Profit, Current Net Profit & Closing Status */}
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-4">
        <div>
          <div className="text-xs text-slate-400">Basket Volume</div>
          <div className="mt-1 text-xl font-semibold font-mono tabular-nums text-slate-100">
            {activeBasket ? `${activeBasketVolume.toFixed(2)} lots` : `${projectedBasketVolume.toFixed(2)}L next`}
          </div>
          <div className="text-[11px] font-mono text-slate-500">
            {activeBasket ? `${activeBasket.positionCount} open legs` : 'FLAT'}
          </div>
        </div>
        <div>
          <div className="text-xs text-slate-400">Target Profit ($0.50/0.01L)</div>
          <div className="mt-1 text-xl font-semibold font-mono tabular-nums text-emerald-300">
            +${target.toFixed(2)}
          </div>
          <div className="text-[11px] font-mono text-slate-500">
            ({targetLotsBasis.toFixed(2)}L / 0.01) × ${strictRate.toFixed(2)}
          </div>
        </div>
        <div>
          <div className="text-xs text-slate-400">Current Net Profit</div>
          <div
            className={`mt-1 text-2xl font-semibold font-mono tabular-nums ${
              net >= target ? 'text-emerald-400' : net >= 0 ? 'text-amber-300' : 'text-rose-400'
            }`}
          >
            {net >= 0 ? `+$${net.toFixed(2)}` : `-$${Math.abs(net).toFixed(2)}`}
          </div>
          <div className="text-[11px] font-mono text-slate-500">After comm, swap &amp; exit</div>
        </div>
        <div>
          <div className="text-xs text-slate-400">Closing Status</div>
          <div
            className={`mt-1 text-sm font-semibold font-mono uppercase ${
              closingStatusDisplay === 'TARGET_REACHED' || closingStatusDisplay === 'CLOSED_VERIFIED'
                ? 'text-emerald-400'
                : closingStatusDisplay === 'EMERGENCY_PROTECT' || closingStatusDisplay === 'RECOVERY_REQUIRED'
                ? 'text-rose-400'
                : 'text-amber-300'
            }`}
          >
            {closingStatusDisplay}
          </div>
          <div className="text-[11px] font-mono text-slate-500">
            {net >= target && activeBasket ? 'Exness sync & close armed' : activeBasket ? 'Holding until target' : 'Awaiting entry'}
          </div>
        </div>
        <div>
          <div className="text-xs text-slate-400">Peak Observed</div>
          <div className="mt-1 text-xl font-medium font-mono tabular-nums text-amber-400">
            ${(activeBasket?.peakProfit ?? 0).toFixed(2)}
          </div>
          <div className="text-[11px] font-mono text-slate-500">
            {proFloor !== null ? `Floor +$${proFloor.toFixed(2)}` : 'Margin guard active'}
          </div>
        </div>
      </div>

      {/* Progress to Target & 6-Step Profit-Lock Ladder */}
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400 mb-1.5">
          <span>
            Exit Rule:{' '}
            <strong
              className={
                enforceStrict || closeOnAnyProfit || activeBasket?.breakevenActive || activeBasket?.trailingActive
                  ? 'text-emerald-400'
                  : 'text-slate-300'
              }
            >
              {enforceStrict && riskConfig?.closeAtStrictMinTarget !== false
                ? `CLOSE ENTIRE BASKET AT NET PROFIT >= +$${target.toFixed(2)} (${targetLotsBasis.toFixed(2)}L @ $${strictRate.toFixed(2)}/0.01L) · Emergency Cap -$${maxLoss.toFixed(2)}`
                : closeOnAnyProfit
                ? `CLOSE IMMEDIATELY ON PROFIT >= +$${target.toFixed(2)}`
                : enableBreakeven || enableTrailing
                ? activeBasket?.breakevenActive || activeBasket?.trailingActive
                  ? `${profitStepLabel} · LOCKED +$${(proFloor ?? 0).toFixed(2)} (NO-LOSS ZONE)`
                  : `CORE TP +$${target.toFixed(2)} / SL -$${maxLoss.toFixed(2)} · PRO Floor >= +$${strictCalculatedTarget.toFixed(2)} (Trail @ +$${trailingActivation.toFixed(2)})`
                : `CORE TP +$${target.toFixed(2)} / SL -$${maxLoss.toFixed(2)}`}
            </strong>
          </span>
          <span className="font-mono tabular-nums">{progressPct.toFixed(0)}% of Target</span>
        </div>
        <div className="w-full h-2 bg-[#090D16] rounded overflow-hidden border border-slate-800">
          <div
            className={`h-full transition-all duration-200 ${
              net >= 0 ? 'bg-emerald-500' : 'bg-rose-500'
            }`}
            style={{ width: `${progressPct}%` }}
          />
        </div>
        {!closeOnAnyProfit && (
          <div className="mt-2 grid grid-cols-6 gap-1 text-[10px] font-mono">
            {[
              [1, 'S1: PRO >$0'],
              [2, 'S2: 10% TP'],
              [3, 'S3: 22% TP'],
              [4, 'S4: 38% TP'],
              [5, 'S5: 56% TP'],
              [6, 'S6: 74% TP'],
            ].map(([idx, lbl]) => {
              const reached = profitStep >= Number(idx);
              return (
                <div
                  key={idx}
                  className={`px-1.5 py-1 rounded border text-center truncate ${
                    reached
                      ? 'bg-emerald-500/20 border-emerald-500/60 text-emerald-300 font-semibold'
                      : 'bg-[#090D16] border-slate-800 text-slate-500'
                  }`}
                >
                  {lbl}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Exact Monetary Cost Breakdown */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-3 border-t border-slate-800 text-xs font-mono tabular-nums">
        <div>
          <span className="text-slate-500 block">Gross Floating</span>
          <span className="text-slate-200">
            ${(activeBasket?.floatingProfit ?? 0).toFixed(2)}
          </span>
        </div>
        <div>
          <span className="text-slate-500 block">Swap Accrued</span>
          <span className="text-slate-200">
            ${(activeBasket?.totalSwap ?? 0).toFixed(2)}
          </span>
        </div>
        <div>
          <span className="text-slate-500 block">Commission</span>
          <span className="text-rose-300">
            -${(activeBasket?.totalCommission ?? 0).toFixed(2)}
          </span>
        </div>
        <div>
          <span className="text-slate-500 block">Est. Exit Cost</span>
          <span className="text-rose-300">
            -${(activeBasket?.estimatedExitCosts ?? 0).toFixed(2)}
          </span>
        </div>
      </div>

      {/* 14-State Machine Matrix */}
      <div className="pt-3 border-t border-slate-800">
        <div className="flex items-center justify-between text-xs text-slate-400 mb-2">
          <span>Autonomous State Machine</span>
          <span className="font-mono text-amber-400 font-medium">{engineState}</span>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-1.5">
          {ALL_STATES.map((st) => {
            const active = st === engineState;
            const isDanger = st === 'EMERGENCY_STOP' || st === 'RECOVERING';
            return (
              <div
                key={st}
                className={`px-2 py-1.5 rounded text-[11px] font-mono truncate border ${
                  active
                    ? isDanger
                      ? 'bg-rose-500/20 border-rose-500 text-rose-200 font-semibold'
                      : 'bg-amber-500/15 border-amber-500 text-amber-300 font-semibold'
                    : 'bg-[#090D16] border-slate-800/80 text-slate-500'
                }`}
                title={st}
              >
                {st}
              </div>
            );
          })}
        </div>
      </div>

      {/* Last Realized Basket */}
      {recentBaskets.length > 0 && (
        <div className="pt-3 border-t border-slate-800">
          <div className="text-xs text-slate-400 mb-2">Recent Basket Ledger</div>
          <div className="divide-y divide-slate-800/80 text-xs font-mono tabular-nums">
            {recentBaskets.slice(0, 4).map((b) => (
              <div key={b.basketId} className="py-2 flex items-center justify-between gap-4">
                <span className="text-slate-300">
                  {b.basketId} ({b.direction ?? (b.buyCount > 0 && b.sellCount === 0 ? 'BUY' : b.sellCount > 0 && b.buyCount === 0 ? 'SELL' : 'FLAT')})
                </span>
                <span className="text-slate-400">{b.status} · {b.positionCount} legs</span>
                <span
                  className={
                    (b.realizedProfit ?? b.netProfit) >= 0 ? 'text-emerald-400' : 'text-rose-400'
                  }
                >
                  {(b.realizedProfit ?? b.netProfit) >= 0 ? '+' : ''}$
                  {(b.realizedProfit ?? b.netProfit).toFixed(2)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
};
