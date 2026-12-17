import crypto from 'node:crypto';
import type {
  ActiveDirectionMode,
  Candle,
  MarketTick,
  MultiTimeframeIntelligence,
  RiskConfig,
  TimeframeIndicators,
  TradeSignal,
  TradingFrequency,
} from './types.ts';

export interface StrategyContext {
  tick: MarketTick;
  recentTicks: MarketTick[];
  m1Candles: Candle[];
  m1: TimeframeIndicators | null;
  m3?: TimeframeIndicators | null;
  m5: TimeframeIndicators | null;
  m10?: TimeframeIndicators | null;
  m15: TimeframeIndicators | null;
  h1?: TimeframeIndicators | null;
  h4?: TimeframeIndicators | null;
  marketStructure?: MultiTimeframeIntelligence | null;
  riskConfig: RiskConfig;
  lockedDirection?: ActiveDirectionMode;
}

export function getFrequencyThreshold(
  freq: TradingFrequency,
  customMin?: number,
  regime?: string
): number {
  let baseline = freq === 'AGGRESSIVE' ? 44 : freq === 'ACTIVE' ? 56 : 66;
  if (regime === 'TRENDING' || regime === 'VOLATILE') {
    baseline = Math.max(40, baseline - 4);
  }
  if (typeof customMin === 'number' && Number.isFinite(customMin) && customMin >= 40) {
    return customMin;
  }
  return baseline;
}

