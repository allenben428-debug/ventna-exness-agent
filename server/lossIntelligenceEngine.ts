import crypto from 'node:crypto';
import {
  appendAuditLog,
  getClosedPositions,
  getRecentRecoveryVerifications,
  upsertRecoveryVerification,
} from './db.ts';
import type {
  AccountSnapshot,
  AdaptiveLearningProfile,
  AdaptiveSetupMetric,
  IntelligentLossMonitorState,
  LossRecoveryActionType,
  MarketFeaturesSnapshot,
  MarketLossClassification,
  MarketTick,
  MultiTimeframeIntelligence,
  OrderDirection,
  PositionLossTelemetry,
  PositionRecord,
  RecoveryActionVerification,
  RecoveryVerificationOutcome,
  RiskConfig,
  Timeframe,
  TimeframeIndicators,
  TradingModeRecoveryProfile,
  VolatilityStatus,
} from './types.ts';

export interface LossRecoveryDecision {
  state: IntelligentLossMonitorState;
  action: LossRecoveryActionType;
  targetExecutionId: string | null;
  suggestedStopLoss: number | null;
  reason: string;
}

export interface PreEntryPreventionEvaluation {
  blocked: boolean;
  reasons: string[];
  spreadRiskScore: number;
  slippageRiskScore: number;
  confidenceThresholdBoost: number;
  lotScaleMultiplier: number;
  cooldownRemainingSec: number;
}

export class LossIntelligenceEngine {
  private learningCache: AdaptiveLearningProfile | null = null;
  private lastLearningRefreshAt = 0;
  private lossCooldownUntil = 0;
  private lastActionExecutedAt = 0;
  private lastState: IntelligentLossMonitorState;
  private activeVerifications: RecoveryActionVerification[] = [];

  constructor() {
    this.activeVerifications = getRecentRecoveryVerifications(30);
    const defaultLearning = this.refreshAdaptiveLearning(true);
    this.lastState = {
      enabled: true,
      nonMartingaleEnforced: true,
      activeModeProfile: this.resolveTradingModeProfile(
        {
          tradingFrequency: 'AGGRESSIVE',
          trendCaptureMode: true,
        } as RiskConfig,
        'NORMAL'
      ),
      marketClassification: 'HEALTHY',
      recommendedAction: 'NONE',
      actionReason: 'Monitoring market structure and exposure',
      structureBias: 'NEUTRAL',
      pullbackConfidence: 0,
      reversalConfidence: 0,
      floatingDrawdownUsd: 0,
      floatingDrawdownPct: 0,
      worstLegLossUsd: 0,
      worstLegExecutionId: null,
      spreadRiskScore: 0,
      slippageRiskScore: 0,
      lossPreventionBlocked: false,
      lossPreventionReasons: [],
      lossCooldownRemainingSec: 0,
      exposureReductionApplied: false,
      learningProfile: defaultLearning,
      openLegRisks: [],
      recentVerifications: this.activeVerifications.slice(0, 15),
      updatedAt: Date.now(),
    };
  }

  public getState(): IntelligentLossMonitorState {
    return this.lastState;
  }

  public getLearningProfile(): AdaptiveLearningProfile {
    return this.refreshAdaptiveLearning(false);
  }

  public triggerLossCooldown(seconds: number, reason?: string): void {
    const cleanSec = Math.max(5, Math.min(300, Math.round(seconds)));
    this.lossCooldownUntil = Math.max(this.lossCooldownUntil, Date.now() + cleanSec * 1000);
    if (reason) {
      appendAuditLog('INFO', 'LOSS_PREVENTION', `Defensive cooldown engaged (${cleanSec}s): ${reason}`);
    }
  }

  public clearLossCooldownForTest(): void {
    this.lossCooldownUntil = 0;
  }

  public resolveTradingModeProfile(
    riskConfig: RiskConfig,
    volatilityRegime: 'LOW' | 'NORMAL' | 'HIGH' | 'EXTREME'
  ): TradingModeRecoveryProfile {
    const volShrink = volatilityRegime === 'EXTREME' ? 0.65 : volatilityRegime === 'HIGH' ? 0.80 : 1.0;

    if (riskConfig.trendCaptureMode && riskConfig.tradingFrequency === 'SELECTIVE') {
      return {
        modeLabel: 'TREND_CONSERVATIVE',
        pullbackAtrTolerance: Number((2.25 * (volatilityRegime === 'EXTREME' ? 0.85 : 1.0)).toFixed(2)),
        partialTrimDrawdownPct: Number((2.4 * volShrink).toFixed(2)),
        defensiveExitDrawdownPct: Number((4.2 * volShrink).toFixed(2)),
        maxExposureScaleFactor: volShrink,
        lossCooldownSec: 30,
      };
    }

    if (riskConfig.tradingFrequency === 'SELECTIVE') {
      return {
        modeLabel: 'SELECTIVE_CONSERVATIVE',
        pullbackAtrTolerance: 2.0,
        partialTrimDrawdownPct: Number((2.0 * volShrink).toFixed(2)),
        defensiveExitDrawdownPct: Number((3.6 * volShrink).toFixed(2)),
        maxExposureScaleFactor: volShrink,
        lossCooldownSec: 30,
      };
    }

    if (riskConfig.tradingFrequency === 'ACTIVE') {
      return {
        modeLabel: 'ACTIVE_HFT',
        pullbackAtrTolerance: 1.75,
        partialTrimDrawdownPct: Number((1.8 * volShrink).toFixed(2)),
        defensiveExitDrawdownPct: Number((3.2 * volShrink).toFixed(2)),
        maxExposureScaleFactor: volShrink,
        lossCooldownSec: 20,
      };
    }

    // AGGRESSIVE scalping mode: patient drawdown tolerance, wider pullback tolerance to prevent premature trimming
    return {
      modeLabel: riskConfig.trendCaptureMode ? 'AGGRESSIVE_TREND_SCALP' : 'AGGRESSIVE_SCALPING',
      pullbackAtrTolerance: riskConfig.trendCaptureMode ? 2.45 : 2.10,
      partialTrimDrawdownPct: Number((4.5 * volShrink).toFixed(2)),
      defensiveExitDrawdownPct: Number((8.5 * volShrink).toFixed(2)),
      maxExposureScaleFactor: volShrink,
      lossCooldownSec: 10,
    };
  }

