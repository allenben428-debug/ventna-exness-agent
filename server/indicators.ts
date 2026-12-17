import type { Candle, Timeframe, TimeframeIndicators } from './types.ts';

function emaSeries(values: number[], period: number): number[] {
  if (values.length === 0) return [];
  const k = 2 / (period + 1);
  const out: number[] = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

function calcRsi(closes: number[], period = 14): number {
  if (closes.length < period + 1) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;
  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return Number((100 - 100 / (1 + rs)).toFixed(2));
}

function calcAtr(candles: Candle[], period = 14): number {
  if (candles.length < 2) return 1.0;
  const trs: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const prevClose = candles[i - 1].close;
    const tr = Math.max(
      c.high - c.low,
      Math.abs(c.high - prevClose),
      Math.abs(c.low - prevClose)
    );
    trs.push(tr);
  }
  if (trs.length < period) {
    const avg = trs.reduce((a, b) => a + b, 0) / trs.length;
    return Number(Math.max(0.2, avg).toFixed(3));
  }
  let atr = trs.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < trs.length; i++) {
    atr = (atr * (period - 1) + trs[i]) / period;
  }
  return Number(Math.max(0.2, atr).toFixed(3));
}

function calcVwap(candles: Candle[]): number {
  const recent = candles.slice(-60);
  let pv = 0;
  let vol = 0;
  for (const c of recent) {
    const typical = (c.high + c.low + c.close) / 3;
    const w = Math.max(c.volume, 1);
    pv += typical * w;
    vol += w;
  }
  return vol > 0 ? Number((pv / vol).toFixed(3)) : Number((recent[recent.length - 1]?.close || 0).toFixed(3));
}

function calcBollinger(closes: number[], period = 20, mult = 2) {
  const slice = closes.slice(-period);
  if (slice.length === 0) return { upper: 0, middle: 0, lower: 0 };
  const mean = slice.reduce((a, b) => a + b, 0) / slice.length;
  const variance = slice.reduce((acc, v) => acc + Math.pow(v - mean, 2), 0) / slice.length;
  const sd = Math.sqrt(variance);
  return {
    upper: Number((mean + mult * sd).toFixed(3)),
    middle: Number(mean.toFixed(3)),
    lower: Number((mean - mult * sd).toFixed(3)),
  };
}

function calcSupportResistance(candles: Candle[]): { support: number; resistance: number } {
  const lookback = candles.slice(-30);
  if (lookback.length === 0) return { support: 0, resistance: 0 };
  let support = lookback[0].low;
  let resistance = lookback[0].high;
  for (const c of lookback) {
    if (c.low < support) support = c.low;
    if (c.high > resistance) resistance = c.high;
  }
  return {
    support: Number(support.toFixed(3)),
    resistance: Number(resistance.toFixed(3)),
  };
}

function detectStructure(candles: Candle[]): 'HH_HL' | 'LH_LL' | 'CONSOLIDATION' {
  if (candles.length < 12) return 'CONSOLIDATION';
  const prev = candles.slice(-12, -6);
  const curr = candles.slice(-6);
  const prevHigh = Math.max(...prev.map((c) => c.high));
  const prevLow = Math.min(...prev.map((c) => c.low));
  const currHigh = Math.max(...curr.map((c) => c.high));
  const currLow = Math.min(...curr.map((c) => c.low));
  if (currHigh > prevHigh && currLow >= prevLow) return 'HH_HL';
  if (currLow < prevLow && currHigh <= prevHigh) return 'LH_LL';
  return 'CONSOLIDATION';
}

function calcAdx(candles: Candle[], period = 14): number {
  if (candles.length < period + 2) return 20;
  const plusDm: number[] = [];
  const minusDm: number[] = [];
  const trs: number[] = [];

  for (let i = 1; i < candles.length; i++) {
    const up = candles[i].high - candles[i - 1].high;
    const down = candles[i - 1].low - candles[i].low;
    plusDm.push(up > down && up > 0 ? up : 0);
    minusDm.push(down > up && down > 0 ? down : 0);
    trs.push(
      Math.max(
        candles[i].high - candles[i].low,
        Math.abs(candles[i].high - candles[i - 1].close),
        Math.abs(candles[i].low - candles[i - 1].close)
      )
    );
  }

  let smoothTr = trs.slice(0, period).reduce((a, b) => a + b, 0);
  let smoothPlus = plusDm.slice(0, period).reduce((a, b) => a + b, 0);
  let smoothMinus = minusDm.slice(0, period).reduce((a, b) => a + b, 0);
  const dxList: number[] = [];

  for (let i = period; i < trs.length; i++) {
    smoothTr = smoothTr - smoothTr / period + trs[i];
    smoothPlus = smoothPlus - smoothPlus / period + plusDm[i];
    smoothMinus = smoothMinus - smoothMinus / period + minusDm[i];
    const pDi = smoothTr > 0 ? (smoothPlus / smoothTr) * 100 : 0;
    const mDi = smoothTr > 0 ? (smoothMinus / smoothTr) * 100 : 0;
    const diSum = pDi + mDi;
    dxList.push(diSum > 0 ? (Math.abs(pDi - mDi) / diSum) * 100 : 0);
  }

  if (dxList.length === 0) return 20;
  const recent = dxList.slice(-period);
  const adx = recent.reduce((a, b) => a + b, 0) / recent.length;
  return Number(Math.max(0, Math.min(100, adx)).toFixed(1));
}