export function evaluateXauusdSignal(ctx: StrategyContext): TradeSignal {
  const {
    tick,
    recentTicks,
    m1Candles,
    m1,
    m3 = null,
    m5,
    m10 = null,
    m15,
    h1 = null,
    h4 = null,
    marketStructure = null,
    riskConfig,
    lockedDirection = 'FLAT',
  } = ctx;
  const id = `SIG-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

  const rulesPassed: string[] = [];
  const rulesFailed: string[] = [];

  if (!m1 || !m5 || !m15 || m1Candles.length < 10) {
    return {
      id,
      timestamp: Date.now(),
      direction: 'HOLD',
      setupType: 'NO_SETUP',
      confidence: 0,
      buyConfidence: 0,
      sellConfidence: 0,
      buySetupType: 'NO_SETUP',
      sellSetupType: 'NO_SETUP',
      signalFingerprint: 'NONE',
      entryPrice: tick.mid,
      stopLoss: 0,
      takeProfit: 0,
      spreadOk: false,
      volatilityOk: false,
      riskOk: false,
      rulesPassed: [],
      rulesFailed: ['Insufficient M1/M5/M15 candle depth'],
      reason: 'Awaiting full multi-timeframe bar buffer',
    };
  }

  // 1. Liquidity, Freshness & Spread Guard
  const spreadOk = !tick.stale && tick.spreadPoints <= riskConfig.maxSpreadPoints;
  if (spreadOk) {
    rulesPassed.push(`Spread ${tick.spreadPoints} pts <= ${riskConfig.maxSpreadPoints} pts cap`);
  } else {
    rulesFailed.push(
      tick.stale
        ? 'Market tick is stale — execution blocked'
        : `Spread ${tick.spreadPoints} pts exceeds ${riskConfig.maxSpreadPoints} pts cap`
    );
  }

  // 2. Volatility condition check (avoid dead market or abnormal spike; aggressive allows slightly lower ATR floor)
  const minAtr = riskConfig.tradingFrequency === 'AGGRESSIVE' ? 0.22 : 0.32;
  const volatilityOk = m1.volatilityRegime !== 'EXTREME' && m1.atr14 >= minAtr;
  if (volatilityOk) {
    rulesPassed.push(`ATR(M1)=${m1.atr14.toFixed(3)} (${m1.volatilityRegime} regime)`);
  } else {
    rulesFailed.push(
      `ATR(M1)=${m1.atr14.toFixed(3)} outside safe scalping regime (${m1.volatilityRegime})`
    );
  }

  // 3. Tick-level momentum impulse & micro-acceleration (4-tick, 8-tick & order-flow balance)
  let tickVelocity8 = 0;
  let tickVelocity4 = 0;
  let tickAcceleration = 0;
  let tickImbalanceRatio = 0.5;
  if (recentTicks.length >= 6) {
    const first8 = recentTicks[Math.max(0, recentTicks.length - 8)].mid;
    const last = recentTicks[recentTicks.length - 1].mid;
    tickVelocity8 = Number((last - first8).toFixed(3));
  }
  if (recentTicks.length >= 4) {
    const first4 = recentTicks[Math.max(0, recentTicks.length - 4)].mid;
    const last = recentTicks[recentTicks.length - 1].mid;
    tickVelocity4 = Number((last - first4).toFixed(3));
    tickAcceleration = Number((tickVelocity4 * 2 - tickVelocity8).toFixed(3));
  }
  if (recentTicks.length >= 8) {
    let upTicks = 0;
    let downTicks = 0;
    for (let i = recentTicks.length - 8; i < recentTicks.length; i++) {
      const diff = recentTicks[i].mid - recentTicks[i - 1].mid;
      if (diff > 0.001) upTicks++;
      else if (diff < -0.001) downTicks++;
    }
    const tot = upTicks + downTicks;
    if (tot > 0) tickImbalanceRatio = upTicks / tot;
  }

  const lastBar = m1Candles[m1Candles.length - 1];
  const prevBar = m1Candles[m1Candles.length - 2];
  const recentHigh = Math.max(...m1Candles.slice(-6, -1).map((c) => c.high));
  const recentLow = Math.min(...m1Candles.slice(-6, -1).map((c) => c.low));

  // Independent BUY and SELL scoring across complementary detectors
  let bullScore = 0;
  let bearScore = 0;
  const bullReasons: string[] = [];
  const bearReasons: string[] = [];
  let buySetup: TradeSignal['setupType'] = 'NO_SETUP';
  let sellSetup: TradeSignal['setupType'] = 'NO_SETUP';

  // Detector A: Institutional Trend Alignment (H1 + H4 + M15 + M5)
  if (h1?.trend === 'BULLISH' || marketStructure?.primaryH1Trend === 'BULLISH') {
    bullScore += 18;
    bullReasons.push('H1 primary trend BULLISH (EMA21/50/200)');
  } else if (h1?.trend === 'BEARISH' || marketStructure?.primaryH1Trend === 'BEARISH') {
    bearScore += 18;
    bearReasons.push('H1 primary trend BEARISH (EMA21/50/200)');
  }

  if (h4?.trend === 'BULLISH' || marketStructure?.macroH4Structure === 'BULLISH') {
    bullScore += 12;
    bullReasons.push('H4 macro structure BULLISH');
  } else if (h4?.trend === 'BEARISH' || marketStructure?.macroH4Structure === 'BEARISH') {
    bearScore += 12;
    bearReasons.push('H4 macro structure BEARISH');
  }

  if (m15.trend === 'BULLISH') {
    bullScore += 14;
    bullReasons.push('M15 EMA9>21>50 bullish');
  } else if (m15.trend === 'BEARISH') {
    bearScore += 14;
    bearReasons.push('M15 EMA9<21<50 bearish');
  }

  if (m5.trend === 'BULLISH') {
    bullScore += 12;
    bullReasons.push('M5 trend bullish');
  } else if (m5.trend === 'BEARISH') {
    bearScore += 12;
    bearReasons.push('M5 trend bearish');
  }

  // Detector A2: Institutional 4-Timeframe Unison Alignment
  const mtfBullUnison =
    (h1?.trend === 'BULLISH' || marketStructure?.primaryH1Trend === 'BULLISH') &&
    m15.trend === 'BULLISH' &&
    m5.trend === 'BULLISH' &&
    m1.ema9 > m1.ema21;
  const mtfBearUnison =
    (h1?.trend === 'BEARISH' || marketStructure?.primaryH1Trend === 'BEARISH') &&
    m15.trend === 'BEARISH' &&
    m5.trend === 'BEARISH' &&
    m1.ema9 < m1.ema21;
  if (mtfBullUnison) {
    bullScore += 8;
    bullReasons.push('MTF 4-Timeframe institutional unison alignment (H1+M15+M5+M1)');
  } else if (mtfBearUnison) {
    bearScore += 8;
    bearReasons.push('MTF 4-Timeframe institutional unison alignment (H1+M15+M5+M1)');
  }

  // Detector B: Short-term M1 Trend & VWAP Confluence
  if (m1.ema9 > m1.ema21) {
    bullScore += 12;
    bullReasons.push('M1 EMA9>21');
    if (tick.bid > m1.vwap) {
      bullScore += 6;
      bullReasons.push('Price > VWAP');
    }
    if (tick.bid >= m1.vwap && tick.bid <= m1.vwap + m1.atr14 * 0.35 && tickVelocity4 > 0.02) {
      bullScore += 6;
      bullReasons.push('VWAP support micro-bounce confirmed');
    }
  } else if (m1.ema9 < m1.ema21) {
    bearScore += 12;
    bearReasons.push('M1 EMA9<21');
    if (tick.ask < m1.vwap) {
      bearScore += 6;
      bearReasons.push('Price < VWAP');
    }
    if (tick.ask <= m1.vwap && tick.ask >= m1.vwap - m1.atr14 * 0.35 && tickVelocity4 < -0.02) {
      bearScore += 6;
      bearReasons.push('VWAP resistance micro-rejection confirmed');
    }
  }

  // Detector C: Tick Momentum & MACD Impulse with Acceleration Filter
  if (tickVelocity8 >= 0.12 || tickVelocity4 >= 0.08) {
    const isAccelerating = tickAcceleration > 0 || tickImbalanceRatio >= 0.60;
    bullScore += isAccelerating ? 18 : 14;
    bullReasons.push(
      isAccelerating
        ? `Tick momentum +${tickVelocity8.toFixed(3)} (accel +${tickAcceleration.toFixed(3)}, flow ${(tickImbalanceRatio * 100).toFixed(0)}% bulls)`
        : `Tick momentum +${tickVelocity8.toFixed(3)}`
    );
    buySetup = 'MOMENTUM_SCALP';
  } else if (tickVelocity8 <= -0.12 || tickVelocity4 <= -0.08) {
    const isAccelerating = tickAcceleration < 0 || tickImbalanceRatio <= 0.40;
    bearScore += isAccelerating ? 18 : 14;
    bearReasons.push(
      isAccelerating
        ? `Tick momentum ${tickVelocity8.toFixed(3)} (accel ${tickAcceleration.toFixed(3)}, flow ${((1 - tickImbalanceRatio) * 100).toFixed(0)}% bears)`
        : `Tick momentum ${tickVelocity8.toFixed(3)}`
    );
    sellSetup = 'MOMENTUM_SCALP';
  }

  if (m1.macdHist > 0) {
    bullScore += m5.macdHist > 0 ? 12 : 7;
    bullReasons.push('MACD histogram positive');
  } else if (m1.macdHist < 0) {
    bearScore += m5.macdHist < 0 ? 12 : 7;
    bearReasons.push('MACD histogram negative');
  }

  // RSI momentum zone
  if (m1.rsi14 >= 51 && m1.rsi14 <= 72) {
    bullScore += 10;
    bullReasons.push(`M1 RSI ${m1.rsi14.toFixed(1)} bullish zone`);
  } else if (m1.rsi14 <= 49 && m1.rsi14 >= 28) {
    bearScore += 10;
    bearReasons.push(`M1 RSI ${m1.rsi14.toFixed(1)} bearish zone`);
  }

  // Market Structure
  if (m1.structure === 'HH_HL') {
    bullScore += 8;
    bullReasons.push('M1 HH/HL structure');
  } else if (m1.structure === 'LH_LL') {
    bearScore += 8;
    bearReasons.push('M1 LH/LL structure');
  }

  // Detector D: High-Quality Pullback Rejection (EMA9 / EMA21 bounce)
  const distToEma21 = Math.abs(tick.mid - m1.ema21);
  const distToEma9 = Math.abs(tick.mid - m1.ema9);
  if (
    (distToEma21 <= m1.atr14 * 0.75 || distToEma9 <= m1.atr14 * 0.45) &&
    (m5.trend === 'BULLISH' || m1.ema9 > m1.ema21) &&
    tickVelocity4 > 0.03
  ) {
    bullScore += 15;
    bullReasons.push('EMA pullback rejection long');
    buySetup = 'PULLBACK_ENTRY';
  } else if (
    (distToEma21 <= m1.atr14 * 0.75 || distToEma9 <= m1.atr14 * 0.45) &&
    (m5.trend === 'BEARISH' || m1.ema9 < m1.ema21) &&
    tickVelocity4 < -0.03
  ) {
    bearScore += 15;
    bearReasons.push('EMA pullback rejection short');
    sellSetup = 'PULLBACK_ENTRY';
  }

  // Detector E: Confirmed Tick / Range Breakout & Bollinger Squeeze Expansion
  const inSqueeze = m1.bbWidthPct > 0 && m1.bbWidthPct < 0.14;
  if (
    (tick.ask > recentHigh || lastBar.close > prevBar.high) &&
    tick.mid > m1.bbMiddle &&
    tickVelocity8 >= 0.08
  ) {
    bullScore += 16;
    bullReasons.push('Range breakout + BB upper half');
    buySetup = 'BREAKOUT_CONFIRMATION';
  } else if (
    (tick.bid < recentLow || lastBar.close < prevBar.low) &&
    tick.mid < m1.bbMiddle &&
    tickVelocity8 <= -0.08
  ) {
    bearScore += 16;
    bearReasons.push('Range breakdown + BB lower half');
    sellSetup = 'BREAKOUT_CONFIRMATION';
  }

  const squeezeBullTrigger = inSqueeze && (tick.ask > m1.bbUpper || tickVelocity8 >= 0.1);
  const squeezeBearTrigger = inSqueeze && (tick.bid < m1.bbLower || tickVelocity8 <= -0.1);
  if (squeezeBullTrigger) {
    bullScore += 10;
    bullReasons.push(`BB squeeze (${m1.bbWidthPct.toFixed(2)}%) upside expansion`);
    if (buySetup === 'NO_SETUP') buySetup = 'BREAKOUT_CONFIRMATION';
  } else if (squeezeBearTrigger) {
    bearScore += 10;
    bearReasons.push(`BB squeeze (${m1.bbWidthPct.toFixed(2)}%) downside expansion`);
    if (sellSetup === 'NO_SETUP') sellSetup = 'BREAKOUT_CONFIRMATION';
  }

  // Detector E2: Liquidity Sweep / False-Breakout Trap (sweeps recent high/low then snaps back)
  const sweptHigh =
    tick.ask >= recentHigh &&
    (tickVelocity4 < -0.04 || (lastBar.high > prevBar.high && lastBar.close < lastBar.open));
  const sweptLow =
    tick.bid <= recentLow &&
    (tickVelocity4 > 0.04 || (lastBar.low < prevBar.low && lastBar.close > lastBar.open));
  if (sweptLow) {
    bullScore += 22;
    bullReasons.push(`Sell-side liquidity sweep below ${recentLow.toFixed(3)} + snap reversal`);
    buySetup = 'LIQUIDITY_SWEEP';
  } else if (sweptHigh) {
    bearScore += 22;
    bearReasons.push(`Buy-side liquidity sweep above ${recentHigh.toFixed(3)} + snap rejection`);
    sellSetup = 'LIQUIDITY_SWEEP';
  }

  // Detector F: Confirmed Mean-Reversion / Extreme Reversal
  if (tick.mid <= m1.bbLower && m1.rsi14 < 33 && tickVelocity4 > 0.04) {
    bullScore += 20;
    bullReasons.push('Lower BB + RSI oversold reversal snap');
    buySetup = 'REVERSAL_DETECTION';
  } else if (tick.mid >= m1.bbUpper && m1.rsi14 > 67 && tickVelocity4 < -0.04) {
    bearScore += 20;
    bearReasons.push('Upper BB + RSI overbought reversal snap');
    sellSetup = 'REVERSAL_DETECTION';
  }

  // Detector G: MTF EMA9 Slope Alignment (M1 + M5)
  if (m1.emaSlope > 0 && m5.emaSlope > 0) {
    bullScore += 8;
    bullReasons.push(`M1+M5 EMA9 slope rising (+${m1.emaSlope.toFixed(3)})`);
  } else if (m1.emaSlope < 0 && m5.emaSlope < 0) {
    bearScore += 8;
    bearReasons.push(`M1+M5 EMA9 slope falling (${m1.emaSlope.toFixed(3)})`);
  }

  // Detector H: M1 Candle Rejection Wick (buyer/seller defense)
  const barRange = lastBar.high - lastBar.low;
  if (barRange >= Math.max(0.15, m1.atr14 * 0.25)) {
    const lowerWick = Math.min(lastBar.open, lastBar.close) - lastBar.low;
    const upperWick = lastBar.high - Math.max(lastBar.open, lastBar.close);
    if (lowerWick / barRange > 0.45 && tickVelocity4 >= 0) {
      bullScore += 8;
      bullReasons.push('M1 lower-wick buyer rejection');
    }
    if (upperWick / barRange > 0.45 && tickVelocity4 <= 0) {
      bearScore += 8;
      bearReasons.push('M1 upper-wick seller rejection');
    }
  }

  // Detector I: ADX14 Trend Strength Boost & Low-ADX Chop Filter
  if (m1.adx14 >= 22) {
    if (m1.ema9 > m1.ema21) {
      bullScore += 10;
      bullReasons.push(`M1 ADX14=${m1.adx14.toFixed(1)} strong bullish trend`);
    } else if (m1.ema9 < m1.ema21) {
      bearScore += 10;
      bearReasons.push(`M1 ADX14=${m1.adx14.toFixed(1)} strong bearish trend`);
    }
  } else if (m1.adx14 < 14 && m5.adx14 < 15 && !squeezeBullTrigger && !squeezeBearTrigger) {
    bullScore = Math.max(0, bullScore - 12);
    bearScore = Math.max(0, bearScore - 12);
    rulesFailed.push(
      `Chop filter: low trend strength (M1 ADX=${m1.adx14.toFixed(1)}, M5 ADX=${m5.adx14.toFixed(1)}) -12`
    );
  }

  // Detector J: Spread-to-ATR Efficiency Filter
  if (tick.spread > m1.atr14 * 0.45) {
    bullScore = Math.max(0, bullScore - 10);
    bearScore = Math.max(0, bearScore - 10);
    rulesFailed.push(
      `Spread/ATR efficiency penalty: spread $${tick.spread.toFixed(3)} > 45% of ATR $${m1.atr14.toFixed(3)} (-10)`
    );
  }

  // Detector K: M3 / M10 & Multi-Timeframe Structure Engine Confluence
  if (m10?.trend === 'BULLISH') {
    bullScore += 8;
    bullReasons.push('M10 structure/EMA bullish');
  } else if (m10?.trend === 'BEARISH') {
    bearScore += 8;
    bearReasons.push('M10 structure/EMA bearish');
  }
  if (m3?.trend === 'BULLISH') {
    bullScore += 6;
    bullReasons.push('M3 setup bullish');
  } else if (m3?.trend === 'BEARISH') {
    bearScore += 6;
    bearReasons.push('M3 setup bearish');
  }
  if (marketStructure) {
    if (
      marketStructure.macroDirection === 'BULLISH' &&
      marketStructure.structureConfirmation === 'BULLISH'
    ) {
      bullScore += 10;
      bullReasons.push(`MTF structure aligned BULLISH (${marketStructure.confluenceScore})`);
    } else if (
      marketStructure.macroDirection === 'BEARISH' &&
      marketStructure.structureConfirmation === 'BEARISH'
    ) {
      bearScore += 10;
      bearReasons.push(`MTF structure aligned BEARISH (${marketStructure.confluenceScore})`);
    }
    if (marketStructure.executionTrigger === 'BUY_READY') {
      bullScore += 6;
      bullReasons.push('M1 confirmed BOS/CHoCH BUY trigger');
    } else if (marketStructure.executionTrigger === 'SELL_READY') {
      bearScore += 6;
      bearReasons.push('M1 confirmed BOS/CHoCH SELL trigger');
    }
    if (marketStructure.trendAcceptance?.currentState === 'TREND_TRANSITION') {
      bullScore = Math.max(0, bullScore - 10);
      bearScore = Math.max(0, bearScore - 10);
      rulesFailed.push('Trend State = TREND_TRANSITION (-10 caution)');
    }

    // Pullback and Breakout Confirmation Setups
    if (marketStructure.pullbackConfirmed) {
      if (marketStructure.macroDirection === 'BULLISH' || marketStructure.primaryH1Trend === 'BULLISH') {
        bullScore += 14;
        bullReasons.push('Confirmed high-probability pullback to EMA21/50');
        buySetup = 'PULLBACK_ENTRY';
      } else if (marketStructure.macroDirection === 'BEARISH' || marketStructure.primaryH1Trend === 'BEARISH') {
        bearScore += 14;
        bearReasons.push('Confirmed high-probability pullback to EMA21/50');
        sellSetup = 'PULLBACK_ENTRY';
      }
    }

    if (marketStructure.breakoutConfirmed) {
      if (marketStructure.macroDirection === 'BULLISH') {
        bullScore += 12;
        bullReasons.push('Confirmed swing breakout with momentum');
        if (buySetup === 'NO_SETUP') buySetup = 'BREAKOUT_CONFIRMATION';
      } else if (marketStructure.macroDirection === 'BEARISH') {
        bearScore += 12;
        bearReasons.push('Confirmed swing breakdown with momentum');
        if (sellSetup === 'NO_SETUP') sellSetup = 'BREAKOUT_CONFIRMATION';
      }
    }

    // Anti-Chase Protection Guard (Never buy tops / sell bottoms when extended)
    if (marketStructure.antiChaseWarning || m15.extendedMove || h1?.extendedMove) {
      bullScore = Math.max(0, bullScore - 25);
      bearScore = Math.max(0, bearScore - 25);
      rulesFailed.push(marketStructure.antiChaseWarning || 'Anti-chase guard: Price extended > 2.6x ATR from EMA50');
    }

    // Trend Exhaustion Guard
    if (marketStructure.trendExhaustion || m15.momentumExhaustion) {
      bullScore = Math.max(0, bullScore - 15);
      bearScore = Math.max(0, bearScore - 15);
      rulesFailed.push('Trend exhaustion warning: Momentum divergence/climax detected');
    }
  }

  // Independent Setup Qualification Boost:
  // Complementary setups qualify independently without waiting for every indicator to agree
  if (buySetup !== 'NO_SETUP') {
    bullScore += 14;
    bullReasons.push(`Independent ${buySetup} setup qualification boost (+14)`);
  } else if (bullScore >= 42) {
    buySetup = 'TREND_CONTINUATION';
  }

  if (sellSetup !== 'NO_SETUP') {
    bearScore += 14;
    bearReasons.push(`Independent ${sellSetup} setup qualification boost (+14)`);
  } else if (bearScore >= 42) {
    sellSetup = 'TREND_CONTINUATION';
  }

  const buyConfidence = Math.min(100, bullScore);
  const sellConfidence = Math.min(100, bearScore);
  const threshold = getFrequencyThreshold(
    riskConfig.tradingFrequency,
    riskConfig.minSignalConfidence,
    m1.volatilityRegime
  );

  // Respect Strict Single-Direction Lock:
  // - FLAT MODE: pick stronger of BUY or SELL
  // - BUY MODE: only evaluate BUY opportunities (never SELL)
  // - SELL MODE: only evaluate SELL opportunities (never BUY)
  const isBull =
    lockedDirection === 'BUY'
      ? true
      : lockedDirection === 'SELL'
      ? false
      : buyConfidence >= sellConfidence;
  const rawConfidence = isBull ? buyConfidence : sellConfidence;
  const setupType = isBull ? buySetup : sellSetup;

  const direction: TradeSignal['direction'] =
    rawConfidence >= threshold && spreadOk && volatilityOk
      ? isBull
        ? 'BUY'
        : 'SELL'
      : 'HOLD';

  if (isBull) {
    rulesPassed.push(...bullReasons);
  } else {
    rulesPassed.push(...bearReasons);
  }

  if (lockedDirection === 'BUY') {
    rulesPassed.push('Direction Lock: BUY MODE (SELL entries blocked)');
  } else if (lockedDirection === 'SELL') {
    rulesPassed.push('Direction Lock: SELL MODE (BUY entries blocked)');
  } else {
    rulesPassed.push('Direction Lock: FLAT MODE (scanning strongest BUY or SELL)');
  }

  if (rawConfidence < threshold) {
    const lockNote =
      lockedDirection === 'BUY'
        ? ` · BUY MODE locked (SELL=${sellConfidence} ignored)`
        : lockedDirection === 'SELL'
        ? ` · SELL MODE locked (BUY=${buyConfidence} ignored)`
        : '';
    rulesFailed.push(
      `${riskConfig.tradingFrequency} score ${rawConfidence} < ${threshold} threshold (BUY=${buyConfidence}, SELL=${sellConfidence})${lockNote}`
    );
  }

  const entryPrice = direction === 'SELL' ? tick.bid : tick.ask;

  // Professional individual position-level Stop Loss and Take Profit (ATR-based)
  let stopLoss = 0;
  let takeProfit = 0;
  if (direction !== 'HOLD') {
    const atrSlDist = Math.max(1.8, Math.min(8.5, Number((m1.atr14 * 1.8).toFixed(3))));
    const atrTpDist = Number((atrSlDist * 2.5).toFixed(3));
    stopLoss =
      direction === 'SELL'
        ? Number((entryPrice + atrSlDist).toFixed(3))
        : Number((entryPrice - atrSlDist).toFixed(3));
    takeProfit =
      direction === 'SELL'
        ? Number((entryPrice - atrTpDist).toFixed(3))
        : Number((entryPrice + atrTpDist).toFixed(3));
  }

  // Unique signal fingerprint prevents duplicate orders firing off the exact same price level
  const priceBand = Math.round(entryPrice * 4); // $0.25 band granularity for responsive re-entry
  const signalFingerprint =
    direction === 'HOLD'
      ? 'HOLD'
      : `${direction}:${setupType}:${lastBar.time}:${priceBand}`;

  return {
    id,
    timestamp: Date.now(),
    direction,
    setupType: direction === 'HOLD' && rawConfidence < 40 ? 'NO_SETUP' : setupType,
    confidence: rawConfidence,
    buyConfidence,
    sellConfidence,
    buySetupType: buySetup,
    sellSetupType: sellSetup,
    signalFingerprint,
    entryPrice,
    stopLoss,
    takeProfit,
    spreadOk,
    volatilityOk,
    riskOk: spreadOk && volatilityOk,
    rulesPassed,
    rulesFailed,
    reason:
      direction === 'HOLD'
        ? rulesFailed[0] || 'Scanning XAUUSD setups'
        : `${direction} ${setupType} (${rawConfidence}/100 · ${riskConfig.tradingFrequency})`,
  };
}
