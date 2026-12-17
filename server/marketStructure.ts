import type {
  BasketRecord,
  Candle,
  MarketStructureEvent,
  MarketTick,
  MultiTimeframeIntelligence,
  PriceZone,
  Timeframe,
  TimeframeIndicators,
  TimeframeStructure,
  TrendAcceptanceState,
  TrendState,
} from './types.ts';

interface PivotPoint {
  index: number;
  time: number;
  price: number;
  kind: 'HIGH' | 'LOW';
  label: 'HH' | 'LH' | 'HL' | 'LL' | 'SH' | 'SL';
}

function approxAtr(candles: Candle[], period = 14): number {
  if (candles.length < 2) return 1.0;
  const start = Math.max(1, candles.length - period);
  let sum = 0;
  let count = 0;
  for (let i = start; i < candles.length; i++) {
    const tr = Math.max(
      candles[i].high - candles[i].low,
      Math.abs(candles[i].high - candles[i - 1].close),
      Math.abs(candles[i].low - candles[i - 1].close)
    );
    sum += tr;
    count += 1;
  }
  return count > 0 ? Math.max(0.25, sum / count) : 1.0;
}

/**
 * Non-repainting single-timeframe market structure detector.
 * All confirmed swings, BOS, CHoCH, Order Blocks, FVGs, and Liquidity Sweeps
 * use strictly closed bars so confirmed historical structures never repaint.
 */