  /**
   * 8. Adaptive Learning Engine:
   * Analyzes persisted closed trades from SQLite (real outcomes only) to tune bounded
   * risk scaling (NEVER > 1.0, NEVER martingale) and setup quality filtering.
   */
  public refreshAdaptiveLearning(
    force = false,
    overrideClosed?: PositionRecord[]
  ): AdaptiveLearningProfile {
    const now = Date.now();
    if (!force && !overrideClosed && this.learningCache && now - this.lastLearningRefreshAt < 4_000) {
      return this.learningCache;
    }

    const rawClosed = overrideClosed ?? getClosedPositions(150);
    // Exclude synthetic verification test artifacts unless explicitly passed via overrideClosed
    const closed = overrideClosed
      ? rawClosed
      : rawClosed.filter(
          (p) =>
            !p.executionId.startsWith('TEST') &&
            !p.executionId.startsWith('VER') &&
            !p.basketId.startsWith('BSK-T') &&
            !p.basketId.startsWith('BSK-VER')
        );

    const sampleSize = closed.length;
    let wins = 0;
    let losses = 0;
    let grossWinUsd = 0;
    let grossLossUsd = 0;
    let lossStreak = 0;
    let winStreak = 0;
    let maeSum = 0;
    let mfeSum = 0;

    // Closed list is ordered DESC by closed_at — compute active streak from newest backwards
    for (let i = 0; i < closed.length; i++) {
      const p = closed[i];
      const rp = p.realizedProfit ?? 0;
      if (rp >= 0) {
        if (i === winStreak && lossStreak === 0) winStreak += 1;
        wins += 1;
        grossWinUsd += rp;
        mfeSum += rp;
      } else {
        if (i === lossStreak && winStreak === 0) lossStreak += 1;
        losses += 1;
        grossLossUsd += Math.abs(rp);
        maeSum += Math.abs(rp);
      }
    }

    const recentWinRatePct = sampleSize > 0 ? Number(((wins / sampleSize) * 100).toFixed(1)) : 0;
    const profitFactor =
      grossLossUsd > 0
        ? Number((grossWinUsd / grossLossUsd).toFixed(2))
        : grossWinUsd > 0
        ? 9.9
        : 1.0;

    // Setup-level performance aggregation
    const setupMap = new Map<string, { total: number; wins: number; losses: number; net: number; lossSum: number }>();
    for (const p of closed) {
      const key = p.setupType || 'UNKNOWN';
      const cur = setupMap.get(key) ?? { total: 0, wins: 0, losses: 0, net: 0, lossSum: 0 };
      const rp = p.realizedProfit ?? 0;
      cur.total += 1;
      cur.net += rp;
      if (rp >= 0) {
        cur.wins += 1;
      } else {
        cur.losses += 1;
        cur.lossSum += Math.abs(rp);
      }
      setupMap.set(key, cur);
    }

    const setupMetrics: AdaptiveSetupMetric[] = [];
    const blockedSetups: string[] = [];
    for (const [setupType, st] of setupMap.entries()) {
      const wr = st.total > 0 ? Number(((st.wins / st.total) * 100).toFixed(1)) : 0;
      const throttled = st.total >= 4 && wr < 30 && st.net < 0;
      if (throttled) blockedSetups.push(setupType);
      setupMetrics.push({
        setupType,
        totalTrades: st.total,
        wins: st.wins,
        losses: st.losses,
        winRatePct: wr,
        netProfitUsd: Number(st.net.toFixed(2)),
        avgLossUsd: st.losses > 0 ? Number((st.lossSum / st.losses).toFixed(2)) : 0,
        throttled,
      });
    }
    setupMetrics.sort((a, b) => b.totalTrades - a.totalTrades);

    // Strictly non-martingale adaptive scaling: ONLY reduces lots or tightens gates under loss pressure
    let lotScaleMultiplier = 1.0;
    let confidenceAdjustment = 0;
    let extraCooldownSec = 0;
    let riskRegimeLabel: AdaptiveLearningProfile['riskRegimeLabel'] = 'OPTIMAL';
    let rationale = 'Balanced historical execution profile — standard risk scaling active (1.00x)';

    if (lossStreak >= 4) {
      lotScaleMultiplier = 0.50;
      confidenceAdjustment = 12;
      extraCooldownSec = 45;
      riskRegimeLabel = 'DEFENSIVE';
      rationale = `Defensive protection (${lossStreak} consecutive losses): lot sizing capped at 0.50x, confidence +12, cooldown +45s`;
    } else if (lossStreak === 3) {
      lotScaleMultiplier = 0.65;
      confidenceAdjustment = 8;
      extraCooldownSec = 30;
      riskRegimeLabel = 'DEFENSIVE';
      rationale = `Loss-streak defense (3 losses): lot sizing scaled to 0.65x, confidence +8, cooldown +30s`;
    } else if (lossStreak === 2) {
      lotScaleMultiplier = 0.80;
      confidenceAdjustment = 4;
      extraCooldownSec = 15;
      riskRegimeLabel = 'CAUTIOUS';
      rationale = `Early caution (2 losses): lot sizing scaled to 0.80x, confidence +4, cooldown +15s`;
    } else if (sampleSize >= 6 && (profitFactor < 0.85 || recentWinRatePct < 42)) {
      lotScaleMultiplier = 0.70;
      confidenceAdjustment = 6;
      extraCooldownSec = 20;
      riskRegimeLabel = 'CAUTIOUS';
      rationale = `Sub-optimal rolling edge (WR ${recentWinRatePct}%, PF ${profitFactor}): scaled to 0.70x`;
    } else if (winStreak >= 3) {
      lotScaleMultiplier = 1.0;
      confidenceAdjustment = 0;
      extraCooldownSec = 0;
      riskRegimeLabel = 'OPTIMAL';
      rationale = `Healthy winning sequence (${winStreak} wins, PF ${profitFactor}): full baseline scaling (1.00x)`;
    }

    // Also incorporate recent ESCALATED_RISK verification feedback
    const recentEscalations = this.activeVerifications
      .slice(0, 5)
      .filter((v) => v.outcome === 'ESCALATED_RISK').length;
    if (recentEscalations >= 2) {
      lotScaleMultiplier = Math.max(0.40, Number((lotScaleMultiplier * 0.85).toFixed(2)));
      confidenceAdjustment = Math.min(15, confidenceAdjustment + 3);
      riskRegimeLabel = 'DEFENSIVE';
    }

    const profile: AdaptiveLearningProfile = {
      sampleSize,
      recentWinRatePct,
      lossStreak,
      winStreak,
      profitFactor,
      avgMaeUsd: losses > 0 ? Number((maeSum / losses).toFixed(2)) : 0,
      avgMfeUsd: wins > 0 ? Number((mfeSum / wins).toFixed(2)) : 0,
      lotScaleMultiplier: Math.max(0.40, Math.min(1.0, Number(lotScaleMultiplier.toFixed(2)))),
      confidenceAdjustment,
      extraCooldownSec,
      riskRegimeLabel,
      blockedSetups,
      setupMetrics: setupMetrics.slice(0, 8),
      lastUpdatedAt: now,
      rationale,
    };

    if (!overrideClosed) {
      this.learningCache = profile;
      this.lastLearningRefreshAt = now;
    }
    return profile;
  }