export function computeIndicators(
  timeframe: Timeframe,
  candles: Candle[]
): TimeframeIndicators | null {
  if (candles.length < 25) return null;
  const closes = candles.map((c) => c.close);

  const ema9Arr = emaSeries(closes, 9);
  const ema21Arr = emaSeries(closes, 21);
  const ema50Arr = emaSeries(closes, 50);
  const ema200Arr = emaSeries(closes, 200);

  const ema9 = Number(ema9Arr[ema9Arr.length - 1].toFixed(3));
  const ema21 = Number(ema21Arr[ema21Arr.length - 1].toFixed(3));
  const ema50 = Number(ema50Arr[ema50Arr.length - 1].toFixed(3));
  const ema200 = Number(ema200Arr[ema200Arr.length - 1].toFixed(3));
  const prevEma9 = ema9Arr[Math.max(0, ema9Arr.length - 4)];
  const emaSlope = Number((ema9 - prevEma9).toFixed(3));
  const prevEma200 = ema200Arr[Math.max(0, ema200Arr.length - 5)];
  const ema200Slope = Number((ema200 - prevEma200).toFixed(3));

  const ema12Arr = emaSeries(closes, 12);
  const ema26Arr = emaSeries(closes, 26);
  const macdLine = ema12Arr.map((v, idx) => v - ema26Arr[idx]);
  const macdSigArr = emaSeries(macdLine, 9);
  const macd = Number(macdLine[macdLine.length - 1].toFixed(3));
  const macdSignal = Number(macdSigArr[macdSigArr.length - 1].toFixed(3));
  const macdHist = Number((macd - macdSignal).toFixed(3));

  const rsi14 = calcRsi(closes, 14);
  const atr14 = calcAtr(candles, 14);
  const adx14 = calcAdx(candles, 14);
  const vwap = calcVwap(candles);
  const bb = calcBollinger(closes, 20, 2.0);
  const bbWidthPct = bb.middle > 0 ? Number((((bb.upper - bb.lower) / bb.middle) * 100).toFixed(3)) : 0;
  const { support, resistance } = calcSupportResistance(candles);
  const structure = detectStructure(candles);

  const lastPrice = closes[closes.length - 1];
  const prevClose3 = closes[Math.max(0, closes.length - 4)];
  const momentumDelta = Number((lastPrice - prevClose3).toFixed(3));

  let trend: TimeframeIndicators['trend'] = 'RANGING';
  if (ema9 > ema21 && ema21 > ema50 && lastPrice > ema21) {
    trend = 'BULLISH';
  } else if (ema9 < ema21 && ema21 < ema50 && lastPrice < ema21) {
    trend = 'BEARISH';
  }

  const isTrendAligned =
    (ema9 > ema21 && ema21 > ema50 && ema50 >= ema200 && lastPrice > ema21) ||
    (ema9 < ema21 && ema21 < ema50 && ema50 <= ema200 && lastPrice < ema21);
  const trendStrength = Number(Math.min(100, adx14 * 1.8 + (isTrendAligned ? 35 : 0)).toFixed(1));
  const atrStretchFromEma50 = atr14 > 0 ? Math.abs(lastPrice - ema50) / atr14 : 0;
  const extendedMove = atrStretchFromEma50 >= 2.6;
  const momentumExhaustion = extendedMove || rsi14 >= 78 || rsi14 <= 22;

  const atrRatio = lastPrice > 0 ? (atr14 / lastPrice) * 10000 : 10; // in bps
  let volatilityRegime: TimeframeIndicators['volatilityRegime'] = 'NORMAL';
  if (atrRatio < 1.2) volatilityRegime = 'LOW';
  else if (atrRatio > 9.5) volatilityRegime = 'EXTREME';
  else if (atrRatio > 4.8) volatilityRegime = 'HIGH';

  return {
    timeframe,
    ema9,
    ema21,
    ema50,
    ema200,
    ema200Slope,
    trendStrength,
    isTrendAligned,
    extendedMove,
    momentumExhaustion,
    rsi14,
    macd,
    macdSignal,
    macdHist,
    atr14,
    vwap,
    bbUpper: bb.upper,
    bbMiddle: bb.middle,
    bbLower: bb.lower,
    support,
    resistance,
    trend,
    structure,
    volatilityRegime,
    momentumDelta,
    adx14,
    emaSlope,
    bbWidthPct,
  };
}