export function analyzeTimeframeStructure(
  timeframe: Timeframe,
  allCandles: Candle[],
  currentTick?: MarketTick | null
): TimeframeStructure | null {
  if (allCandles.length < 15) return null;

  // Strictly separate confirmed closed candles from the active developing bar
  const closed = allCandles.slice(0, -1);
  const liveBar = allCandles[allCandles.length - 1];
  const atr = approxAtr(closed);
  const left = 2;
  const right = 2;

  const rawSwings: PivotPoint[] = [];
  let prevSwingHigh: number | null = null;
  let prevSwingLow: number | null = null;

  for (let i = left; i < closed.length - right; i++) {
    const c = closed[i];
    let isHigh = true;
    let isLow = true;

    for (let j = i - left; j <= i + right; j++) {
      if (j === i) continue;
      if (closed[j].high >= c.high) isHigh = false;
      if (closed[j].low <= c.low) isLow = false;
    }

    if (isHigh) {
      const label: PivotPoint['label'] =
        prevSwingHigh === null ? 'SH' : c.high > prevSwingHigh ? 'HH' : 'LH';
      prevSwingHigh = c.high;
      rawSwings.push({ index: i, time: c.time, price: c.high, kind: 'HIGH', label });
    }
    if (isLow) {
      const label: PivotPoint['label'] =
        prevSwingLow === null ? 'SL' : c.low < prevSwingLow ? 'LL' : 'HL';
      prevSwingLow = c.low;
      rawSwings.push({ index: i, time: c.time, price: c.low, kind: 'LOW', label });
    }
  }

  const events: MarketStructureEvent[] = [];
  const zones: PriceZone[] = [];

  for (const sw of rawSwings.slice(-10)) {
    events.push({
      id: `${timeframe}-SW-${sw.kind}-${sw.time}`,
      type: sw.kind === 'HIGH' ? 'SWING_HIGH' : 'SWING_LOW',
      label: sw.label,
      direction: sw.label === 'HH' || sw.label === 'HL' ? 'BULLISH' : sw.label === 'LH' || sw.label === 'LL' ? 'BEARISH' : 'NEUTRAL',
      timeframe,
      timestamp: sw.time,
      price: Number(sw.price.toFixed(3)),
      status: 'CONFIRMED',
      description: `${timeframe} confirmed ${sw.label} @ ${sw.price.toFixed(3)}`,
    });
  }

  // BOS & CHoCH detection sequentially over closed candles (non-repainting)
  let structureBias: 'BULLISH' | 'BEARISH' | 'RANGING' = 'RANGING';
  let activeHighTarget: PivotPoint | null = null;
  let activeLowTarget: PivotPoint | null = null;
  const brokenHighTimes = new Set<number>();
  const brokenLowTimes = new Set<number>();

  let swingCursor = 0;
  for (let i = 0; i < closed.length; i++) {
    while (swingCursor < rawSwings.length && rawSwings[swingCursor].index + right <= i) {
      const sw = rawSwings[swingCursor];
      if (sw.kind === 'HIGH') activeHighTarget = sw;
      else activeLowTarget = sw;
      swingCursor += 1;
    }

    const bar = closed[i];

    // Upside break above confirmed Swing High
    if (activeHighTarget && !brokenHighTimes.has(activeHighTarget.time) && bar.close > activeHighTarget.price) {
      brokenHighTimes.add(activeHighTarget.time);
      const isChoch = structureBias === 'BEARISH';
      const evType = isChoch ? 'CHOCH_BULLISH' : 'BOS_BULLISH';
      events.push({
        id: `${timeframe}-${evType}-${bar.time}`,
        type: evType,
        label: isChoch ? 'CHoCH+' : 'BOS+',
        direction: 'BULLISH',
        timeframe,
        timestamp: bar.time,
        price: Number(activeHighTarget.price.toFixed(3)),
        status: 'CONFIRMED',
        description: `${timeframe} ${isChoch ? 'Bullish CHoCH (reversal)' : 'Bullish BOS'} above ${activeHighTarget.price.toFixed(3)}`,
      });
      structureBias = 'BULLISH';

      // Associated Bullish Order Block (last bearish candle before this impulse break)
      for (let k = i - 1; k >= Math.max(0, i - 6); k--) {
        if (closed[k].close < closed[k].open) {
          const ob = closed[k];
          const mitigated = closed.slice(i + 1).some((f) => f.low <= ob.high);
          zones.push({
            id: `${timeframe}-OB-BULL-${ob.time}`,
            kind: 'ORDER_BLOCK_BULL',
            timeframe,
            timestamp: ob.time,
            priceHigh: Number(ob.high.toFixed(3)),
            priceLow: Number(ob.low.toFixed(3)),
            midPrice: Number(((ob.high + ob.low) / 2).toFixed(3)),
            status: 'CONFIRMED',
            mitigated,
            description: `${timeframe} Bullish Order Block (${ob.low.toFixed(3)}–${ob.high.toFixed(3)})`,
          });
          break;
        }
      }
    }

    // Downside break below confirmed Swing Low
    if (activeLowTarget && !brokenLowTimes.has(activeLowTarget.time) && bar.close < activeLowTarget.price) {
      brokenLowTimes.add(activeLowTarget.time);
      const isChoch = structureBias === 'BULLISH';
      const evType = isChoch ? 'CHOCH_BEARISH' : 'BOS_BEARISH';
      events.push({
        id: `${timeframe}-${evType}-${bar.time}`,
        type: evType,
        label: isChoch ? 'CHoCH-' : 'BOS-',
        direction: 'BEARISH',
        timeframe,
        timestamp: bar.time,
        price: Number(activeLowTarget.price.toFixed(3)),
        status: 'CONFIRMED',
        description: `${timeframe} ${isChoch ? 'Bearish CHoCH (reversal)' : 'Bearish BOS'} below ${activeLowTarget.price.toFixed(3)}`,
      });
      structureBias = 'BEARISH';

      // Associated Bearish Order Block (last bullish candle before breakdown)
      for (let k = i - 1; k >= Math.max(0, i - 6); k--) {
        if (closed[k].close > closed[k].open) {
          const ob = closed[k];
          const mitigated = closed.slice(i + 1).some((f) => f.high >= ob.low);
          zones.push({
            id: `${timeframe}-OB-BEAR-${ob.time}`,
            kind: 'ORDER_BLOCK_BEAR',
            timeframe,
            timestamp: ob.time,
            priceHigh: Number(ob.high.toFixed(3)),
            priceLow: Number(ob.low.toFixed(3)),
            midPrice: Number(((ob.high + ob.low) / 2).toFixed(3)),
            status: 'CONFIRMED',
            mitigated,
            description: `${timeframe} Bearish Order Block (${ob.low.toFixed(3)}–${ob.high.toFixed(3)})`,
          });
          break;
        }
      }
    }

    // Liquidity Sweep detection (wick penetrates prior confirmed high/low then rejects back inside)
    if (
      activeHighTarget &&
      bar.high > activeHighTarget.price &&
      bar.close < activeHighTarget.price &&
      bar.high - activeHighTarget.price >= atr * 0.08
    ) {
      events.push({
        id: `${timeframe}-SWEEP-H-${bar.time}`,
        type: 'LIQUIDITY_SWEEP_HIGH',
        label: 'BSL Sweep',
        direction: 'BEARISH',
        timeframe,
        timestamp: bar.time,
        price: Number(bar.high.toFixed(3)),
        status: 'CONFIRMED',
        description: `${timeframe} Buy-Side Liquidity Sweep @ ${bar.high.toFixed(3)} (closed ${bar.close.toFixed(3)})`,
      });
    }
    if (
      activeLowTarget &&
      bar.low < activeLowTarget.price &&
      bar.close > activeLowTarget.price &&
      activeLowTarget.price - bar.low >= atr * 0.08
    ) {
      events.push({
        id: `${timeframe}-SWEEP-L-${bar.time}`,
        type: 'LIQUIDITY_SWEEP_LOW',
        label: 'SSL Sweep',
        direction: 'BULLISH',
        timeframe,
        timestamp: bar.time,
        price: Number(bar.low.toFixed(3)),
        status: 'CONFIRMED',
        description: `${timeframe} Sell-Side Liquidity Sweep @ ${bar.low.toFixed(3)} (closed ${bar.close.toFixed(3)})`,
      });
    }
  }

  // Supply / Demand Zones & Fair Value Gaps (FVG) over recent closed window
  const scanStart = Math.max(2, closed.length - 45);
  for (let i = scanStart; i < closed.length; i++) {
    const prev2 = closed[i - 2];
    const prev1 = closed[i - 1];
    const curr = closed[i];

    // Bullish FVG: candle[i].low > candle[i-2].high
    if (curr.low > prev2.high && curr.low - prev2.high >= Math.max(0.05, atr * 0.12)) {
      const gapLow = Number(prev2.high.toFixed(3));
      const gapHigh = Number(curr.low.toFixed(3));
      const mitigated = closed.slice(i + 1).some((f) => f.low <= gapLow);
      zones.push({
        id: `${timeframe}-FVG-B-${prev1.time}`,
        kind: 'FVG_BULL',
        timeframe,
        timestamp: prev1.time,
        priceHigh: gapHigh,
        priceLow: gapLow,
        midPrice: Number(((gapHigh + gapLow) / 2).toFixed(3)),
        status: 'CONFIRMED',
        mitigated,
        description: `${timeframe} Bullish FVG (${gapLow.toFixed(3)}–${gapHigh.toFixed(3)})`,
      });
    }

    // Bearish FVG: candle[i].high < candle[i-2].low
    if (curr.high < prev2.low && prev2.low - curr.high >= Math.max(0.05, atr * 0.12)) {
      const gapHigh = Number(prev2.low.toFixed(3));
      const gapLow = Number(curr.high.toFixed(3));
      const mitigated = closed.slice(i + 1).some((f) => f.high >= gapHigh);
      zones.push({
        id: `${timeframe}-FVG-S-${prev1.time}`,
        kind: 'FVG_BEAR',
        timeframe,
        timestamp: prev1.time,
        priceHigh: gapHigh,
        priceLow: gapLow,
        midPrice: Number(((gapHigh + gapLow) / 2).toFixed(3)),
        status: 'CONFIRMED',
        mitigated,
        description: `${timeframe} Bearish FVG (${gapLow.toFixed(3)}–${gapHigh.toFixed(3)})`,
      });
    }

    // Explosive Demand / Supply zones (displacement body > 1.25x ATR)
    const body = Math.abs(curr.close - curr.open);
    if (body >= atr * 1.25) {
      if (curr.close > curr.open && prev1.close <= prev1.open) {
        const mitigated = closed.slice(i + 1).some((f) => f.low <= prev1.low);
        zones.push({
          id: `${timeframe}-DEM-${prev1.time}`,
          kind: 'DEMAND',
          timeframe,
          timestamp: prev1.time,
          priceHigh: Number(prev1.high.toFixed(3)),
          priceLow: Number(prev1.low.toFixed(3)),
          midPrice: Number(((prev1.high + prev1.low) / 2).toFixed(3)),
          status: 'CONFIRMED',
          mitigated,
          description: `${timeframe} Demand Zone (${prev1.low.toFixed(3)}–${prev1.high.toFixed(3)})`,
        });
      } else if (curr.close < curr.open && prev1.close >= prev1.open) {
        const mitigated = closed.slice(i + 1).some((f) => f.high >= prev1.high);
        zones.push({
          id: `${timeframe}-SUP-${prev1.time}`,
          kind: 'SUPPLY',
          timeframe,
          timestamp: prev1.time,
          priceHigh: Number(prev1.high.toFixed(3)),
          priceLow: Number(prev1.low.toFixed(3)),
          midPrice: Number(((prev1.high + prev1.low) / 2).toFixed(3)),
          status: 'CONFIRMED',
          mitigated,
          description: `${timeframe} Supply Zone (${prev1.low.toFixed(3)}–${prev1.high.toFixed(3)})`,
        });
      }
    }
  }

  // Buy-Side & Sell-Side Liquidity Pools (equal highs / equal lows or resting swing pools)
  const recentHighs = rawSwings.filter((s) => s.kind === 'HIGH').slice(-5);
  const recentLows = rawSwings.filter((s) => s.kind === 'LOW').slice(-5);
  if (recentHighs.length > 0) {
    const topHigh = recentHighs.reduce((a, b) => (b.price > a.price ? b : a));
    const hasEqual = recentHighs.some(
      (h) => h.time !== topHigh.time && Math.abs(h.price - topHigh.price) <= atr * 0.25
    );
    zones.push({
      id: `${timeframe}-BSL-${topHigh.time}`,
      kind: 'LIQUIDITY_BSL',
      timeframe,
      timestamp: topHigh.time,
      priceHigh: Number((topHigh.price + atr * 0.05).toFixed(3)),
      priceLow: Number(topHigh.price.toFixed(3)),
      midPrice: Number(topHigh.price.toFixed(3)),
      status: 'CONFIRMED',
      mitigated: liveBar.high > topHigh.price,
      description: `${timeframe} ${hasEqual ? 'Equal-Highs ' : ''}Buy-Side Liquidity @ ${topHigh.price.toFixed(3)}`,
    });
  }
  if (recentLows.length > 0) {
    const botLow = recentLows.reduce((a, b) => (b.price < a.price ? b : a));
    const hasEqual = recentLows.some(
      (l) => l.time !== botLow.time && Math.abs(l.price - botLow.price) <= atr * 0.25
    );
    zones.push({
      id: `${timeframe}-SSL-${botLow.time}`,
      kind: 'LIQUIDITY_SSL',
      timeframe,
      timestamp: botLow.time,
      priceHigh: Number(botLow.price.toFixed(3)),
      priceLow: Number((botLow.price - atr * 0.05).toFixed(3)),
      midPrice: Number(botLow.price.toFixed(3)),
      status: 'CONFIRMED',
      mitigated: liveBar.low < botLow.price,
      description: `${timeframe} ${hasEqual ? 'Equal-Lows ' : ''}Sell-Side Liquidity @ ${botLow.price.toFixed(3)}`,
    });
  }

  // Confirmed Engulfing & Rejection Candles on most recent closed bars
  for (let i = Math.max(1, closed.length - 6); i < closed.length; i++) {
    const prev = closed[i - 1];
    const curr = closed[i];
    const range = curr.high - curr.low;
    if (range < atr * 0.2) continue;

    const prevBull = prev.close >= prev.open;
    const currBull = curr.close >= curr.open;
    if (!prevBull && currBull && curr.close >= prev.open && curr.open <= prev.close) {
      events.push({
        id: `${timeframe}-ENG-B-${curr.time}`,
        type: 'ENGULFING_BULLISH',
        label: 'Bull Engulf',
        direction: 'BULLISH',
        timeframe,
        timestamp: curr.time,
        price: Number(curr.close.toFixed(3)),
        status: 'CONFIRMED',
        description: `${timeframe} Bullish Engulfing @ ${curr.close.toFixed(3)}`,
      });
    } else if (prevBull && !currBull && curr.close <= prev.open && curr.open >= prev.close) {
      events.push({
        id: `${timeframe}-ENG-S-${curr.time}`,
        type: 'ENGULFING_BEARISH',
        label: 'Bear Engulf',
        direction: 'BEARISH',
        timeframe,
        timestamp: curr.time,
        price: Number(curr.close.toFixed(3)),
        status: 'CONFIRMED',
        description: `${timeframe} Bearish Engulfing @ ${curr.close.toFixed(3)}`,
      });
    }

    const lowerWick = Math.min(curr.open, curr.close) - curr.low;
    const upperWick = curr.high - Math.max(curr.open, curr.close);
    if (lowerWick / range >= 0.52) {
      events.push({
        id: `${timeframe}-REJ-B-${curr.time}`,
        type: 'REJECTION_BULLISH',
        label: 'Bull Pin',
        direction: 'BULLISH',
        timeframe,
        timestamp: curr.time,
        price: Number(curr.low.toFixed(3)),
        status: 'CONFIRMED',
        description: `${timeframe} Bullish Rejection Wick @ ${curr.low.toFixed(3)}`,
      });
    } else if (upperWick / range >= 0.52) {
      events.push({
        id: `${timeframe}-REJ-S-${curr.time}`,
        type: 'REJECTION_BEARISH',
        label: 'Bear Pin',
        direction: 'BEARISH',
        timeframe,
        timestamp: curr.time,
        price: Number(curr.high.toFixed(3)),
        status: 'CONFIRMED',
        description: `${timeframe} Bearish Rejection Wick @ ${curr.high.toFixed(3)}`,
      });
    }
  }

  // Developing (unconfirmed) structure probe on active forming candle
  const lastSwingHigh = recentHighs.length > 0 ? recentHighs[recentHighs.length - 1].price : null;
  const lastSwingLow = recentLows.length > 0 ? recentLows[recentLows.length - 1].price : null;
  const probePrice = currentTick?.bid ?? liveBar.close;

  if (lastSwingHigh !== null && liveBar.high > lastSwingHigh) {
    events.push({
      id: `${timeframe}-DEV-H-${liveBar.time}`,
      type: structureBias === 'BEARISH' ? 'CHOCH_BULLISH' : 'BOS_BULLISH',
      label: structureBias === 'BEARISH' ? 'Dev CHoCH+' : 'Dev BOS+',
      direction: 'BULLISH',
      timeframe,
      timestamp: liveBar.time,
      price: Number(probePrice.toFixed(3)),
      status: 'DEVELOPING',
      description: `${timeframe} Developing upside break above ${lastSwingHigh.toFixed(3)} (awaiting bar close)`,
    });
  } else if (lastSwingLow !== null && liveBar.low < lastSwingLow) {
    events.push({
      id: `${timeframe}-DEV-L-${liveBar.time}`,
      type: structureBias === 'BULLISH' ? 'CHOCH_BEARISH' : 'BOS_BEARISH',
      label: structureBias === 'BULLISH' ? 'Dev CHoCH-' : 'Dev BOS-',
      direction: 'BEARISH',
      timeframe,
      timestamp: liveBar.time,
      price: Number(probePrice.toFixed(3)),
      status: 'DEVELOPING',
      description: `${timeframe} Developing downside break below ${lastSwingLow.toFixed(3)} (awaiting bar close)`,
    });
  }

  //HH_HL vs LH_LL sequence from latest confirmed swings
  const hSeq = recentHighs.slice(-2);
  const lSeq = recentLows.slice(-2);
  let sequence: TimeframeStructure['sequence'] = 'CONSOLIDATION';
  if (hSeq.length === 2 && lSeq.length === 2) {
    if (hSeq[1].price > hSeq[0].price && lSeq[1].price >= lSeq[0].price) sequence = 'HH_HL';
    else if (lSeq[1].price < lSeq[0].price && hSeq[1].price <= hSeq[0].price) sequence = 'LH_LL';
  } else if (structureBias === 'BULLISH') {
    sequence = 'HH_HL';
  } else if (structureBias === 'BEARISH') {
    sequence = 'LH_LL';
  }

  const confirmedEvents = events.filter((e) => e.status === 'CONFIRMED');
  const lastBos =
    [...confirmedEvents].reverse().find((e) => e.type === 'BOS_BULLISH' || e.type === 'BOS_BEARISH') || null;
  const lastChoch =
    [...confirmedEvents].reverse().find((e) => e.type === 'CHOCH_BULLISH' || e.type === 'CHOCH_BEARISH') || null;
  const lastSweep =
    [...confirmedEvents]
      .reverse()
      .find((e) => e.type === 'LIQUIDITY_SWEEP_HIGH' || e.type === 'LIQUIDITY_SWEEP_LOW') || null;
  const lastCandlePattern =
    [...confirmedEvents]
      .reverse()
      .find(
        (e) =>
          e.type === 'ENGULFING_BULLISH' ||
          e.type === 'ENGULFING_BEARISH' ||
          e.type === 'REJECTION_BULLISH' ||
          e.type === 'REJECTION_BEARISH'
      ) || null;

  const supportLevels = Array.from(new Set(recentLows.map((l) => Number(l.price.toFixed(3))))).slice(-3);
  const resistanceLevels = Array.from(new Set(recentHighs.map((h) => Number(h.price.toFixed(3))))).slice(-3);

  const sortedEvents = events.sort((a, b) => a.timestamp - b.timestamp).slice(-28);
  const activeZones = zones
    .filter((z) => !z.mitigated)
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, 10);

  return {
    timeframe,
    bias: structureBias,
    sequence,
    lastBos,
    lastChoch,
    lastSweep,
    lastCandlePattern,
    events: sortedEvents,
    zones: activeZones,
    supportLevels,
    resistanceLevels,
    lastSwingHigh,
    lastSwingLow,
    developingSwingHigh: liveBar.high,
    developingSwingLow: liveBar.low,
  };
}

