import React from 'react';
import type {
  MarketStructureEvent,
  MarketTick,
  MultiTimeframeIntelligence,
  PriceZone,
  Timeframe,
} from '../types.ts';

interface Props {
  intelligence: MultiTimeframeIntelligence | null;
  tick: MarketTick | null;
  feedStatus?: {
    connected: boolean;
    source: string;
    lastUpdatedAt: number | null;
    resolvedSymbol: string;
    bidAskCandlesSupported: boolean;
    staleWarning: string | null;
  };
  selectedTimeframe: Timeframe;
  onSelectTimeframe: (tf: Timeframe) => void;
}

export const MarketStructurePanel: React.FC<Props> = ({
  intelligence,
  tick,
  feedStatus,
  selectedTimeframe,
  onSelectTimeframe,
}) => {
  const dirColor = (dir: string) =>
    dir === 'BULLISH' || dir === 'BUY_READY'
      ? 'text-emerald-400'
      : dir === 'BEARISH' || dir === 'SELL_READY'
      ? 'text-rose-400'
      : 'text-amber-300';

  const updatedStr = feedStatus?.lastUpdatedAt
    ? new Date(feedStatus.lastUpdatedAt).toISOString().slice(11, 19) + ' UTC'
    : 'Awaiting update';

  const selectedStruct = intelligence?.perTimeframe[selectedTimeframe] ?? null;

  return (
    <section className="bg-[#111827] border border-slate-800 rounded-lg p-5">
      <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-slate-800">
        <div>
          <h2 className="text-base font-semibold text-slate-100">
            XAUUSD Multi-Timeframe Market Structure Engine
          </h2>
          <p className="mt-0.5 text-xs text-slate-400">
            Non-repainting closed-candle BOS, CHoCH, Supply/Demand, Order Blocks, FVGs, and Liquidity Sweeps across M15, M10, M5, M3, and M1.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs font-mono text-slate-400 tabular-nums">
          <span>
            Symbol <strong className="text-slate-100">{feedStatus?.resolvedSymbol ?? 'XAUUSD'}</strong>
          </span>
          <span aria-hidden="true">·</span>
          <span>
            Updated <strong className="text-slate-200">{updatedStr}</strong>
          </span>
          <span aria-hidden="true">·</span>
          <span className={feedStatus?.connected ? 'text-emerald-400' : 'text-rose-400'}>
            {feedStatus?.connected ? 'Exness Stream Live' : 'Feed Disconnected'}
          </span>
        </div>
      </div>

      {/* Multi-Timeframe Hierarchy Summary (M15 -> M10/M5 -> M3 -> M1) */}
      <div className="mt-4 grid grid-cols-2 lg:grid-cols-5 gap-4 pb-4 border-b border-slate-800 text-xs">
        <div>
          <div className="text-slate-400">M15 Macro Direction</div>
          <div className={`mt-1 text-sm font-semibold font-mono ${dirColor(intelligence?.macroDirection ?? 'RANGING')}`}>
            {intelligence?.macroDirection ?? 'COLLECTING'}
          </div>
        </div>
        <div>
          <div className="text-slate-400">M10 & M5 Structure</div>
          <div className={`mt-1 text-sm font-semibold font-mono ${dirColor(intelligence?.structureConfirmation ?? 'NEUTRAL')}`}>
            {intelligence?.structureConfirmation ?? 'COLLECTING'}
          </div>
        </div>
        <div>
          <div className="text-slate-400">M3 Setup Confirmation</div>
          <div className={`mt-1 text-sm font-semibold font-mono ${dirColor(intelligence?.setupConfirmation ?? 'WAIT')}`}>
            {intelligence?.setupConfirmation ?? 'WAIT'}
          </div>
        </div>
        <div>
          <div className="text-slate-400">M1 Execution Trigger</div>
          <div className={`mt-1 text-sm font-semibold font-mono ${dirColor(intelligence?.executionTrigger ?? 'SCANNING')}`}>
            {intelligence?.executionTrigger ?? 'SCANNING'}
          </div>
        </div>
        <div>
          <div className="text-slate-400">MTF Confluence</div>
          <div className={`mt-1 text-sm font-semibold font-mono tabular-nums ${dirColor(intelligence?.overallBias ?? 'NEUTRAL')}`}>
            {intelligence ? `${intelligence.overallBias} (${intelligence.confluenceScore > 0 ? `+${intelligence.confluenceScore}` : intelligence.confluenceScore})` : '—'}
          </div>
        </div>
      </div>

      {/* Selected Timeframe Inspector + Non-Repainting Alerts & Zones */}
      <div className="mt-4 grid grid-cols-1 lg:grid-cols-3 gap-6 text-xs">
        {/* Column 1: Timeframe Breakdown */}
        <div>
          <div className="flex items-center justify-between mb-2">
            <h3 className="font-semibold text-slate-200">
              {selectedTimeframe} Structure Detail
            </h3>
            <div className="flex items-center gap-1">
              {(['M15', 'M10', 'M5', 'M3', 'M1'] as Timeframe[]).map((tf) => (
                <button
                  key={tf}
                  type="button"
                  onClick={() => onSelectTimeframe(tf)}
                  className={`px-2 py-0.5 rounded font-mono text-[11px] ${
                    selectedTimeframe === tf
                      ? 'bg-amber-500 text-slate-950 font-semibold'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {tf}
                </button>
              ))}
            </div>
          </div>

          {selectedStruct ? (
            <div className="flex flex-col gap-2 font-mono tabular-nums text-[11px] text-slate-300">
              <div className="flex justify-between">
                <span className="text-slate-400 font-sans">Trend / Swing Sequence</span>
                <span className={dirColor(selectedStruct.bias)}>
                  {selectedStruct.bias} ({selectedStruct.sequence})
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400 font-sans">Last Confirmed High / Low</span>
                <span>
                  {selectedStruct.lastSwingHigh?.toFixed(3) ?? '—'} / {selectedStruct.lastSwingLow?.toFixed(3) ?? '—'}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400 font-sans">Last BOS</span>
                <span>{selectedStruct.lastBos ? `${selectedStruct.lastBos.label} @ ${selectedStruct.lastBos.price.toFixed(3)}` : 'None'}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400 font-sans">Last CHoCH</span>
                <span>{selectedStruct.lastChoch ? `${selectedStruct.lastChoch.label} @ ${selectedStruct.lastChoch.price.toFixed(3)}` : 'None'}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400 font-sans">Liquidity Sweep</span>
                <span>{selectedStruct.lastSweep ? `${selectedStruct.lastSweep.label} @ ${selectedStruct.lastSweep.price.toFixed(3)}` : 'None'}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400 font-sans">Candle Trigger</span>
                <span>{selectedStruct.lastCandlePattern ? `${selectedStruct.lastCandlePattern.label} @ ${selectedStruct.lastCandlePattern.price.toFixed(3)}` : 'None'}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400 font-sans">Support / Resistance</span>
                <span>
                  {selectedStruct.supportLevels.slice(-1)[0]?.toFixed(3) ?? '—'} /{' '}
                  {selectedStruct.resistanceLevels.slice(-1)[0]?.toFixed(3) ?? '—'}
                </span>
              </div>
              {tick && (
                <div className="flex justify-between pt-1 border-t border-slate-800/80">
                  <span className="text-slate-400 font-sans">Bid / Ask / Spread</span>
                  <span className="text-amber-400">
                    {tick.bid.toFixed(3)} / {tick.ask.toFixed(3)} ({tick.spreadPoints} pts)
                  </span>
                </div>
              )}
            </div>
          ) : (
            <div className="text-slate-500">Collecting closed candles for {selectedTimeframe}...</div>
          )}
        </div>

        {/* Column 2: BOS / CHoCH / Liquidity Sweep Notifications */}
        <div>
          <h3 className="font-semibold text-slate-200 mb-2">
            BOS, CHoCH & Sweep Notifications
          </h3>
          <div className="max-h-[200px] overflow-y-auto divide-y divide-slate-800/70">
            {(intelligence?.recentAlerts ?? []).length === 0 ? (
              <div className="text-slate-500 py-2">Awaiting structural break events...</div>
            ) : (
              intelligence!.recentAlerts.slice(0, 12).map((ev: MarketStructureEvent) => (
                <div key={ev.id} className="py-1.5 flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-slate-200 truncate">
                      <span className={`font-mono font-semibold ${dirColor(ev.direction)}`}>
                        {ev.timeframe} {ev.label}
                      </span>{' '}
                      <span className="text-slate-400">@ {ev.price.toFixed(3)}</span>
                    </div>
                    <div className="text-[11px] text-slate-500 truncate">{ev.description}</div>
                  </div>
                  <div className="text-right font-mono text-[10px] shrink-0">
                    <div className={ev.status === 'CONFIRMED' ? 'text-emerald-400' : 'text-amber-400'}>
                      {ev.status}
                    </div>
                    <div className="text-slate-500">
                      {new Date(ev.timestamp).toISOString().slice(11, 16)}
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Column 3: Supply/Demand, Order Blocks, FVGs, Liquidity */}
        <div>
          <h3 className="font-semibold text-slate-200 mb-2">
            Active Zones (S&D · Order Blocks · FVG · Liquidity)
          </h3>
          <div className="max-h-[200px] overflow-y-auto divide-y divide-slate-800/70">
            {(intelligence?.activeZones ?? []).length === 0 ? (
              <div className="text-slate-500 py-2">Scanning unmitigated institutional zones...</div>
            ) : (
              intelligence!.activeZones.slice(0, 12).map((z: PriceZone) => {
                const isBull =
                  z.kind === 'DEMAND' ||
                  z.kind === 'ORDER_BLOCK_BULL' ||
                  z.kind === 'FVG_BULL' ||
                  z.kind === 'LIQUIDITY_SSL';
                return (
                  <div key={z.id} className="py-1.5 flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className={`font-mono text-[11px] font-medium truncate ${isBull ? 'text-emerald-400' : 'text-rose-400'}`}>
                        {z.timeframe} · {z.kind.replace(/_/g, ' ')}
                      </div>
                      <div className="text-[11px] text-slate-400 font-mono tabular-nums">
                        {z.priceLow.toFixed(3)} – {z.priceHigh.toFixed(3)}
                      </div>
                    </div>
                    <span className="text-[10px] font-mono text-slate-400 shrink-0">
                      {z.status}
                    </span>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>
    </section>
  );
};