  /**
   * 7. Pre-Entry Loss Prevention Gate:
   * Blocks dangerous market conditions (spread spikes, slippage spikes, chop, toxic setups, active recovery cooldown)
   * BEFORE committing new orders.
   */
  public evaluatePreEntryLossPrevention(params: {
    setupType?: string;
    tick: MarketTick | null;
    indicators: Record<Timeframe, TimeframeIndicators | null>;
    features: MarketFeaturesSnapshot | null;
    volatilityStatus: VolatilityStatus;
    recentSlippagePoints: number[];
    riskConfig: RiskConfig;
    accountEquity?: number;
  }): PreEntryPreventionEvaluation {
    const learning = this.refreshAdaptiveLearning(false);
    const now = Date.now();
    const reasons: string[] = [];

    const m1 = params.indicators.M1;
    const m5 = params.indicators.M5;
    const atr = Math.max(0.35, m1?.atr14 ?? 1.2);
    const modeProfile = this.resolveTradingModeProfile(
      params.riskConfig,
      m1?.volatilityRegime ?? 'NORMAL'
    );

    const cooldownRemainingSec = Math.max(0, Math.ceil((this.lossCooldownUntil - now) / 1000));
    if (cooldownRemainingSec > 0) {
      reasons.push(`Defensive loss-recovery cooldown active (${cooldownRemainingSec}s remaining)`);
    }

    // Spread Risk Score (0-100)
    const maxSpread = Math.max(20, params.riskConfig.maxSpreadPoints || 250);
    const spreadPts = params.tick?.spreadPoints ?? 0;
    const spreadRatioToMax = spreadPts / maxSpread;
    const spreadVsAtr = params.tick ? params.tick.spread / atr : 0;
    const expRatio = params.features?.spread_health.expansionRatio ?? params.volatilityStatus.spreadExpansionRatio ?? 1;
    const spreadRiskScore = Math.min(
      100,
      Math.round(Math.max(spreadRatioToMax * 75, spreadVsAtr * 180, (expRatio - 1) * 60))
    );

    if (params.tick && (spreadVsAtr >= 0.48 || expRatio >= 2.15)) {
      reasons.push(
        `Loss Prevention: Spread-to-ATR cost too high (${params.tick.spreadPoints} pts = ${(spreadVsAtr * 100).toFixed(0)}% of M1 ATR)`
      );
    }

    // Slippage Risk Score (0-100)
    const avgSlipPts =
      params.recentSlippagePoints.length >= 3
        ? params.recentSlippagePoints.slice(-8).reduce((a, b) => a + b, 0) /
          Math.min(8, params.recentSlippagePoints.length)
        : 0;
    const maxSlip = Math.max(5, params.riskConfig.maxSlippagePoints || 25);
    const slippageRiskScore = Math.min(100, Math.round((avgSlipPts / maxSlip) * 100));
    if (avgSlipPts >= maxSlip * 0.90) {
      reasons.push(
        `Loss Prevention: Elevated broker slippage (${avgSlipPts.toFixed(1)} pts avg >= 90% of ${maxSlip} pts cap)`
      );
    }

    // Deteriorating dead-chop market guard
    if (m1 && m5 && m1.adx14 < 11.5 && m5.adx14 < 12.5 && m1.volatilityRegime === 'LOW') {
      reasons.push(
        `Loss Prevention: Dead low-ADX chop (M1 ADX ${m1.adx14.toFixed(1)} / M5 ADX ${m5.adx14.toFixed(1)})`
      );
    }

    // Adaptive blocked setup filter
    if (params.setupType && learning.blockedSetups.includes(params.setupType)) {
      reasons.push(
        `Adaptive Filter: Setup '${params.setupType}' temporarily throttled (<30% historical win rate & negative net)`
      );
    }

    // Combine mode volatility scaling & adaptive learning scaling (strictly <= 1.0)
    const combinedLotScale = Number(
      Math.max(0.35, Math.min(1.0, learning.lotScaleMultiplier * modeProfile.maxExposureScaleFactor)).toFixed(2)
    );

    return {
      blocked: reasons.length > 0,
      reasons,
      spreadRiskScore,
      slippageRiskScore,
      confidenceThresholdBoost: learning.confidenceAdjustment,
      lotScaleMultiplier: combinedLotScale,
      cooldownRemainingSec,
    };
  }