/**
 * Multi-Timeframe Intelligence Synthesis:
 * - M15: Broader market direction
 * - M10 & M5: Structure & zone confirmation
 * - M3: Trading setup confirmation
 * - M1: Execution trigger
 */
export function synthesizeMultiTimeframeIntelligence(
  candlesByTf: Record<Timeframe, Candle[]>,
  indicatorsByTf: Record<Timeframe, TimeframeIndicators | null>,
  tick?: MarketTick | null,
  activeBasket?: BasketRecord | null,
  invalidationBufferAtr?: number
): MultiTimeframeIntelligence {
  const h4Struct = analyzeTimeframeStructure('H4', candlesByTf.H4, tick);
  const h1Struct = analyzeTimeframeStructure('H1', candlesByTf.H1, tick);
  const m15Struct = analyzeTimeframeStructure('M15', candlesByTf.M15, tick);
  const m10Struct = analyzeTimeframeStructure('M10', candlesByTf.M10, tick);
  const m5Struct = analyzeTimeframeStructure('M5', candlesByTf.M5, tick);
  const m3Struct = analyzeTimeframeStructure('M3', candlesByTf.M3, tick);
  const m1Struct = analyzeTimeframeStructure('M1', candlesByTf.M1, tick);

  const perTimeframe: Record<Timeframe, TimeframeStructure | null> = {
    M1: m1Struct,
    M3: m3Struct,
    M5: m5Struct,
    M10: m10Struct,
    M15: m15Struct,
    H1: h1Struct,
    H4: h4Struct,
  };

  const effectiveBias = (
    st?: TimeframeStructure | null,
    ind?: TimeframeIndicators | null
  ): 'BULLISH' | 'BEARISH' | 'RANGING' =>
    st && st.bias !== 'RANGING' ? st.bias : (ind?.trend ?? st?.bias ?? 'RANGING');

  // M15 Macro Direction
  const macroDirection: MultiTimeframeIntelligence['macroDirection'] = effectiveBias(
    m15Struct,
    indicatorsByTf.M15
  );

  // M10 + M5 Structure & Zone Confirmation
  const dirVal = (b?: 'BULLISH' | 'BEARISH' | 'RANGING' | null) =>
    b === 'BULLISH' ? 1 : b === 'BEARISH' ? -1 : 0;
  const m10Score = dirVal(effectiveBias(m10Struct, indicatorsByTf.M10));
  const m5Score = dirVal(effectiveBias(m5Struct, indicatorsByTf.M5));
  let structureConfirmation: MultiTimeframeIntelligence['structureConfirmation'] = 'NEUTRAL';
  if (m10Score + m5Score >= 2 || (m10Score + m5Score === 1 && macroDirection === 'BULLISH')) {
    structureConfirmation = 'BULLISH';
  } else if (m10Score + m5Score <= -2 || (m10Score + m5Score === -1 && macroDirection === 'BEARISH')) {
    structureConfirmation = 'BEARISH';
  } else if (m10Score !== 0 && m5Score !== 0 && m10Score !== m5Score) {
    structureConfirmation = 'MIXED';
  }

  // M3 Setup Confirmation (structure + sweep/pattern/zone)
  const m3Bias = effectiveBias(m3Struct, indicatorsByTf.M3);
  let setupConfirmation: MultiTimeframeIntelligence['setupConfirmation'] = 'WAIT';
  if (m3Bias === 'BULLISH' || m3Struct?.lastSweep?.direction === 'BULLISH' || m3Struct?.lastCandlePattern?.direction === 'BULLISH') {
    setupConfirmation = 'BULLISH';
  } else if (m3Bias === 'BEARISH' || m3Struct?.lastSweep?.direction === 'BEARISH' || m3Struct?.lastCandlePattern?.direction === 'BEARISH') {
    setupConfirmation = 'BEARISH';
  }

  // M1 Execution Trigger
  const m1Bias = effectiveBias(m1Struct, indicatorsByTf.M1);
  let executionTrigger: MultiTimeframeIntelligence['executionTrigger'] = 'SCANNING';
  if (
    m1Bias === 'BULLISH' &&
    (m1Struct?.lastBos?.direction === 'BULLISH' ||
      m1Struct?.lastChoch?.direction === 'BULLISH' ||
      m1Struct?.lastCandlePattern?.direction === 'BULLISH' ||
      m1Struct?.lastSweep?.direction === 'BULLISH')
  ) {
    executionTrigger = 'BUY_READY';
  } else if (
    m1Bias === 'BEARISH' &&
    (m1Struct?.lastBos?.direction === 'BEARISH' ||
      m1Struct?.lastChoch?.direction === 'BEARISH' ||
      m1Struct?.lastCandlePattern?.direction === 'BEARISH' ||
      m1Struct?.lastSweep?.direction === 'BEARISH')
  ) {
    executionTrigger = 'SELL_READY';
  }

  // Weighted Confluence Score (-100 to +100)
  const score =
    dirVal(macroDirection) * 30 +
    m10Score * 20 +
    m5Score * 20 +
    dirVal(m3Bias) * 15 +
    dirVal(m1Bias) * 15;

  const overallBias: MultiTimeframeIntelligence['overallBias'] =
    score >= 25 ? 'BULLISH' : score <= -25 ? 'BEARISH' : 'NEUTRAL';

  // Aggregate recent BOS/CHoCH/Sweep/Pattern alerts across all 5 timeframes
  const allAlerts: MarketStructureEvent[] = [];
  const allZones: PriceZone[] = [];
  for (const tf of ['M15', 'M10', 'M5', 'M3', 'M1'] as Timeframe[]) {
    const st = perTimeframe[tf];
    if (!st) continue;
    for (const ev of st.events) {
      if (ev.type !== 'SWING_HIGH' && ev.type !== 'SWING_LOW') {
        allAlerts.push(ev);
      }
    }
    allZones.push(...st.zones);
  }
  allAlerts.sort((a, b) => b.timestamp - a.timestamp);
  allZones.sort((a, b) => b.timestamp - a.timestamp);

  const trendAcceptance = evaluateTrendAcceptance(
    candlesByTf,
    indicatorsByTf,
    perTimeframe,
    activeBasket,
    tick,
    invalidationBufferAtr
  );

  const h1Eff = effectiveBias(h1Struct, indicatorsByTf.H1);
  const h4Eff = effectiveBias(h4Struct, indicatorsByTf.H4);
  const primaryH1Trend = h1Eff !== 'RANGING' ? h1Eff : macroDirection;
  const macroH4Structure = h4Eff !== 'RANGING' ? h4Eff : macroDirection;
  const entryConfirmationM5M15 = structureConfirmation;
  const pullbackConfirmed = trendAcceptance.trendHoldActive || (m5Struct?.lastCandlePattern?.type.includes('REJECTION') ?? false);
  const breakoutConfirmed = m15Struct?.lastBos?.status === 'CONFIRMED' || m10Struct?.lastBos?.status === 'CONFIRMED';
  const trendExhaustion = trendAcceptance.reversalSeverity === 'MOMENTUM_SLOWING' || trendAcceptance.reversalSeverity === 'CONFIRMED_REVERSAL';
  const antiChaseWarning = (indicatorsByTf.M15?.extendedMove || indicatorsByTf.H1?.extendedMove) ? 'Price extended > 2.6x ATR from EMA50' : null;

  const summary = `Trend: ${trendAcceptance.currentState} · M15 Macro: ${macroDirection} · M10/M5: ${structureConfirmation} · M3: ${setupConfirmation} · M1: ${executionTrigger} (Score ${score > 0 ? `+${score}` : score})`;

  return {
    macroDirection,
    structureConfirmation,
    setupConfirmation,
    executionTrigger,
    overallBias,
    confluenceScore: score,
    summary,
    trendAcceptance,
    primaryH1Trend,
    macroH4Structure,
    entryConfirmationM5M15,
    pullbackConfirmed,
    breakoutConfirmed,
    trendExhaustion,
    antiChaseWarning,
    perTimeframe,
    recentAlerts: allAlerts.slice(0, 24),
    activeZones: allZones.slice(0, 20),
  };
}

