import type {
  AccelerationCondition,
  Candle,
  CandleClassification,
  CandleFeatureDetail,
  MarketFeaturesSnapshot,
  MarketTick,
  OrderDirection,
  PriceAccelerationDetail,
  PriceVelocityDetail,
  RiskConfig,
  SignalAlignmentDetail,
  SpreadHealthDetail,
  TickMomentumDetail,
  Timeframe,
  TrendRegime,
  TrendRegimeDetail,
  VolatilityStatus,
} from './types.ts';

export interface FeatureEngineConfig {
  impulseBodyMinRatio: number;
  impulseMaxOppWickRatio: number;
  rejectionWickMinRatio: number;
  rejectionMaxBodyRatio: number;
  dojiMaxBodyRatio: number;
  minFastSlopeAtr: number;
  minMedSlopeAtr: number;
  minSpreadAtrForTrend: number;
  minTrendConfirmedBars: number;
  tickWindowSec: number;
  minValidDirectionalTicks: number;
  minTickConfirmRatio: number;
  strongOpposingTickRatio: number;
  minAlignmentScore: number;
  staleTickThresholdMs: number;
  weights: {
    trend: number;
    candle: number;
    velocity: number;
    acceleration: number;
    tick: number;
    spread: number;
  };
}

export const DEFAULT_FEATURE_CONFIG: FeatureEngineConfig = {
  impulseBodyMinRatio: 0.48,
  impulseMaxOppWickRatio: 0.26,
  rejectionWickMinRatio: 0.45,
  rejectionMaxBodyRatio: 0.40,
  dojiMaxBodyRatio: 0.14,
  minFastSlopeAtr: 0.032,
  minMedSlopeAtr: 0.012,
  minSpreadAtrForTrend: 0.08,
  minTrendConfirmedBars: 2,
  tickWindowSec: 12,
  minValidDirectionalTicks: 3,
  minTickConfirmRatio: 0.50,
  strongOpposingTickRatio: 0.72,
  minAlignmentScore: 54,
  staleTickThresholdMs: 10_000,
  weights: {
    trend: 25,
    candle: 20,
    velocity: 20,
    acceleration: 10,
    tick: 15,
    spread: 10,
  },
};