  /**
   * 2 & 5. Pullback vs Confirmed Trend Reversal Classification
   */
  public classifyPullbackVsReversal(params: {
    direction: OrderDirection;
    positions: PositionRecord[];
    tick: MarketTick;
    indicators: Record<Timeframe, TimeframeIndicators | null>;
    marketStructure: MultiTimeframeIntelligence | null;
    features: MarketFeaturesSnapshot | null;
    volatilityStatus: VolatilityStatus;
    riskConfig: RiskConfig;
    accountEquity: number;
  }): {
    classification: MarketLossClassification;
    pullbackConfidence: number;
    reversalConfidence: number;
    structureBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
    floatingDrawdownUsd: number;
    floatingDrawdownPct: number;
    worstLeg: PositionRecord | null;
    legRisks: PositionLossTelemetry[];
    modeProfile: TradingModeRecoveryProfile;
  } {
    const { direction, positions, tick, indicators, marketStructure, features, volatilityStatus, riskConfig } =
      params;
    const equity = Math.max(10, params.accountEquity || 100);
    const atr = Math.max(0.4, indicators.M1?.atr14 ?? 1.2);
    const volRegime = indicators.M1?.volatilityRegime ?? 'NORMAL';
    const modeProfile = this.resolveTradingModeProfile(riskConfig, volRegime);

    let totalNet = 0;
    let worstLeg: PositionRecord | null = null;
    let maxAdverseAtr = 0;
    const now = Date.now();
    const legRisks: PositionLossTelemetry[] = [];

    for (const p of positions) {
      totalNet += p.netProfit;
      if (!worstLeg || p.netProfit < worstLeg.netProfit) {
        worstLeg = p;
      }
      const exitPrice = p.direction === 'BUY' ? tick.bid : tick.ask;
      const adverseDist =
        p.direction === 'BUY' ? Math.max(0, p.entryPrice - exitPrice) : Math.max(0, exitPrice - p.entryPrice);
      const adverseAtr = Number((adverseDist / atr).toFixed(2));
      if (adverseAtr > maxAdverseAtr) maxAdverseAtr = adverseAtr;

      const ddPct = p.netProfit < 0 ? Number(((Math.abs(p.netProfit) / equity) * 100).toFixed(2)) : 0;
      let riskStatus: PositionLossTelemetry['riskStatus'] = 'PROFITABLE';
      if (p.netProfit < 0) {
        if (ddPct >= modeProfile.defensiveExitDrawdownPct / Math.max(1, positions.length * 0.6)) {
          riskStatus = 'CRITICAL';
        } else if (adverseAtr >= modeProfile.pullbackAtrTolerance) {
          riskStatus = 'AT_RISK';
        } else if (adverseAtr >= 0.65) {
          riskStatus = 'PULLBACK_HOLD';
        } else {
          riskStatus = 'MINOR_NOISE';
        }
      }

      legRisks.push({
        executionId: p.executionId,
        symbol: p.symbol,
        direction: p.direction,
        volume: p.volume,
        entryPrice: p.entryPrice,
        currentPrice: p.currentPrice,
        stopLoss: p.stopLoss,
        floatingProfit: p.floatingProfit,
        netProfit: p.netProfit,
        drawdownPctOfEquity: ddPct,
        adverseAtrMultiple: adverseAtr,
        heldSec: Math.max(0, Math.round((now - p.entryTimestamp) / 1000)),
        riskStatus,
      });
    }

    const floatingDrawdownUsd = totalNet < 0 ? Number(Math.abs(totalNet).toFixed(2)) : 0;
    const floatingDrawdownPct = Number(((floatingDrawdownUsd / equity) * 100).toFixed(2));
    const structureBias = marketStructure?.overallBias ?? 'NEUTRAL';

    if (totalNet >= 0) {
      return {
        classification: 'HEALTHY',
        pullbackConfidence: 0,
        reversalConfidence: 0,
        structureBias,
        floatingDrawdownUsd: 0,
        floatingDrawdownPct: 0,
        worstLeg,
        legRisks,
        modeProfile,
      };
    }

    // Score Pullback vs Trend Reversal evidence using H4/H1/M15/M10/M5/M3/M1 + tick flow + invalidation
    const expectedTrendBias = direction === 'BUY' ? 'BULLISH' : 'BEARISH';
    const oppositeTrendBias = direction === 'BUY' ? 'BEARISH' : 'BULLISH';
    const ta = marketStructure?.trendAcceptance;

    const h1Aligned = (indicators.H1?.trend ?? marketStructure?.primaryH1Trend) === expectedTrendBias;
    const m15Aligned = (indicators.M15?.trend ?? ta?.primaryM15Trend) === expectedTrendBias;
    const m15Opposing = (indicators.M15?.trend ?? ta?.primaryM15Trend) === oppositeTrendBias;
    const m5Opposing = indicators.M5?.trend === oppositeTrendBias;
    const m10m5Opposing = ta?.m10m5Confirmation === oppositeTrendBias;
    const m3Opposing = ta?.m3Validation === oppositeTrendBias;

    const invLevel = ta?.structuralInvalidationLevel ?? null;
    const invalidationBreached =
      invLevel !== null &&
      ((direction === 'BUY' && tick.bid < invLevel) || (direction === 'SELL' && tick.ask > invLevel));

    const opposingBars = ta?.consecutiveOpposingBars ?? 0;
    const chochAgainst =
      Boolean(ta?.lastConfirmedChoch) &&
      ((direction === 'BUY' && ta?.lastConfirmedChoch?.toLowerCase().includes('bear')) ||
        (direction === 'SELL' && ta?.lastConfirmedChoch?.toLowerCase().includes('bull')));

    const tickOpposing = features?.tick_momentum.strongOpposingDirection !== null &&
      features?.tick_momentum.strongOpposingDirection !== undefined &&
      features.tick_momentum.strongOpposingDirection !== direction;

    const adxM5 = indicators.M5?.adx14 ?? 18;
    const adxM15 = indicators.M15?.adx14 ?? 18;

    let pullbackScore = 25;
    if (h1Aligned) pullbackScore += 20;
    if (m15Aligned) pullbackScore += 22;
    if (!invalidationBreached) pullbackScore += 18;
    if (maxAdverseAtr <= modeProfile.pullbackAtrTolerance) pullbackScore += 15;
    if (marketStructure?.pullbackConfirmed) pullbackScore += 10;

    let reversalScore = 10;
    if (m15Opposing) reversalScore += 25;
    if (m5Opposing || m10m5Opposing) reversalScore += 18;
    if (m3Opposing) reversalScore += 10;
    if (invalidationBreached) reversalScore += 22;
    if (chochAgainst) reversalScore += 16;
    if (opposingBars >= 2) reversalScore += 10;
    if (tickOpposing) reversalScore += 8;
    if (maxAdverseAtr > modeProfile.pullbackAtrTolerance * 1.25) reversalScore += 10;
    if (m15Opposing && adxM15 >= 22 && adxM5 >= 20) reversalScore += 8;

    const pullbackConfidence = Math.min(98, Math.max(0, Math.round(pullbackScore)));
    const reversalConfidence = Math.min(98, Math.max(0, Math.round(reversalScore)));

    let classification: MarketLossClassification = 'MINOR_NOISE';
    if (
      volatilityStatus.inAbnormalVolatility &&
      (volatilityStatus.atrSurgeRatio >= 1.9 || volatilityStatus.spreadExpansionRatio >= 2.2)
    ) {
      classification = 'DANGEROUS_VOLATILITY';
    } else if (
      (invalidationBreached && reversalConfidence >= 65) ||
      (m15Opposing && (m5Opposing || m10m5Opposing) && reversalConfidence >= 68) ||
      reversalConfidence >= 76
    ) {
      classification = 'CONFIRMED_REVERSAL';
    } else if (
      reversalConfidence >= 50 ||
      invalidationBreached ||
      maxAdverseAtr > modeProfile.pullbackAtrTolerance
    ) {
      classification = 'STRUCTURAL_WEAKNESS';
    } else if (maxAdverseAtr >= 0.45 || floatingDrawdownPct >= 0.35) {
      classification = 'TEMPORARY_PULLBACK';
    } else {
      classification = 'MINOR_NOISE';
    }

    return {
      classification,
      pullbackConfidence,
      reversalConfidence,
      structureBias,
      floatingDrawdownUsd,
      floatingDrawdownPct,
      worstLeg,
      legRisks,
      modeProfile,
    };
  }