/**
 * Persistent Market Trend Acceptance State Machine (Requirement 1 & 2):
 * - States: STRONG_BULLISH, STRONG_BEARISH, WEAK_BULLISH, WEAK_BEARISH, RANGE, TREND_TRANSITION, EMERGENCY_RISK
 * - Uses M15 for primary trend, M10/M5 for structure, M3 for setup, M1 for execution.
 * - Protects against false 1-candle reversals: requires consecutive opposing bars + confirmed swing breach.
 * - Establishes structural invalidation level below M5/M10 swing low (for BUY) or above swing high (for SELL).
 */
export function evaluateTrendAcceptance(
  candlesByTf: Record<Timeframe, Candle[]>,
  indicatorsByTf: Record<Timeframe, TimeframeIndicators | null>,
  perTimeframe: Record<Timeframe, TimeframeStructure | null>,
  activeBasket?: BasketRecord | null,
  tick?: MarketTick | null,
  invalidationBufferAtr = 0.75
): TrendAcceptanceState {
  const m15 = indicatorsByTf.M15;
  const m10 = indicatorsByTf.M10;
  const m5 = indicatorsByTf.M5;
  const m3 = indicatorsByTf.M3;
  const m1 = indicatorsByTf.M1;
  const m15St = perTimeframe.M15;
  const m10St = perTimeframe.M10;
  const m5St = perTimeframe.M5;
  const m1St = perTimeframe.M1;

  const m15Trend = m15St?.bias ?? m15?.trend ?? 'RANGING';
  const m10m5Bias =
    m10St?.bias === 'BULLISH' && m5St?.bias === 'BULLISH'
      ? 'BULLISH'
      : m10St?.bias === 'BEARISH' && m5St?.bias === 'BEARISH'
      ? 'BEARISH'
      : m10St?.bias && m5St?.bias && m10St.bias !== m5St.bias
      ? 'MIXED'
      : m5St?.bias ?? 'NEUTRAL';
  const m3Validation = perTimeframe.M3?.bias ?? m3?.trend ?? 'WAIT';
  const m1Trigger =
    m1St?.lastBos?.direction === 'BULLISH' || m1St?.lastChoch?.direction === 'BULLISH'
      ? 'BUY_READY'
      : m1St?.lastBos?.direction === 'BEARISH' || m1St?.lastChoch?.direction === 'BEARISH'
      ? 'SELL_READY'
      : 'SCANNING';

  // Count consecutive closed M1 opposing bars to prevent single-candle false reversals
  const closedM1 = (candlesByTf.M1 || []).slice(-12, -1);
  const currentPrice = tick ? tick.mid : closedM1[closedM1.length - 1]?.close ?? 0;
  const targetDir =
    activeBasket?.direction ||
    (m15Trend === 'BULLISH' ? 'BUY' : m15Trend === 'BEARISH' ? 'SELL' : 'FLAT');

  let opposingBars = 0;
  for (let i = closedM1.length - 1; i >= 0; i--) {
    const isBear = closedM1[i].close < closedM1[i].open;
    if (targetDir === 'BUY' && isBear) {
      opposingBars++;
    } else if (targetDir === 'SELL' && !isBear) {
      opposingBars++;
    } else {
      break;
    }
  }

  const atr = Math.max(0.5, m1?.atr14 ?? approxAtr(candlesByTf.M1 || []));
  const bufferDist = Number((invalidationBufferAtr * atr).toFixed(3));

  let structuralInvalidationLevel: number | null = null;
  let invalidationReason: string | null = null;
  let trendHoldActive = false;
  let holdRationale = 'Evaluating structural trend alignment';

  const m5Low = m5St?.lastSwingLow;
  const m10Low = m10St?.lastSwingLow;
  const m15Low = m15St?.lastSwingLow;
  const m5High = m5St?.lastSwingHigh;
  const m10High = m10St?.lastSwingHigh;
  const m15High = m15St?.lastSwingHigh;

  if (targetDir === 'BUY') {
    const validLows = [m5Low, m10Low, m15Low].filter(
      (l): l is number => typeof l === 'number' && l > 0
    );
    const pivotLow =
      validLows.length > 0
        ? Math.min(...validLows)
        : m15?.support ?? Number((currentPrice - atr * 3.5).toFixed(3));
    structuralInvalidationLevel = Number((pivotLow - bufferDist).toFixed(3));

    const breached = currentPrice < structuralInvalidationLevel;
    const confirmedChochBear =
      m5St?.lastChoch?.direction === 'BEARISH' || m10St?.lastChoch?.direction === 'BEARISH';

    if (breached && (opposingBars >= 2 || confirmedChochBear)) {
      trendHoldActive = false;
      invalidationReason = `Confirmed structural invalidation: price $${currentPrice.toFixed(3)} breached M5/M10 swing low $${pivotLow.toFixed(3)} (-$${bufferDist} buffer)`;
      holdRationale = invalidationReason;
    } else {
      trendHoldActive = true;
      holdRationale = `Holding BUY trend: price $${currentPrice.toFixed(3)} is above structural invalidation level $${structuralInvalidationLevel.toFixed(3)} (M5/M10 support $${pivotLow.toFixed(3)})`;
    }
  } else if (targetDir === 'SELL') {
    const validHighs = [m5High, m10High, m15High].filter(
      (h): h is number => typeof h === 'number' && h > 0
    );
    const pivotHigh =
      validHighs.length > 0
        ? Math.max(...validHighs)
        : m15?.resistance ?? Number((currentPrice + atr * 3.5).toFixed(3));
    structuralInvalidationLevel = Number((pivotHigh + bufferDist).toFixed(3));

    const breached = currentPrice > structuralInvalidationLevel;
    const confirmedChochBull =
      m5St?.lastChoch?.direction === 'BULLISH' || m10St?.lastChoch?.direction === 'BULLISH';

    if (breached && (opposingBars >= 2 || confirmedChochBull)) {
      trendHoldActive = false;
      invalidationReason = `Confirmed structural invalidation: price $${currentPrice.toFixed(3)} breached M5/M10 swing high $${pivotHigh.toFixed(3)} (+$${bufferDist} buffer)`;
      holdRationale = invalidationReason;
    } else {
      trendHoldActive = true;
      holdRationale = `Holding SELL trend: price $${currentPrice.toFixed(3)} is below structural invalidation level $${structuralInvalidationLevel.toFixed(3)} (M5/M10 resistance $${pivotHigh.toFixed(3)})`;
    }
  }

  // Determine Overall Trend State
  let currentState: TrendState = 'RANGE';
  const isEmaBull = Boolean(m15 && m15.ema9 > m15.ema21 && m15.ema21 > m15.ema50);
  const isEmaBear = Boolean(m15 && m15.ema9 < m15.ema21 && m15.ema21 < m15.ema50);
  const adxStrong = (m15?.adx14 ?? 0) >= 22 || (m5?.adx14 ?? 0) >= 24;

  if (m15Trend === 'BULLISH' && (m10m5Bias === 'BULLISH' || m5St?.bias === 'BULLISH') && isEmaBull && adxStrong) {
    currentState = 'STRONG_BULLISH';
  } else if (m15Trend === 'BEARISH' && (m10m5Bias === 'BEARISH' || m5St?.bias === 'BEARISH') && isEmaBear && adxStrong) {
    currentState = 'STRONG_BEARISH';
  } else if (m15Trend === 'BULLISH' || (m10m5Bias === 'BULLISH' && String(m15Trend) !== 'BEARISH')) {
    currentState = 'WEAK_BULLISH';
  } else if (m15Trend === 'BEARISH' || (m10m5Bias === 'BEARISH' && String(m15Trend) !== 'BULLISH')) {
    currentState = 'WEAK_BEARISH';
  } else if (
    m10m5Bias === 'MIXED' ||
    (String(m15Trend) === 'BULLISH' && m5St?.lastChoch?.direction === 'BEARISH') ||
    (String(m15Trend) === 'BEARISH' && m5St?.lastChoch?.direction === 'BULLISH')
  ) {
    currentState = 'TREND_TRANSITION';
  } else {
    currentState = 'RANGE';
  }

  const lastBos = m5St?.lastBos
    ? `${m5St.lastBos.label} @ ${m5St.lastBos.price.toFixed(3)}`
    : m15St?.lastBos
    ? `${m15St.lastBos.label} @ ${m15St.lastBos.price.toFixed(3)}`
    : null;
  const lastChoch = m5St?.lastChoch
    ? `${m5St.lastChoch.label} @ ${m5St.lastChoch.price.toFixed(3)}`
    : m15St?.lastChoch
    ? `${m15St.lastChoch.label} @ ${m15St.lastChoch.price.toFixed(3)}`
    : null;

  return {
    currentState,
    primaryM15Trend: m15Trend,
    m10m5Confirmation: m10m5Bias as never,
    m3Validation: m3Validation as never,
    m1Trigger,
    structuralInvalidationLevel,
    invalidationReason,
    lastConfirmedBos: lastBos,
    lastConfirmedChoch: lastChoch,
    trendHoldActive,
    holdRationale,
    consecutiveOpposingBars: opposingBars,
    updatedAt: Date.now(),
  };
}