function computeEmaSeries(closes: number[], period: number): number[] {
  if (closes.length === 0) return [];
  const k = 2 / (period + 1);
  const out = [closes[0]];
  for (let i = 1; i < closes.length; i++) {
    out.push(closes[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

function computeAtrFromBars(bars: Candle[], period = 14): number {
  if (bars.length < 2) {
    return bars[0] ? Math.max(0.05, bars[0].high - bars[0].low) : 1.0;
  }
  const trs: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    const cur = bars[i];
    const prev = bars[i - 1];
    trs.push(
      Math.max(
        cur.high - cur.low,
        Math.abs(cur.high - prev.close),
        Math.abs(cur.low - prev.close)
      )
    );
  }
  const slice = trs.slice(-period);
  const avg = slice.reduce((a, b) => a + b, 0) / Math.max(1, slice.length);
  return Number(Math.max(0.05, avg).toFixed(3));
}

export function classifyCompletedCandle(
  candles: Candle[],
  timeframe: Timeframe,
  cfg: FeatureEngineConfig = DEFAULT_FEATURE_CONFIG,
  lastBarIsForming = true
): CandleFeatureDetail {
  const idx = lastBarIsForming ? candles.length - 2 : candles.length - 1;
  const bar = idx >= 0 ? candles[idx] : undefined;

  if (
    !bar ||
    !Number.isFinite(bar.open) ||
    !Number.isFinite(bar.high) ||
    !Number.isFinite(bar.low) ||
    !Number.isFinite(bar.close)
  ) {
    return {
      classification: 'neutral',
      timeframe,
      barTime: 0,
      open: 0,
      high: 0,
      low: 0,
      close: 0,
      body: 0,
      upperWick: 0,
      lowerWick: 0,
      range: 0,
      bodyRatio: 0,
      upperWickRatio: 0,
      lowerWickRatio: 0,
      completedBarUsed: false,
      zeroRangeHandled: true,
    };
  }

  const open = Number(bar.open.toFixed(3));
  const high = Number(bar.high.toFixed(3));
  const low = Number(bar.low.toFixed(3));
  const close = Number(bar.close.toFixed(3));
  const range = Number(Math.max(0, high - low).toFixed(3));
  const body = Number(Math.abs(close - open).toFixed(3));
  const upperWick = Number(Math.max(0, high - Math.max(open, close)).toFixed(3));
  const lowerWick = Number(Math.max(0, Math.min(open, close) - low).toFixed(3));

  if (range <= 1e-6) {
    return {
      classification: 'neutral',
      timeframe,
      barTime: bar.time,
      open,
      high,
      low,
      close,
      body,
      upperWick,
      lowerWick,
      range: 0,
      bodyRatio: 0,
      upperWickRatio: 0,
      lowerWickRatio: 0,
      completedBarUsed: true,
      zeroRangeHandled: true,
    };
  }

  const bodyRatio = Number((body / range).toFixed(4));
  const upperWickRatio = Number((upperWick / range).toFixed(4));
  const lowerWickRatio = Number((lowerWick / range).toFixed(4));
  const isBull = close > open;
  const isBear = close < open;

  let classification: CandleClassification = 'neutral';

  if (
    lowerWickRatio >= cfg.rejectionWickMinRatio &&
    bodyRatio <= cfg.rejectionMaxBodyRatio &&
    upperWickRatio <= 0.25 &&
    close >= low + range * 0.55
  ) {
    classification = 'bullish_rejection';
  } else if (
    upperWickRatio >= cfg.rejectionWickMinRatio &&
    bodyRatio <= cfg.rejectionMaxBodyRatio &&
    lowerWickRatio <= 0.25 &&
    close <= high - range * 0.55
  ) {
    classification = 'bearish_rejection';
  } else if (bodyRatio <= cfg.dojiMaxBodyRatio) {
    classification = 'doji_indecision';
  } else if (
    isBull &&
    bodyRatio >= cfg.impulseBodyMinRatio &&
    lowerWickRatio <= cfg.impulseMaxOppWickRatio &&
    upperWickRatio <= 0.30
  ) {
    classification = 'bullish_impulse';
  } else if (
    isBear &&
    bodyRatio >= cfg.impulseBodyMinRatio &&
    upperWickRatio <= cfg.impulseMaxOppWickRatio &&
    lowerWickRatio <= 0.30
  ) {
    classification = 'bearish_impulse';
  }

  return {
    classification,
    timeframe,
    barTime: bar.time,
    open,
    high,
    low,
    close,
    body,
    upperWick,
    lowerWick,
    range,
    bodyRatio,
    upperWickRatio,
    lowerWickRatio,
    completedBarUsed: true,
    zeroRangeHandled: false,
  };
}

export function detectTrendRegime(
  candles: Candle[],
  cfg: FeatureEngineConfig = DEFAULT_FEATURE_CONFIG,
  lastBarIsForming = true
): TrendRegimeDetail {
  const completed = lastBarIsForming ? candles.slice(0, -1) : candles.slice();
  if (completed.length < 52) {
    return {
      regime: 'RANGE',
      ema9: completed[completed.length - 1]?.close ?? 0,
      ema21: completed[completed.length - 1]?.close ?? 0,
      ema50: completed[completed.length - 1]?.close ?? 0,
      ema9SlopeAtr: 0,
      ema21SlopeAtr: 0,
      ema50SlopeAtr: 0,
      emaSpreadAtr: 0,
      confirmedBars: 0,
      rationale: `Insufficient completed bars (${completed.length}/52) for EMA regime classification`,
    };
  }

  const closes = completed.map((c) => c.close);
  const ema9Series = computeEmaSeries(closes, 9);
  const ema21Series = computeEmaSeries(closes, 21);
  const ema50Series = computeEmaSeries(closes, 50);
  const atr = computeAtrFromBars(completed, 14);

  const lastIdx = completed.length - 1;
  const lookback = 3;
  const ema9 = Number(ema9Series[lastIdx].toFixed(3));
  const ema21 = Number(ema21Series[lastIdx].toFixed(3));
  const ema50 = Number(ema50Series[lastIdx].toFixed(3));

  const ema9SlopeAtr = Number(
    ((ema9Series[lastIdx] - ema9Series[lastIdx - lookback]) / atr / lookback).toFixed(4)
  );
  const ema21SlopeAtr = Number(
    ((ema21Series[lastIdx] - ema21Series[lastIdx - lookback]) / atr / lookback).toFixed(4)
  );
  const ema50SlopeAtr = Number(
    ((ema50Series[lastIdx] - ema50Series[lastIdx - lookback]) / atr / lookback).toFixed(4)
  );
  const emaSpreadAtr = Number((Math.abs(ema9 - ema50) / atr).toFixed(4));

  let bullConfirmed = 0;
  let bearConfirmed = 0;
  for (let i = lastIdx; i >= Math.max(0, lastIdx - 10); i--) {
    if (ema9Series[i] > ema21Series[i] && ema21Series[i] > ema50Series[i]) {
      if (bearConfirmed > 0) break;
      bullConfirmed++;
    } else if (ema9Series[i] < ema21Series[i] && ema21Series[i] < ema50Series[i]) {
      if (bullConfirmed > 0) break;
      bearConfirmed++;
    } else {
      break;
    }
  }

  let bullMicro = 0;
  let bearMicro = 0;
  for (let i = lastIdx; i >= Math.max(0, lastIdx - 6); i--) {
    if (ema9Series[i] > ema21Series[i] && closes[i] > ema21Series[i]) {
      if (bearMicro > 0) break;
      bullMicro++;
    } else if (ema9Series[i] < ema21Series[i] && closes[i] < ema21Series[i]) {
      if (bullMicro > 0) break;
      bearMicro++;
    } else {
      break;
    }
  }
  const fastSpreadAtr = Math.abs(ema9 - ema21) / atr;

  const bullStacked =
    (ema9 > ema21 &&
      ema21 > ema50 &&
      ema9SlopeAtr >= cfg.minFastSlopeAtr &&
      ema21SlopeAtr >= cfg.minMedSlopeAtr &&
      emaSpreadAtr >= cfg.minSpreadAtrForTrend &&
      bullConfirmed >= cfg.minTrendConfirmedBars) ||
    (bullMicro >= 2 &&
      ema9 > ema21 &&
      ema9SlopeAtr >= cfg.minFastSlopeAtr * 1.1 &&
      fastSpreadAtr >= 0.05 &&
      closes[lastIdx] > ema9);

  const bearStacked =
    (ema9 < ema21 &&
      ema21 < ema50 &&
      ema9SlopeAtr <= -cfg.minFastSlopeAtr &&
      ema21SlopeAtr <= -cfg.minMedSlopeAtr &&
      emaSpreadAtr >= cfg.minSpreadAtrForTrend &&
      bearConfirmed >= cfg.minTrendConfirmedBars) ||
    (bearMicro >= 2 &&
      ema9 < ema21 &&
      ema9SlopeAtr <= -cfg.minFastSlopeAtr * 1.1 &&
      fastSpreadAtr >= 0.05 &&
      closes[lastIdx] < ema9);

  if (bullStacked) {
    const barsUsed = Math.max(bullConfirmed, bullMicro);
    return {
      regime: 'UPTREND',
      ema9,
      ema21,
      ema50,
      ema9SlopeAtr,
      ema21SlopeAtr,
      ema50SlopeAtr,
      emaSpreadAtr,
      confirmedBars: barsUsed,
      rationale: `UPTREND: EMA9=${ema9.toFixed(3)} > EMA21=${ema21.toFixed(3)} (EMA50=${ema50.toFixed(3)}), slopes(${ema9SlopeAtr}/${ema21SlopeAtr} ATR), ${barsUsed} confirmed bars`,
    };
  }

  if (bearStacked) {
    const barsUsed = Math.max(bearConfirmed, bearMicro);
    return {
      regime: 'DOWNTREND',
      ema9,
      ema21,
      ema50,
      ema9SlopeAtr,
      ema21SlopeAtr,
      ema50SlopeAtr,
      emaSpreadAtr,
      confirmedBars: barsUsed,
      rationale: `DOWNTREND: EMA9=${ema9.toFixed(3)} < EMA21=${ema21.toFixed(3)} (EMA50=${ema50.toFixed(3)}), slopes(${ema9SlopeAtr}/${ema21SlopeAtr} ATR), ${barsUsed} confirmed bars`,
    };
  }

  return {
    regime: 'RANGE',
    ema9,
    ema21,
    ema50,
    ema9SlopeAtr,
    ema21SlopeAtr,
    ema50SlopeAtr,
    emaSpreadAtr,
    confirmedBars: Math.max(bullConfirmed, bearConfirmed),
    rationale: `RANGE: mixed EMAs or insufficient slope/spread (${emaSpreadAtr.toFixed(2)} ATR, bars=${Math.max(bullConfirmed, bearConfirmed)})`,
  };
}

export function computeVelocityAndAcceleration(
  ticks: MarketTick[],
  candlesM1: Candle[],
  atr14: number,
  nowMs: number = Date.now()
): { velocity: PriceVelocityDetail; acceleration: PriceAccelerationDetail } {
  // Build clean strictly increasing timestamped price observations
  const obs: Array<{ time: number; price: number }> = [];
  for (const t of ticks) {
    if (
      Number.isFinite(t.timestamp) &&
      t.timestamp > 0 &&
      Number.isFinite(t.mid) &&
      t.mid > 0 &&
      (obs.length === 0 || t.timestamp > obs[obs.length - 1].time)
    ) {
      obs.push({ time: t.timestamp, price: t.mid });
    }
  }

  // Fallback anchor from completed M1 candles when tick buffer only just started
  if (obs.length < 4 && candlesM1.length >= 4) {
    const fallbackObs = candlesM1.slice(-6).map((c) => ({ time: c.time, price: c.close }));
    for (const f of fallbackObs) {
      if (obs.length === 0 || f.time < obs[0].time) {
        obs.unshift(f);
      }
    }
  }

  if (obs.length < 2) {
    return {
      velocity: {
        shortTerm: 0,
        mediumTerm: 0,
        atrNormalized: 0,
        direction: 'FLAT',
        strength: 'NONE',
        elapsedSecShort: 0,
        elapsedSecMed: 0,
      },
      acceleration: {
        value: 0,
        smoothedValue: 0,
        condition: 'NEUTRAL',
        building: false,
        stalling: false,
        reversalRisk: 'NONE',
      },
    };
  }

  const latest = obs[obs.length - 1];
  const shortTargetMs = latest.time - 10_000;
  const medTargetMs = latest.time - 45_000;

  let shortAnchor = obs[0];
  for (let i = obs.length - 2; i >= 0; i--) {
    shortAnchor = obs[i];
    if (obs[i].time <= shortTargetMs) break;
  }

  let medAnchor = obs[0];
  for (let i = obs.length - 2; i >= 0; i--) {
    medAnchor = obs[i];
    if (obs[i].time <= medTargetMs) break;
  }

  const elapsedSecShort = Math.max(0.5, (latest.time - shortAnchor.time) / 1000);
  const elapsedSecMed = Math.max(1.0, (latest.time - medAnchor.time) / 1000);

  const shortTerm = Number(((latest.price - shortAnchor.price) / elapsedSecShort).toFixed(5));
  const mediumTerm = Number(((latest.price - medAnchor.price) / elapsedSecMed).toFixed(5));

  const atrPerSec = Math.max(0.002, atr14 / 60);
  const atrNormalized = Number((shortTerm / atrPerSec).toFixed(3));
  const absNorm = Math.abs(atrNormalized);

  const direction: PriceVelocityDetail['direction'] =
    absNorm < 0.035 ? 'FLAT' : shortTerm > 0 ? 'BULLISH' : 'BEARISH';
  const strength: PriceVelocityDetail['strength'] =
    absNorm >= 0.70 ? 'STRONG' : absNorm >= 0.24 ? 'MODERATE' : absNorm >= 0.035 ? 'WEAK' : 'NONE';

  // Compute smoothed acceleration from rolling sub-window velocities
  const recentObs = obs.filter((o) => nowMs - o.time <= 60_000);
  const segmentVels: Array<{ time: number; vel: number }> = [];
  const step = Math.max(1, Math.floor(recentObs.length / 6));
  for (let i = step; i < recentObs.length; i += step) {
    const prev = recentObs[i - step];
    const cur = recentObs[i];
    const dt = (cur.time - prev.time) / 1000;
    if (dt >= 0.5) {
      segmentVels.push({ time: cur.time, vel: (cur.price - prev.price) / dt });
    }
  }

  let rawAcc = 0;
  let smoothedAcc = 0;
  let signFlips = 0;

  if (segmentVels.length >= 2) {
    const prevSeg = segmentVels[segmentVels.length - 2];
    const lastSeg = segmentVels[segmentVels.length - 1];
    const dtAcc = Math.max(0.5, (lastSeg.time - prevSeg.time) / 1000);
    rawAcc = (lastSeg.vel - prevSeg.vel) / dtAcc;

    const accSamples: number[] = [];
    for (let i = 1; i < segmentVels.length; i++) {
      const dt = Math.max(0.5, (segmentVels[i].time - segmentVels[i - 1].time) / 1000);
      accSamples.push((segmentVels[i].vel - segmentVels[i - 1].vel) / dt);
      if (i >= 2 && Math.sign(segmentVels[i].vel) !== Math.sign(segmentVels[i - 1].vel)) {
        signFlips++;
      }
    }
    const emaAcc = computeEmaSeries(accSamples, 3);
    smoothedAcc = emaAcc[emaAcc.length - 1] ?? rawAcc;
  }

  const accNorm = smoothedAcc / atrPerSec;
  let condition: AccelerationCondition = 'NEUTRAL';
  let building = false;
  let stalling = false;
  let reversalRisk: PriceAccelerationDetail['reversalRisk'] = 'NONE';

  if (signFlips >= 3 && absNorm < 0.45) {
    condition = 'UNSTABLE';
  } else if (shortTerm > 0 && accNorm >= 0.04) {
    condition = 'BULLISH_BUILDING';
    building = true;
  } else if (shortTerm < 0 && accNorm <= -0.04) {
    condition = 'BEARISH_BUILDING';
    building = true;
  } else if (shortTerm > 0 && accNorm <= -0.18) {
    condition = 'BEARISH_REVERSAL';
    reversalRisk = 'BEARISH';
    stalling = true;
  } else if (shortTerm < 0 && accNorm >= 0.18) {
    condition = 'BULLISH_REVERSAL';
    reversalRisk = 'BULLISH';
    stalling = true;
  } else if (shortTerm > 0 && accNorm <= -0.03) {
    condition = 'BULLISH_STALLING';
    stalling = true;
  } else if (shortTerm < 0 && accNorm >= 0.03) {
    condition = 'BEARISH_STALLING';
    stalling = true;
  } else if (mediumTerm < 0 && shortTerm > 0 && accNorm >= 0.12) {
    condition = 'BULLISH_REVERSAL';
    reversalRisk = 'BULLISH';
  } else if (mediumTerm > 0 && shortTerm < 0 && accNorm <= -0.12) {
    condition = 'BEARISH_REVERSAL';
    reversalRisk = 'BEARISH';
  }

  return {
    velocity: {
      shortTerm,
      mediumTerm,
      atrNormalized,
      direction,
      strength,
      elapsedSecShort: Number(elapsedSecShort.toFixed(1)),
      elapsedSecMed: Number(elapsedSecMed.toFixed(1)),
    },
    acceleration: {
      value: Number(rawAcc.toFixed(6)),
      smoothedValue: Number(smoothedAcc.toFixed(6)),
      condition,
      building,
      stalling,
      reversalRisk,
    },
  };
}

export function analyzeTickMomentum(
  recentTicks: MarketTick[],
  latestTick: MarketTick | null,
  maxSpreadPoints: number,
  baselineSpreadPoints: number,
  cfg: FeatureEngineConfig = DEFAULT_FEATURE_CONFIG,
  nowMs: number = Date.now()
): TickMomentumDetail {
  const windowMs = cfg.tickWindowSec * 1000;
  const freshQuotes: MarketTick[] = [];
  let prevTs = 0;

  for (const t of recentTicks) {
    if (
      !t ||
      !Number.isFinite(t.timestamp) ||
      !Number.isFinite(t.bid) ||
      !Number.isFinite(t.ask) ||
      !Number.isFinite(t.mid) ||
      t.bid <= 0 ||
      t.ask < t.bid ||
      t.timestamp <= prevTs || // ignore duplicate or out-of-order timestamps
      nowMs - t.timestamp > windowMs
    ) {
      continue;
    }
    prevTs = t.timestamp;
    freshQuotes.push(t);
  }

  let upwardTicks = 0;
  let downwardTicks = 0;
  let consecutiveUp = 0;
  let consecutiveDown = 0;
  let firstHalfNet = 0;
  let secondHalfNet = 0;
  const midIdx = Math.floor(freshQuotes.length / 2);

  let prevDirectionalMid: number | null = null;
  for (let i = 0; i < freshQuotes.length; i++) {
    const q = freshQuotes[i];
    if (prevDirectionalMid === null) {
      prevDirectionalMid = q.mid;
      continue;
    }
    const diff = Number((q.mid - prevDirectionalMid).toFixed(4));
    if (diff === 0) {
      // Explicitly ignore unchanged prices in directional tick counts
      continue;
    }
    if (diff > 0) {
      upwardTicks++;
      consecutiveUp++;
      consecutiveDown = 0;
      if (i < midIdx) firstHalfNet += 1;
      else secondHalfNet += 1;
    } else {
      downwardTicks++;
      consecutiveDown++;
      consecutiveUp = 0;
      if (i < midIdx) firstHalfNet -= 1;
      else secondHalfNet -= 1;
    }
    prevDirectionalMid = q.mid;
  }

  const validDirectionalTicks = upwardTicks + downwardTicks;
  const bullishTickRatio =
    validDirectionalTicks > 0 ? Number((upwardTicks / validDirectionalTicks).toFixed(4)) : 0;
  const bearishTickRatio =
    validDirectionalTicks > 0 ? Number((downwardTicks / validDirectionalTicks).toFixed(4)) : 0;

  const spanSec =
    freshQuotes.length >= 2
      ? Math.max(0.5, (freshQuotes[freshQuotes.length - 1].timestamp - freshQuotes[0].timestamp) / 1000)
      : cfg.tickWindowSec;

  const tickVelocity = Number(((upwardTicks - downwardTicks) / spanSec).toFixed(3));
  const halfSec = Math.max(0.5, spanSec / 2);
  const tickAcceleration = Number(
    ((secondHalfNet / halfSec - firstHalfNet / halfSec) / halfSec).toFixed(3)
  );
  const quoteUpdateFrequencyHz = Number((freshQuotes.length / spanSec).toFixed(2));

  const spreadPoints = latestTick?.spreadPoints ?? freshQuotes[freshQuotes.length - 1]?.spreadPoints ?? 9999;
  const spreadExpansionRatio = Number(
    (spreadPoints / Math.max(40, baselineSpreadPoints)).toFixed(2)
  );
  const dataFreshnessMs = latestTick ? Math.max(0, nowMs - latestTick.timestamp) : 999_999;

  const sufficientTicks =
    validDirectionalTicks >= cfg.minValidDirectionalTicks && freshQuotes.length >= cfg.minValidDirectionalTicks + 1;

  let strongOpposingDirection: OrderDirection | null = null;
  if (sufficientTicks) {
    if (bullishTickRatio >= cfg.strongOpposingTickRatio && consecutiveUp >= 3) {
      strongOpposingDirection = 'BUY'; // strong upward move opposes SELL
    } else if (bearishTickRatio >= cfg.strongOpposingTickRatio && consecutiveDown >= 3) {
      strongOpposingDirection = 'SELL'; // strong downward move opposes BUY
    }
  }

  return {
    tickVelocity,
    tickAcceleration,
    bullishTickRatio,
    bearishTickRatio,
    upwardTicks,
    downwardTicks,
    validDirectionalTicks,
    totalTicksInWindow: freshQuotes.length,
    consecutiveUpTicks: consecutiveUp,
    consecutiveDownTicks: consecutiveDown,
    quoteUpdateFrequencyHz,
    spreadPoints,
    spreadExpansionRatio,
    dataFreshnessMs,
    windowSec: cfg.tickWindowSec,
    sufficientTicks,
    strongOpposingDirection,
  };
}

export function computeSignalAlignment(params: {
  trend: TrendRegimeDetail;
  candle: CandleFeatureDetail;
  velocity: PriceVelocityDetail;
  acceleration: PriceAccelerationDetail;
  tickMomentum: TickMomentumDetail;
  spreadHealth: SpreadHealthDetail;
  cfg?: FeatureEngineConfig;
}): SignalAlignmentDetail {
  const cfg = params.cfg ?? DEFAULT_FEATURE_CONFIG;
  const w = cfg.weights;

  let buyScore = 0;
  let sellScore = 0;
  const rejectionReasons: string[] = [];

  // 1. Trend direction
  let trendPoints = 0;
  if (params.trend.regime === 'UPTREND') {
    buyScore += w.trend;
    trendPoints = w.trend;
  } else if (params.trend.regime === 'DOWNTREND') {
    sellScore += w.trend;
    trendPoints = -w.trend;
  } else {
    rejectionReasons.push('Trend regime is RANGE');
  }

  // 2. Candle direction (completed bar only, including directional trend-continuation neutral bars)
  let candlePoints = 0;
  if (params.candle.classification === 'bullish_impulse') {
    buyScore += w.candle;
    candlePoints = w.candle;
  } else if (params.candle.classification === 'bullish_rejection') {
    buyScore += Math.round(w.candle * 0.85);
    candlePoints = Math.round(w.candle * 0.85);
  } else if (params.candle.classification === 'bearish_impulse') {
    sellScore += w.candle;
    candlePoints = -w.candle;
  } else if (params.candle.classification === 'bearish_rejection') {
    sellScore += Math.round(w.candle * 0.85);
    candlePoints = -Math.round(w.candle * 0.85);
  } else if (params.candle.classification === 'doji_indecision') {
    rejectionReasons.push('Completed candle is doji_indecision');
  } else if (params.candle.classification === 'neutral') {
    if (params.candle.close >= params.candle.open && params.trend.regime === 'UPTREND') {
      const pts = Math.round(w.candle * 0.6);
      buyScore += pts;
      candlePoints = pts;
    } else if (params.candle.close <= params.candle.open && params.trend.regime === 'DOWNTREND') {
      const pts = Math.round(w.candle * 0.6);
      sellScore += pts;
      candlePoints = -pts;
    }
  }

  // 3. Velocity direction & strength
  let velocityPoints = 0;
  const velFactor =
    params.velocity.strength === 'STRONG'
      ? 1
      : params.velocity.strength === 'MODERATE'
      ? 0.75
      : params.velocity.strength === 'WEAK'
      ? 0.35
      : 0;
  if (params.velocity.direction === 'BULLISH' && velFactor > 0) {
    const pts = Math.round(w.velocity * velFactor);
    buyScore += pts;
    velocityPoints = pts;
  } else if (params.velocity.direction === 'BEARISH' && velFactor > 0) {
    const pts = Math.round(w.velocity * velFactor);
    sellScore += pts;
    velocityPoints = -pts;
  } else {
    rejectionReasons.push('Price velocity is FLAT');
  }

  // 4. Acceleration condition
  let accelerationPoints = 0;
  if (params.acceleration.condition === 'BULLISH_BUILDING') {
    buyScore += w.acceleration;
    accelerationPoints = w.acceleration;
  } else if (params.acceleration.condition === 'BEARISH_BUILDING') {
    sellScore += w.acceleration;
    accelerationPoints = -w.acceleration;
  } else if (params.acceleration.condition === 'BULLISH_STALLING') {
    buyScore += Math.round(w.acceleration * 0.3);
    accelerationPoints = Math.round(w.acceleration * 0.3);
  } else if (params.acceleration.condition === 'BEARISH_STALLING') {
    sellScore += Math.round(w.acceleration * 0.3);
    accelerationPoints = -Math.round(w.acceleration * 0.3);
  }

  // 5. Tick momentum direction
  let tickPoints = 0;
  if (params.tickMomentum.sufficientTicks) {
    if (params.tickMomentum.bullishTickRatio >= cfg.minTickConfirmRatio) {
      const ratioBonus = params.tickMomentum.bullishTickRatio >= 0.7 ? 1 : 0.75;
      const pts = Math.round(w.tick * ratioBonus);
      buyScore += pts;
      tickPoints = pts;
    } else if (params.tickMomentum.bearishTickRatio >= cfg.minTickConfirmRatio) {
      const ratioBonus = params.tickMomentum.bearishTickRatio >= 0.7 ? 1 : 0.75;
      const pts = Math.round(w.tick * ratioBonus);
      sellScore += pts;
      tickPoints = -pts;
    } else {
      rejectionReasons.push('Tick directional ratio indecisive');
    }
  } else {
    rejectionReasons.push('Insufficient valid directional ticks in buffer');
  }

  // 6. Spread health
  let spreadPoints = 0;
  if (params.spreadHealth.healthy) {
    buyScore += w.spread;
    sellScore += w.spread;
    spreadPoints = w.spread;
  } else {
    rejectionReasons.push(params.spreadHealth.reason);
  }

  buyScore = Math.max(0, Math.min(100, buyScore));
  sellScore = Math.max(0, Math.min(100, sellScore));

  let dominantDirection: OrderDirection | 'HOLD' = 'HOLD';
  if (buyScore >= cfg.minAlignmentScore && buyScore > sellScore) {
    dominantDirection = 'BUY';
  } else if (sellScore >= cfg.minAlignmentScore && sellScore > buyScore) {
    dominantDirection = 'SELL';
  }

  const authorizedByScore =
    dominantDirection !== 'HOLD' &&
    params.trend.regime !== 'RANGE' &&
    params.candle.classification !== 'doji_indecision' &&
    params.spreadHealth.healthy &&
    params.tickMomentum.sufficientTicks;

  return {
    buyScore,
    sellScore,
    dominantDirection,
    authorizedByScore,
    rejectionReasons,
    breakdown: {
      trendPoints,
      candlePoints,
      velocityPoints,
      accelerationPoints,
      tickPoints,
      spreadPoints,
    },
  };
}

export function computeMarketFeatures(params: {
  symbol: string;
  m1Candles: Candle[];
  m5Candles: Candle[];
  recentTicks: MarketTick[];
  latestTick: MarketTick | null;
  atr14: number;
  volatilityRegime: 'LOW' | 'NORMAL' | 'HIGH' | 'EXTREME';
  volatilityStatus: VolatilityStatus;
  riskConfig: RiskConfig;
  baselineSpreadPoints?: number;
  nowMs?: number;
  cfg?: FeatureEngineConfig;
}): MarketFeaturesSnapshot {
  const nowMs = params.nowMs ?? Date.now();
  const baseCfg = params.cfg ?? DEFAULT_FEATURE_CONFIG;
  const cfg: FeatureEngineConfig = {
    ...baseCfg,
    minAlignmentScore: Math.max(45, Math.min(75, Math.round(params.riskConfig.minSignalConfidence || baseCfg.minAlignmentScore))),
    minValidDirectionalTicks: params.riskConfig.tradingFrequency === 'AGGRESSIVE' ? 2 : baseCfg.minValidDirectionalTicks,
    minTickConfirmRatio: params.riskConfig.tradingFrequency === 'AGGRESSIVE' ? 0.50 : baseCfg.minTickConfirmRatio,
  };
  const maxSpread = params.riskConfig.maxSpreadPoints;
  const baselineSpread = params.baselineSpreadPoints ?? Math.max(120, Math.round(maxSpread * 0.6));

  // Classify primary execution candle on M1 (completed bar only)
  const candle = classifyCompletedCandle(params.m1Candles, 'M1', cfg, true);

  // Detect trend regime on M1 + validate higher EMA structure on M5 if available
  const m1Trend = detectTrendRegime(params.m1Candles, cfg, true);
  const m5Trend = params.m5Candles.length >= 52 ? detectTrendRegime(params.m5Candles, cfg, true) : null;

  const { velocity, acceleration } = computeVelocityAndAcceleration(
    params.recentTicks,
    params.m1Candles,
    params.atr14,
    nowMs
  );

  let effectiveTrend: TrendRegimeDetail = m1Trend;
  const velocityMatchesM1 =
    (m1Trend.regime === 'UPTREND' && velocity.direction === 'BULLISH') ||
    (m1Trend.regime === 'DOWNTREND' && velocity.direction === 'BEARISH');
  if (
    m5Trend &&
    m1Trend.regime !== 'RANGE' &&
    m5Trend.regime !== 'RANGE' &&
    m1Trend.regime !== m5Trend.regime &&
    (params.riskConfig.tradingFrequency !== 'AGGRESSIVE' || !velocityMatchesM1)
  ) {
    effectiveTrend = {
      ...m1Trend,
      regime: 'RANGE',
      rationale: `RANGE: M1 (${m1Trend.regime}) conflicts with M5 (${m5Trend.regime}) without aligned M1 velocity`,
    };
  }

  const tickMomentum = analyzeTickMomentum(
    params.recentTicks,
    params.latestTick,
    maxSpread,
    baselineSpread,
    cfg,
    nowMs
  );

  const effectiveMaxSpread = Math.max(maxSpread, baselineSpread * (params.riskConfig.maxSpreadExpansionMultiplier || 2.5));
  const spreadHealthy =
    tickMomentum.spreadPoints <= maxSpread &&
    tickMomentum.spreadPoints <= effectiveMaxSpread;
  const spreadReason = spreadHealthy
    ? `Spread nominal (${tickMomentum.spreadPoints} <= ${maxSpread} pts, ${tickMomentum.spreadExpansionRatio}x baseline)`
    : `Spread too high (${tickMomentum.spreadPoints} > ${maxSpread} pts limit)`;

  const spreadHealth: SpreadHealthDetail = {
    spreadPoints: tickMomentum.spreadPoints,
    maxSpreadPoints: maxSpread,
    baselineSpreadPoints: baselineSpread,
    expansionRatio: tickMomentum.spreadExpansionRatio,
    healthy: spreadHealthy,
    reason: spreadReason,
  };

  const issues: string[] = [];
  const stale = !params.latestTick || params.latestTick.stale || tickMomentum.dataFreshnessMs > cfg.staleTickThresholdMs;
  if (stale) issues.push(`Market tick stale (${Math.round(tickMomentum.dataFreshnessMs / 1000)}s)`);
  if (params.m1Candles.length < 52) issues.push(`Only ${params.m1Candles.length}/52 M1 candles loaded`);
  if (!tickMomentum.sufficientTicks) issues.push(`Low directional tick buffer (${tickMomentum.validDirectionalTicks} valid)`);

  const alignment = computeSignalAlignment({
    trend: effectiveTrend,
    candle,
    velocity,
    acceleration,
    tickMomentum,
    spreadHealth,
    cfg,
  });

  return {
    symbol: params.symbol || 'XAUUSD',
    timestamp: new Date(nowMs).toISOString(),
    timestampMs: nowMs,
    candle_type: candle.classification,
    candle,
    trend_regime: effectiveTrend.regime,
    trend_detail: effectiveTrend,
    price_velocity: velocity,
    price_acceleration: acceleration,
    tick_momentum: tickMomentum,
    spread_health: spreadHealth,
    volatility: {
      atr14: Number(params.atr14.toFixed(3)),
      regime: params.volatilityRegime,
      atrSurgeRatio: params.volatilityStatus.atrSurgeRatio,
      inAbnormalVolatility: params.volatilityStatus.inAbnormalVolatility,
      reason: params.volatilityStatus.reason,
    },
    signal_alignment: alignment,
    data_quality: {
      fresh: !stale,
      stale,
      tickAgeMs: tickMomentum.dataFreshnessMs,
      completedCandlesCount: Math.max(0, params.m1Candles.length - 1),
      validQuoteBuffer: tickMomentum.validDirectionalTicks,
      issues,
    },
  };
}