  /**
   * 1, 2, 3, 4, 5, 6, 7. Unified Evaluation & Smart Non-Martingale Recovery Action Selector
   */
  public evaluate(params: {
    positions: PositionRecord[];
    tick: MarketTick | null;
    account: AccountSnapshot | null;
    indicators: Record<Timeframe, TimeframeIndicators | null>;
    marketStructure: MultiTimeframeIntelligence | null;
    features: MarketFeaturesSnapshot | null;
    volatilityStatus: VolatilityStatus;
    riskConfig: RiskConfig;
    recentSlippagePoints: number[];
    marketHealthyForExit: boolean;
    proposedSetupType?: string;
  }): LossRecoveryDecision {
    const now = Date.now();
    const learning = this.refreshAdaptiveLearning(false);
    const prevention = this.evaluatePreEntryLossPrevention({
      setupType: params.proposedSetupType,
      tick: params.tick,
      indicators: params.indicators,
      features: params.features,
      volatilityStatus: params.volatilityStatus,
      recentSlippagePoints: params.recentSlippagePoints,
      riskConfig: params.riskConfig,
      accountEquity: params.account?.equity,
    });

    const equity = Math.max(10, params.account?.equity ?? 100);
    const m1Atr = Math.max(0.4, params.indicators.M1?.atr14 ?? 1.2);
    const volRegime = params.indicators.M1?.volatilityRegime ?? 'NORMAL';
    const modeProfile = this.resolveTradingModeProfile(params.riskConfig, volRegime);

    // Verify outcomes of pending recovery actions first
    const openLots = Number(params.positions.reduce((s, p) => s + p.volume, 0).toFixed(2));
    const currentNet = Number(params.positions.reduce((s, p) => s + p.netProfit, 0).toFixed(2));
    this.verifyRecoveryOutcomes(currentNet, equity, openLots);

    if (params.positions.length === 0 || !params.tick) {
      const state: IntelligentLossMonitorState = {
        enabled: true,
        nonMartingaleEnforced: true,
        activeModeProfile: modeProfile,
        marketClassification: 'HEALTHY',
        recommendedAction: prevention.blocked ? 'RISK_THROTTLE_PAUSE' : 'NONE',
        actionReason: prevention.blocked
          ? prevention.reasons[0]
          : 'Flat — pre-entry loss prevention & adaptive risk gating nominal',
        structureBias: params.marketStructure?.overallBias ?? 'NEUTRAL',
        pullbackConfidence: 0,
        reversalConfidence: 0,
        floatingDrawdownUsd: 0,
        floatingDrawdownPct: 0,
        worstLegLossUsd: 0,
        worstLegExecutionId: null,
        spreadRiskScore: prevention.spreadRiskScore,
        slippageRiskScore: prevention.slippageRiskScore,
        lossPreventionBlocked: prevention.blocked,
        lossPreventionReasons: prevention.reasons,
        lossCooldownRemainingSec: prevention.cooldownRemainingSec,
        exposureReductionApplied: false,
        learningProfile: learning,
        openLegRisks: [],
        recentVerifications: this.activeVerifications.slice(0, 15),
        updatedAt: now,
      };
      this.lastState = state;
      return {
        state,
        action: state.recommendedAction,
        targetExecutionId: null,
        suggestedStopLoss: null,
        reason: state.actionReason,
      };
    }

    const direction = params.positions[0].direction;
    const analysis = this.classifyPullbackVsReversal({
      direction,
      positions: params.positions,
      tick: params.tick,
      indicators: params.indicators,
      marketStructure: params.marketStructure,
      features: params.features,
      volatilityStatus: params.volatilityStatus,
      riskConfig: params.riskConfig,
      accountEquity: equity,
    });

    let recommendedAction: LossRecoveryActionType = 'NONE';
    let actionReason = 'Open basket is healthy or in profit — letting profit manager work';
    let targetExecutionId: string | null = null;
    let suggestedStopLoss: number | null = null;

    if (currentNet < 0 && params.marketHealthyForExit) {
      const ddPct = analysis.floatingDrawdownPct;
      const worst = analysis.worstLeg;

      // Throttle rapid repeated trimming within 4s so multi-leg actions verify cleanly
      const actionCooldownReady = now - this.lastActionExecutedAt >= 4_000;

      if (
        ddPct >= modeProfile.defensiveExitDrawdownPct ||
        (analysis.classification === 'CONFIRMED_REVERSAL' &&
          params.positions.length === 1 &&
          ddPct >= modeProfile.partialTrimDrawdownPct * 0.65) ||
        (analysis.classification === 'DANGEROUS_VOLATILITY' &&
          ddPct >= modeProfile.defensiveExitDrawdownPct)
      ) {
        recommendedAction = 'DEFENSIVE_FULL_EXIT';
        actionReason = `${analysis.classification} (${analysis.reversalConfidence}% reversal conf): Defensive full exit at -$${analysis.floatingDrawdownUsd.toFixed(2)} (-${ddPct.toFixed(2)}% equity) to protect account survival`;
      } else if (
        actionCooldownReady &&
        params.positions.length >= 2 &&
        worst &&
        worst.netProfit < 0 &&
        (analysis.classification === 'STRUCTURAL_WEAKNESS' ||
          analysis.classification === 'CONFIRMED_REVERSAL' ||
          ddPct >= modeProfile.partialTrimDrawdownPct)
      ) {
        recommendedAction = 'PARTIAL_RISK_REDUCTION';
        targetExecutionId = worst.executionId;
        actionReason = `${analysis.classification} (-${ddPct.toFixed(2)}% DD): Partially trimming weakest leg ${worst.executionId} ($${worst.netProfit.toFixed(2)}) to cut risk exposure without martingale`;
      } else if (
        actionCooldownReady &&
        worst &&
        worst.stopLoss === 0 &&
        (analysis.classification === 'STRUCTURAL_WEAKNESS' ||
          ddPct >= modeProfile.partialTrimDrawdownPct * 0.65)
      ) {
        // Attach a protective structural stop-loss tighter than emergency floor
        const slBuffer = Math.max(0.8, m1Atr * modeProfile.pullbackAtrTolerance * 1.15);
        const structInv = params.marketStructure?.trendAcceptance?.structuralInvalidationLevel ?? null;
        if (direction === 'BUY') {
          const baseSl = structInv && structInv < params.tick.bid - 0.35
            ? structInv - m1Atr * 0.35
            : params.tick.bid - slBuffer;
          suggestedStopLoss = Number(baseSl.toFixed(3));
        } else {
          const baseSl = structInv && structInv > params.tick.ask + 0.35
            ? structInv + m1Atr * 0.35
            : params.tick.ask + slBuffer;
          suggestedStopLoss = Number(baseSl.toFixed(3));
        }
        recommendedAction = 'TIGHTEN_PROTECTION';
        targetExecutionId = worst.executionId;
        actionReason = `${analysis.classification}: Attaching protective structural SL @ ${suggestedStopLoss.toFixed(3)} on ${worst.executionId}`;
      } else if (analysis.classification === 'TEMPORARY_PULLBACK' || analysis.classification === 'MINOR_NOISE') {
        recommendedAction = 'HOLD_PULLBACK';
        actionReason = `${analysis.classification} (${analysis.pullbackConfidence}% pullback conf): Higher-TF structure intact; holding without premature panic close or blind averaging`;
      }
    } else if (currentNet < 0 && !params.marketHealthyForExit) {
      recommendedAction = 'HOLD_PULLBACK';
      actionReason = 'Market feed/broker in recovery state — preserving open positions without forced close';
    }

    const exposureReducedRecently = this.activeVerifications
      .slice(0, 5)
      .some((v) => v.action === 'PARTIAL_RISK_REDUCTION' || v.action === 'DEFENSIVE_FULL_EXIT');

    const state: IntelligentLossMonitorState = {
      enabled: true,
      nonMartingaleEnforced: true,
      activeModeProfile: modeProfile,
      marketClassification: analysis.classification,
      recommendedAction,
      actionReason,
      structureBias: analysis.structureBias,
      pullbackConfidence: analysis.pullbackConfidence,
      reversalConfidence: analysis.reversalConfidence,
      floatingDrawdownUsd: analysis.floatingDrawdownUsd,
      floatingDrawdownPct: analysis.floatingDrawdownPct,
      worstLegLossUsd: analysis.worstLeg ? Number(Math.min(0, analysis.worstLeg.netProfit).toFixed(2)) : 0,
      worstLegExecutionId: analysis.worstLeg?.executionId ?? null,
      spreadRiskScore: prevention.spreadRiskScore,
      slippageRiskScore: prevention.slippageRiskScore,
      lossPreventionBlocked: prevention.blocked,
      lossPreventionReasons: prevention.reasons,
      lossCooldownRemainingSec: prevention.cooldownRemainingSec,
      exposureReductionApplied: exposureReducedRecently,
      learningProfile: learning,
      openLegRisks: analysis.legRisks,
      recentVerifications: this.activeVerifications.slice(0, 15),
      updatedAt: now,
    };
    this.lastState = state;

    return {
      state,
      action: recommendedAction,
      targetExecutionId,
      suggestedStopLoss,
      reason: actionReason,
    };
  }

