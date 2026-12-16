import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CandlestickSeries,
  ColorType,
  createChart,
  createSeriesMarkers,
  CrosshairMode,
  LineSeries,
  LineStyle,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import type {
  Candle,
  MarketStructureEvent,
  PositionRecord,
  Timeframe,
  TimeframeIndicators,
  TimeframeStructure,
} from '../types.ts';

interface Props {
  timeframe: Timeframe;
  onTimeframeChange: (tf: Timeframe) => void;
  candles: Candle[];
  indicators: TimeframeIndicators | null;
  allIndicators?: Record<Timeframe, TimeframeIndicators | null>;
  structure?: TimeframeStructure | null;
  openPositions: PositionRecord[];
  currentBid?: number;
  currentAsk?: number;
  spreadPoints?: number;
  digits?: number;
  resolvedSymbol?: string;
  bidAskCandlesSupported?: boolean;
  feedConnected?: boolean;
  staleWarning?: string | null;
  structuralInvalidationPrice?: number | null;
}

function calcEma(values: number[], period: number): number[] {
  if (values.length === 0) return [];
  const k = 2 / (period + 1);
  const out = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

export const CandlestickChart: React.FC<Props> = ({
  timeframe,
  onTimeframeChange,
  candles,
  indicators,
  allIndicators,
  structure,
  openPositions,
  currentBid,
  currentAsk,
  spreadPoints,
  digits = 3,
  resolvedSymbol = 'XAUUSD',
  bidAskCandlesSupported = false,
  feedConnected = true,
  staleWarning = null,
  structuralInvalidationPrice = null,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<'Candlestick', Time> | null>(null);
  const ema9SeriesRef = useRef<ISeriesApi<'Line', Time> | null>(null);
  const ema21SeriesRef = useRef<ISeriesApi<'Line', Time> | null>(null);
  const ema50SeriesRef = useRef<ISeriesApi<'Line', Time> | null>(null);
  const markersPluginRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const priceLinesRef = useRef<IPriceLine[]>([]);
  const lastTfRef = useRef<Timeframe>(timeframe);

  const [priceType, setPriceType] = useState<'bid' | 'ask'>('bid');
  const [crosshairBar, setCrosshairBar] = useState<{
    open: number;
    high: number;
    low: number;
    close: number;
    time: number;
  } | null>(null);

  const precision = Math.max(3, digits);
  const minMove = Number(Math.pow(10, -precision).toFixed(precision));

  const sortedCandles = useMemo(() => {
    const map = new Map<number, Candle>();
    for (const c of candles) {
      if (c.time > 0 && c.close > 0) {
        map.set(Math.floor(c.time / 1000), c);
      }
    }
    return Array.from(map.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, c]) => c);
  }, [candles]);

  // Mount TradingView Lightweight Charts once
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const chart = createChart(el, {
      layout: {
        background: { type: ColorType.Solid, color: '#0B111E' },
        textColor: '#94A3B8',
        fontFamily: 'JetBrains Mono, ui-monospace, monospace',
        fontSize: 11,
      },
      grid: {
        vertLines: { color: '#1E293B' },
        horzLines: { color: '#1E293B' },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
      },
      rightPriceScale: {
        borderColor: '#1E293B',
        scaleMargins: { top: 0.12, bottom: 0.12 },
      },
      timeScale: {
        borderColor: '#1E293B',
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 6,
      },
      handleScroll: {
        mouseWheel: true,
        pressedMouseMove: true,
        horzTouchDrag: true,
        vertTouchDrag: true,
      },
      handleScale: {
        axisPressedMouseMove: true,
        mouseWheel: true,
        pinch: true,
      },
      width: el.clientWidth,
      height: 360,
    });

    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: '#22C55E',
      downColor: '#EF4444',
      borderVisible: false,
      wickUpColor: '#22C55E',
      wickDownColor: '#EF4444',
      priceFormat: { type: 'price', precision, minMove },
    });

    const ema9Series = chart.addSeries(LineSeries, {
      color: '#F59E0B',
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: false,
    });

    const ema21Series = chart.addSeries(LineSeries, {
      color: '#38BDF8',
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: false,
    });

    const ema50Series = chart.addSeries(LineSeries, {
      color: '#A855F7',
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: false,
    });

    const markersPlugin = createSeriesMarkers(candleSeries, []);

    chart.subscribeCrosshairMove((param) => {
      if (!param.time || !param.seriesData) {
        setCrosshairBar(null);
        return;
      }
      const data = param.seriesData.get(candleSeries) as
        | { open?: number; high?: number; low?: number; close?: number }
        | undefined;
      if (data && typeof data.open === 'number' && typeof data.close === 'number') {
        setCrosshairBar({
          open: data.open,
          high: data.high ?? data.close,
          low: data.low ?? data.close,
          close: data.close,
          time: Number(param.time) * 1000,
        });
      } else {
        setCrosshairBar(null);
      }
    });

    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.floor(entry.contentRect.width);
        if (w > 100) {
          chart.applyOptions({ width: w });
        }
      }
    });
    ro.observe(el);

    chartRef.current = chart;
    candleSeriesRef.current = candleSeries;
    ema9SeriesRef.current = ema9Series;
    ema21SeriesRef.current = ema21Series;
    ema50SeriesRef.current = ema50Series;
    markersPluginRef.current = markersPlugin;

    return () => {
      ro.disconnect();
      chart.remove();
      chartRef.current = null;
      candleSeriesRef.current = null;
      ema9SeriesRef.current = null;
      ema21SeriesRef.current = null;
      ema50SeriesRef.current = null;
      markersPluginRef.current = null;
      priceLinesRef.current = [];
    };
  }, [precision, minMove]);

  // Update candles, EMAs, S/R lines, open positions, and structure markers
  useEffect(() => {
    const candleSeries = candleSeriesRef.current;
    const ema9Series = ema9SeriesRef.current;
    const ema21Series = ema21SeriesRef.current;
    const ema50Series = ema50SeriesRef.current;
    if (!candleSeries || !ema9Series || !ema21Series || !ema50Series) return;

    const useAsk = priceType === 'ask' && bidAskCandlesSupported;
    const mapped = sortedCandles.map((c) => {
      const open = useAsk && c.askOpen ? c.askOpen : c.open;
      const high = useAsk && c.askHigh ? c.askHigh : c.high;
      const low = useAsk && c.askLow ? c.askLow : c.low;
      const close = useAsk && c.askClose ? c.askClose : c.close;
      return {
        time: Math.floor(c.time / 1000) as UTCTimestamp,
        open,
        high,
        low,
        close,
      };
    });

    candleSeries.setData(mapped);

    const closes = mapped.map((m) => m.close);
    const e9 = calcEma(closes, 9);
    const e21 = calcEma(closes, 21);
    const e50 = calcEma(closes, 50);

    ema9Series.setData(mapped.map((m, i) => ({ time: m.time, value: Number(e9[i].toFixed(precision)) })));
    ema21Series.setData(mapped.map((m, i) => ({ time: m.time, value: Number(e21[i].toFixed(precision)) })));
    ema50Series.setData(mapped.map((m, i) => ({ time: m.time, value: Number(e50[i].toFixed(precision)) })));

    // Clear prior price lines cleanly
    for (const pl of priceLinesRef.current) {
      try {
        candleSeries.removePriceLine(pl);
      } catch {
        // ignore already removed
      }
    }
    priceLinesRef.current = [];

    const addLine = (
      price: number,
      color: string,
      title: string,
      style: LineStyle = LineStyle.Dashed
    ) => {
      if (!Number.isFinite(price) || price <= 0) return;
      const line = candleSeries.createPriceLine({
        price,
        color,
        lineWidth: 1,
        lineStyle: style,
        axisLabelVisible: true,
        title,
      });
      priceLinesRef.current.push(line);
    };

    // Automatic Support & Resistance
    if (indicators) {
      addLine(indicators.resistance, '#EF4444', 'RES', LineStyle.Dashed);
      addLine(indicators.support, '#22C55E', 'SUP', LineStyle.Dashed);
    }
    if (structure) {
      structure.resistanceLevels.slice(-2).forEach((r, idx) => {
        if (!indicators || Math.abs(r - indicators.resistance) > 0.1) {
          addLine(r, '#F87171', `R${idx + 1}`, LineStyle.Dotted);
        }
      });
      structure.supportLevels.slice(-2).forEach((s, idx) => {
        if (!indicators || Math.abs(s - indicators.support) > 0.1) {
          addLine(s, '#4ADE80', `S${idx + 1}`, LineStyle.Dotted);
        }
      });
    }

    // Current Ask line
    if (typeof currentAsk === 'number' && currentAsk > 0) {
      addLine(currentAsk, '#38BDF8', 'ASK', LineStyle.SparseDotted);
    }

    // Structural Invalidation line
    if (typeof structuralInvalidationPrice === 'number' && structuralInvalidationPrice > 0) {
      addLine(structuralInvalidationPrice, '#F59E0B', 'INVAL', LineStyle.LargeDashed);
    }

    // Open position entries
    openPositions.slice(0, 6).forEach((pos, idx) => {
      addLine(
        pos.entryPrice,
        pos.direction === 'BUY' ? '#10B981' : '#FB7185',
        `${pos.direction} #${idx + 1}`,
        LineStyle.Solid
      );
      if (pos.stopLoss > 0) addLine(pos.stopLoss, '#EF4444', 'SL', LineStyle.Dotted);
      if (pos.takeProfit > 0) addLine(pos.takeProfit, '#22C55E', 'TP', LineStyle.Dotted);
    });

    // Non-repainting BOS/CHoCH/Sweep markers
    if (markersPluginRef.current && structure) {
      const candleTimes = new Set(mapped.map((m) => Number(m.time)));
      const markers: SeriesMarker<Time>[] = structure.events
        .filter(
          (ev: MarketStructureEvent) =>
            ev.status === 'CONFIRMED' &&
            (ev.type === 'BOS_BULLISH' ||
              ev.type === 'BOS_BEARISH' ||
              ev.type === 'CHOCH_BULLISH' ||
              ev.type === 'CHOCH_BEARISH' ||
              ev.type === 'LIQUIDITY_SWEEP_HIGH' ||
              ev.type === 'LIQUIDITY_SWEEP_LOW')
        )
        .map((ev) => {
          const ts = Math.floor(ev.timestamp / 1000);
          return { ev, ts };
        })
        .filter(({ ts }) => candleTimes.has(ts))
        .slice(-14)
        .map(({ ev, ts }) => ({
          time: ts as UTCTimestamp,
          position: ev.direction === 'BULLISH' ? 'belowBar' : 'aboveBar',
          color: ev.direction === 'BULLISH' ? '#22C55E' : '#EF4444',
          shape: ev.direction === 'BULLISH' ? 'arrowUp' : 'arrowDown',
          text: ev.label,
        }));
      markersPluginRef.current.setMarkers(markers);
    } else if (markersPluginRef.current) {
      markersPluginRef.current.setMarkers([]);
    }

    if (lastTfRef.current !== timeframe && chartRef.current) {
      lastTfRef.current = timeframe;
      chartRef.current.timeScale().fitContent();
    }
  }, [
    sortedCandles,
    indicators,
    structure,
    openPositions,
    currentAsk,
    structuralInvalidationPrice,
    priceType,
    bidAskCandlesSupported,
    timeframe,
    precision,
  ]);

  const latestBar = sortedCandles[sortedCandles.length - 1] ?? null;
  const shownOhlc = crosshairBar ?? (latestBar ? {
    open: latestBar.open,
    high: latestBar.high,
    low: latestBar.low,
    close: latestBar.close,
    time: latestBar.time,
  } : null);

  return (
    <section className="bg-[#111827] border border-slate-800 rounded-lg p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-800">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-base font-semibold text-slate-100">
              {resolvedSymbol} Price Structure
            </h2>
            <span className="text-xs text-slate-400">
              {indicators
                ? `${indicators.trend} · ${indicators.structure} · ATR ${indicators.atr14.toFixed(precision)}`
                : 'Loading series'}
            </span>
          </div>

          {indicators && (
            <div className="flex flex-wrap items-center gap-3 mt-1.5 text-[11px] text-slate-400 font-mono tabular-nums">
              <span>
                EMA9 <strong className="text-amber-400 font-medium">{indicators.ema9.toFixed(precision)}</strong>
              </span>
              <span>
                EMA21 <strong className="text-sky-400 font-medium">{indicators.ema21.toFixed(precision)}</strong>
              </span>
              <span>
                EMA50 <strong className="text-purple-400 font-medium">{indicators.ema50.toFixed(precision)}</strong>
              </span>
              <span>
                RSI14 <strong className="text-slate-200 font-medium">{indicators.rsi14.toFixed(1)}</strong>
              </span>
              <span>
                MACD <strong className="text-slate-200 font-medium">{indicators.macdHist.toFixed(3)}</strong>
              </span>
            </div>
          )}

          {allIndicators && (
            <div className="flex flex-wrap items-center gap-2 mt-1.5 text-[11px] font-mono text-slate-400">
              {(['M15', 'M10', 'M5', 'M3', 'M1'] as Timeframe[]).map((tf) => {
                const ti = allIndicators[tf];
                if (!ti) return null;
                const tc =
                  ti.trend === 'BULLISH'
                    ? 'text-emerald-400'
                    : ti.trend === 'BEARISH'
                    ? 'text-rose-400'
                    : 'text-amber-300';
                return (
                  <span key={tf} className="px-2 py-0.5 rounded bg-[#090D16] border border-slate-800">
                    {tf}: <strong className={tc}>{ti.trend}</strong> (ADX {ti.adx14.toFixed(0)})
                  </span>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {bidAskCandlesSupported && (
            <div className="flex items-center gap-1 p-0.5 bg-[#090D16] border border-slate-800 rounded text-[11px]">
              {(['bid', 'ask'] as const).map((pt) => (
                <button
                  key={pt}
                  type="button"
                  onClick={() => setPriceType(pt)}
                  className={`px-2 py-1 rounded uppercase font-mono ${
                    priceType === pt ? 'bg-slate-700 text-slate-100' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {pt}
                </button>
              ))}
            </div>
          )}

          <div className="flex items-center gap-1 p-1 bg-[#090D16] border border-slate-800 rounded-md">
            {(['M1', 'M3', 'M5', 'M10', 'M15'] as Timeframe[]).map((tf) => (
              <button
                key={tf}
                type="button"
                onClick={() => onTimeframeChange(tf)}
                className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                  timeframe === tf
                    ? 'bg-amber-500 text-slate-950 font-semibold'
                    : 'text-slate-400 hover:text-slate-100'
                }`}
              >
                {tf}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => chartRef.current?.timeScale().fitContent()}
            className="px-2.5 py-1.5 text-[11px] font-medium rounded border border-slate-700 text-slate-300 hover:bg-slate-800"
          >
            Fit
          </button>
        </div>
      </div>

      {(!feedConnected || staleWarning) && (
        <div className="mt-3 px-3 py-2 rounded border border-rose-500/40 bg-rose-500/10 text-xs text-rose-200 flex items-center justify-between gap-2">
          <span>
            {staleWarning || 'Market feed disconnected — awaiting reconnect without synthetic fallback'}
          </span>
          <span className="font-mono text-[11px] uppercase shrink-0">STALE / DISCONNECTED</span>
        </div>
      )}

      {/* Crosshair / Live OHLC Bar */}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-slate-300">
        {shownOhlc ? (
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-slate-400">
              {new Date(shownOhlc.time).toISOString().slice(11, 19)} UTC
            </span>
            <span>
              O <strong className="text-slate-100">{shownOhlc.open.toFixed(precision)}</strong>
            </span>
            <span>
              H <strong className="text-emerald-400">{shownOhlc.high.toFixed(precision)}</strong>
            </span>
            <span>
              L <strong className="text-rose-400">{shownOhlc.low.toFixed(precision)}</strong>
            </span>
            <span>
              C <strong className="text-amber-300">{shownOhlc.close.toFixed(precision)}</strong>
            </span>
          </div>
        ) : (
          <span className="text-slate-500">Awaiting {timeframe} candlestick feed...</span>
        )}

        {typeof currentBid === 'number' && typeof currentAsk === 'number' && (
          <div className="flex items-center gap-3">
            <span>
              Bid <strong className="text-emerald-400">{currentBid.toFixed(precision)}</strong>
            </span>
            <span>
              Ask <strong className="text-sky-400">{currentAsk.toFixed(precision)}</strong>
            </span>
            {typeof spreadPoints === 'number' && (
              <span>
                Spread <strong className="text-amber-400">{spreadPoints} pts</strong>
              </span>
            )}
          </div>
        )}
      </div>

      {/* TradingView Lightweight Charts Container */}
      <div
        ref={containerRef}
        className="mt-2 w-full h-[360px] rounded overflow-hidden border border-slate-800/80 bg-[#0B111E]"
      />

      <div className="mt-2.5 pt-2.5 border-t border-slate-800 flex flex-wrap items-center justify-between gap-3 text-[11px] text-slate-400">
        <div className="flex flex-wrap items-center gap-3 font-mono tabular-nums">
          <span>Res: {indicators?.resistance.toFixed(precision) ?? '—'}</span>
          <span>Sup: {indicators?.support.toFixed(precision) ?? '—'}</span>
          <span>BB Upper: {indicators?.bbUpper.toFixed(precision) ?? '—'}</span>
          <span>BB Lower: {indicators?.bbLower.toFixed(precision) ?? '—'}</span>
        </div>
        <a
          href="https://www.tradingview.com/"
          target="_blank"
          rel="noopener noreferrer"
          className="text-slate-500 hover:text-slate-300 transition-colors"
        >
          Lightweight Charts by TradingView
        </a>
      </div>
    </section>
  );
};