  /**
   * 9. Recovery Action Registration & Post-Action Outcome Verification
   */
  public recordRecoveryAction(params: {
    id?: string;
    action: LossRecoveryActionType;
    classification: MarketLossClassification;
    reason: string;
    triggerNetProfitUsd: number;
    triggerEquityUsd: number;
    triggerExposureLots: number;
  }): RecoveryActionVerification {
    this.lastActionExecutedAt = Date.now();
    const rec: RecoveryActionVerification = {
      id: params.id || `REC-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
      action: params.action,
      classification: params.classification,
      reason: params.reason,
      triggerNetProfitUsd: Number(params.triggerNetProfitUsd.toFixed(2)),
      triggerEquityUsd: Number(params.triggerEquityUsd.toFixed(2)),
      triggerExposureLots: Number(params.triggerExposureLots.toFixed(2)),
      postActionNetProfitUsd: null,
      postActionEquityUsd: null,
      postActionExposureLots: null,
      outcome: 'PENDING',
      verifiedAt: null,
      createdAt: Date.now(),
    };
    upsertRecoveryVerification(rec);
    this.activeVerifications = [rec, ...this.activeVerifications.filter((v) => v.id !== rec.id)].slice(
      0,
      30
    );
    this.lastState = {
      ...this.lastState,
      recentVerifications: this.activeVerifications.slice(0, 15),
    };
    return rec;
  }

  public verifyRecoveryOutcomes(
    currentNetProfitUsd: number,
    currentEquityUsd: number,
    currentExposureLots: number,
    minElapsedMs = 3_000
  ): RecoveryActionVerification[] {
    const now = Date.now();
    let changed = false;

    for (const rec of this.activeVerifications) {
      if (rec.outcome !== 'PENDING') continue;
      const elapsed = now - rec.createdAt;
      // Defensive full exit resolves immediately once exposure drops to 0 or after minElapsedMs
      const ready =
        (rec.action === 'DEFENSIVE_FULL_EXIT' && currentExposureLots === 0) ||
        elapsed >= minElapsedMs;
      if (!ready) continue;

      rec.postActionNetProfitUsd = Number(currentNetProfitUsd.toFixed(2));
      rec.postActionEquityUsd = Number(currentEquityUsd.toFixed(2));
      rec.postActionExposureLots = Number(currentExposureLots.toFixed(2));
      rec.verifiedAt = now;

      let outcome: RecoveryVerificationOutcome = 'STABILIZED';
      if (rec.action === 'DEFENSIVE_FULL_EXIT') {
        outcome =
          currentExposureLots === 0 && currentEquityUsd >= rec.triggerEquityUsd * 0.995
            ? 'STABILIZED'
            : currentEquityUsd < rec.triggerEquityUsd * 0.985
            ? 'ESCALATED_RISK'
            : 'STABILIZED';
      } else if (rec.action === 'PARTIAL_RISK_REDUCTION') {
        const netImproved = currentNetProfitUsd > rec.triggerNetProfitUsd + 0.10;
        const equitySaved = currentEquityUsd >= rec.triggerEquityUsd - Math.max(0.5, rec.triggerEquityUsd * 0.005);
        const worsened =
          currentNetProfitUsd < rec.triggerNetProfitUsd - Math.max(1.0, Math.abs(rec.triggerNetProfitUsd) * 0.35) ||
          currentEquityUsd < rec.triggerEquityUsd - Math.max(1.5, rec.triggerEquityUsd * 0.015);
        outcome = worsened ? 'ESCALATED_RISK' : netImproved ? 'IMPROVING' : equitySaved ? 'STABILIZED' : 'ESCALATED_RISK';
      } else {
        const netImproved = currentNetProfitUsd > rec.triggerNetProfitUsd + 0.15;
        const worsened = currentNetProfitUsd < rec.triggerNetProfitUsd - Math.max(1.0, Math.abs(rec.triggerNetProfitUsd) * 0.40);
        outcome = worsened ? 'ESCALATED_RISK' : netImproved ? 'IMPROVING' : 'STABILIZED';
      }

      rec.outcome = outcome;
      upsertRecoveryVerification(rec);
      changed = true;
      appendAuditLog(
        outcome === 'ESCALATED_RISK' ? 'WARN' : 'INFO',
        'RECOVERY_VERIFY',
        `Recovery verification [${rec.id}] (${rec.action}): ${outcome}`,
        `Pre: Net=$${rec.triggerNetProfitUsd.toFixed(2)}, Lots=${rec.triggerExposureLots.toFixed(2)} -> Post: Net=$${currentNetProfitUsd.toFixed(2)}, Lots=${currentExposureLots.toFixed(2)}`
      );
    }

    if (changed) {
      this.lastState = {
        ...this.lastState,
        recentVerifications: this.activeVerifications.slice(0, 15),
      };
    }

    return this.activeVerifications;
  }

  public syncVerificationsFromDb(): void {
    this.activeVerifications = getRecentRecoveryVerifications(30);
    this.lastState = {
      ...this.lastState,
      recentVerifications: this.activeVerifications.slice(0, 15),
    };
  }
}
