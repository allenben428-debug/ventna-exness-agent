import { validateDecisionOutput } from './decisionEngine.ts';
import type {
  AccountSnapshot,
  DecisionEngineOutput,
  ExecutionGateResult,
  GateStatusLabel,
  LotSizingBreakdown,
  MarketFeaturesSnapshot,
  MarketTick,
  OrderDirection,
  PositionRecord,
  RiskConfig,
} from './types.ts';

export interface ExecutionGateInput {
  proposedDirection: OrderDirection | 'HOLD';
  features: MarketFeaturesSnapshot;
  decision: DecisionEngineOutput | null;
  tick: MarketTick | null;
  account: AccountSnapshot | null;
  openPositions: PositionRecord[];
  lotSizing: LotSizingBreakdown | null;
  dailyDrawdownBreached: boolean;
  reconciliationComplete: boolean;
  previousOrderStatusKnown: boolean;
  riskConfig: RiskConfig;
  nowMs?: number;
}

function classifyGateStatusLabel(
  authorized: boolean,
  direction: OrderDirection | 'HOLD',
  features: MarketFeaturesSnapshot,
  rejectionReasons: string[]
): GateStatusLabel {
  if (authorized) return 'EXECUTION AUTHORIZED';

  if (!features.spread_health.healthy) return 'SPREAD TOO HIGH';
  if (features.trend_regime === 'RANGE') return 'RANGE MARKET';

  const joined = rejectionReasons.join(' ').toLowerCase();
  if (
    joined.includes('stale') ||
    joined.includes('doji') ||
    joined.includes('opposing') ||
    joined.includes('reversal') ||
    joined.includes('daily') ||
    joined.includes('margin') ||
    joined.includes('sync') ||
    joined.includes('unknown') ||
    joined.includes('stop-loss') ||
    joined.includes('expired') ||
    joined.includes('malformed') ||
    joined.includes('abnormal volatility')
  ) {
    return 'SIGNAL REJECTED';
  }

  if (joined.includes('tick')) {
    return 'WAITING FOR TICK CONFIRMATION';
  }

  if (
    (direction === 'BUY' && features.trend_regime === 'UPTREND' && features.price_velocity.direction === 'BULLISH') ||
    (direction === 'SELL' && features.trend_regime === 'DOWNTREND' && features.price_velocity.direction === 'BEARISH')
  ) {
    return 'MOMENTUM CONFIRMED';
  }

  if (features.trend_regime === 'UPTREND' || features.trend_regime === 'DOWNTREND') {
    return 'TREND CONFIRMED';
  }

  return 'SIGNAL REJECTED';
}

export function evaluateExecutionGate(input: ExecutionGateInput): ExecutionGateResult {
  const nowMs = input.nowMs ?? Date.now();
  const f = input.features;
  const rejectionReasons: string[] = [];
  const passedChecks: string[] = [];

  // Determine effective direction (Decision cannot force BUY/SELL if features are HOLD unless validated)
  const dir: OrderDirection | 'HOLD' =
    input.proposedDirection !== 'HOLD'
      ? input.proposedDirection
      : input.decision && input.decision.action !== 'HOLD'
      ? input.decision.action
      : 'HOLD';

  // Universal Hard Block Checks (never overridable by LLM confidence)
  if (!f.data_quality.fresh || f.data_quality.stale || !input.tick || input.tick.stale) {
    rejectionReasons.push(`Market data is stale (${Math.round(f.data_quality.tickAgeMs / 1000)}s old)`);
  } else {
    passedChecks.push('Market data fresh');
  }

  if (!f.spread_health.healthy) {
    rejectionReasons.push(f.spread_health.reason);
  } else {
    passedChecks.push(`Spread within limits (${f.spread_health.spreadPoints} pts)`);
  }

  if (f.trend_regime === 'RANGE') {
    rejectionReasons.push('Trend regime is RANGE — entries blocked');
  }

  if (f.candle_type === 'doji_indecision') {
    rejectionReasons.push('Completed candle is doji_indecision — entries blocked');
  }

  if (!f.tick_momentum.sufficientTicks) {
    rejectionReasons.push(
      `Tick data insufficient (${f.tick_momentum.validDirectionalTicks} valid directional ticks in ${f.tick_momentum.windowSec}s)`
    );
  }

  if (input.riskConfig.enforceDailyLimits && input.dailyDrawdownBreached) {
    rejectionReasons.push('Daily loss limit has been reached');
  } else {
    passedChecks.push('No daily loss/profit limit — owner controls start/stop');
  }

  if (!input.reconciliationComplete || !input.account || !input.account.connected) {
    rejectionReasons.push('Account synchronization is incomplete');
  } else {
    passedChecks.push('Account synchronized');
  }

  if (!input.previousOrderStatusKnown) {
    rejectionReasons.push('Execution status of a previous order is unknown');
  } else {
    passedChecks.push('Previous order states verified');
  }

  if (f.volatility.inAbnormalVolatility) {
    rejectionReasons.push(f.volatility.reason || 'Abnormal volatility / news guard active');
  }

  if (input.lotSizing && (!input.lotSizing.safeToExecuteBatch || input.lotSizing.finalLotSize <= 0)) {
    rejectionReasons.push(input.lotSizing.rejectedReason || 'Aggregate risk / margin limit exceeded');
  } else if (input.lotSizing) {
    passedChecks.push('Aggregate risk & margin within permitted limits');
  }

  if (input.decision) {
    const refPrice = input.tick?.mid ?? f.candle.close;
    const decCheck = validateDecisionOutput(input.decision, refPrice, f.volatility.atr14, nowMs);
    if (!decCheck.valid) {
      rejectionReasons.push(...decCheck.errors);
    }
  }

  // Validate required stop-loss anchor can be established (even when basket SL manages exits)
  const atr = Math.max(0.25, f.volatility.atr14 || 1.0);
  const slEstablished =
    Boolean(input.decision && input.decision.suggestedStopLoss > 0) ||
    (Number.isFinite(atr) && atr > 0 && Boolean(input.tick && input.tick.mid > 0));
  if (!slEstablished) {
    rejectionReasons.push('Required stop-loss level cannot be established');
  }

  const scoreFloor = Math.max(
    45,
    Math.min(75, Math.round(input.riskConfig.minSignalConfidence || 54))
  );
  const minTickRatio = input.riskConfig.tradingFrequency === 'AGGRESSIVE' ? 0.50 : 0.55;

  if (dir === 'HOLD') {
    rejectionReasons.push('No directional BUY/SELL trigger active');
  } else if (dir === 'BUY') {
    // HARD BUY CONDITIONS
    if (f.trend_regime === 'UPTREND') {
      passedChecks.push('1. Trend regime is UPTREND');
    } else if (f.trend_regime === 'DOWNTREND') {
      rejectionReasons.push('Trend regime is DOWNTREND (opposes BUY)');
    }

    const bullNeutralAligned =
      f.candle_type === 'neutral' &&
      (f.candle.close >= f.candle.open || f.price_velocity.direction === 'BULLISH');
    if (f.candle_type === 'bullish_impulse' || f.candle_type === 'bullish_rejection') {
      passedChecks.push(`2. Bullish candle confirmed (${f.candle_type})`);
    } else if (bullNeutralAligned && f.trend_regime === 'UPTREND') {
      passedChecks.push('2. Bullish trend continuation candle');
    } else {
      rejectionReasons.push(`Candle evidence (${f.candle_type}) does not support BUY`);
    }

    if (f.price_velocity.direction === 'BULLISH' && f.price_velocity.strength !== 'NONE') {
      passedChecks.push(`3. Positive price velocity (${f.price_velocity.shortTerm.toFixed(4)}/s)`);
    } else if (f.trend_regime === 'UPTREND' && f.tick_momentum.bullishTickRatio >= 0.60) {
      passedChecks.push('3. Quantum tick flow acceleration supports BUY');
    } else {
      rejectionReasons.push(`Price velocity (${f.price_velocity.direction}/${f.price_velocity.strength}) not positive for BUY`);
    }

    if (f.price_acceleration.condition === 'BEARISH_REVERSAL') {
      rejectionReasons.push('Price acceleration indicates confirmed bearish reversal');
    } else {
      passedChecks.push(`4. Acceleration clean (${f.price_acceleration.condition})`);
    }

    if (f.tick_momentum.strongOpposingDirection === 'SELL') {
      rejectionReasons.push('Recent tick momentum strongly opposes BUY');
    } else if (f.tick_momentum.sufficientTicks && f.tick_momentum.bullishTickRatio >= minTickRatio) {
      passedChecks.push(`5. Tick momentum supports BUY (${Math.round(f.tick_momentum.bullishTickRatio * 100)}%)`);
    } else if (f.tick_momentum.sufficientTicks) {
      rejectionReasons.push(
        `Tick momentum (${Math.round(f.tick_momentum.bullishTickRatio * 100)}% bull) below ${Math.round(minTickRatio * 100)}% BUY threshold`
      );
    }

    if (f.signal_alignment.buyScore < scoreFloor) {
      rejectionReasons.push(`BUY alignment score ${f.signal_alignment.buyScore}/100 below ${scoreFloor}`);
    }
  } else if (dir === 'SELL') {
    // HARD SELL CONDITIONS
    if (f.trend_regime === 'DOWNTREND') {
      passedChecks.push('1. Trend regime is DOWNTREND');
    } else if (f.trend_regime === 'UPTREND') {
      rejectionReasons.push('Trend regime is UPTREND (opposes SELL)');
    }

    const bearNeutralAligned =
      f.candle_type === 'neutral' &&
      (f.candle.close <= f.candle.open || f.price_velocity.direction === 'BEARISH');
    if (f.candle_type === 'bearish_impulse' || f.candle_type === 'bearish_rejection') {
      passedChecks.push(`2. Bearish candle confirmed (${f.candle_type})`);
    } else if (bearNeutralAligned && f.trend_regime === 'DOWNTREND') {
      passedChecks.push('2. Bearish trend continuation candle');
    } else {
      rejectionReasons.push(`Candle evidence (${f.candle_type}) does not support SELL`);
    }

    if (f.price_velocity.direction === 'BEARISH' && f.price_velocity.strength !== 'NONE') {
      passedChecks.push(`3. Negative price velocity (${f.price_velocity.shortTerm.toFixed(4)}/s)`);
    } else if (f.trend_regime === 'DOWNTREND' && f.tick_momentum.bearishTickRatio >= 0.60) {
      passedChecks.push('3. Quantum tick flow acceleration supports SELL');
    } else {
      rejectionReasons.push(`Price velocity (${f.price_velocity.direction}/${f.price_velocity.strength}) not negative for SELL`);
    }

    if (f.price_acceleration.condition === 'BULLISH_REVERSAL') {
      rejectionReasons.push('Price acceleration indicates confirmed bullish reversal');
    } else {
      passedChecks.push(`4. Acceleration clean (${f.price_acceleration.condition})`);
    }

    if (f.tick_momentum.strongOpposingDirection === 'BUY') {
      rejectionReasons.push('Recent tick momentum strongly opposes SELL');
    } else if (f.tick_momentum.sufficientTicks && f.tick_momentum.bearishTickRatio >= minTickRatio) {
      passedChecks.push(`5. Tick momentum supports SELL (${Math.round(f.tick_momentum.bearishTickRatio * 100)}%)`);
    } else if (f.tick_momentum.sufficientTicks) {
      rejectionReasons.push(
        `Tick momentum (${Math.round(f.tick_momentum.bearishTickRatio * 100)}% bear) below ${Math.round(minTickRatio * 100)}% SELL threshold`
      );
    }

    if (f.signal_alignment.sellScore < scoreFloor) {
      rejectionReasons.push(`SELL alignment score ${f.signal_alignment.sellScore}/100 below ${scoreFloor}`);
    }
  }

  // Deduplicate reasons
  const uniqueReasons = Array.from(new Set(rejectionReasons));
  const authorized = dir !== 'HOLD' && uniqueReasons.length === 0;
  const statusLabel = classifyGateStatusLabel(authorized, dir, f, uniqueReasons);

  return {
    authorized,
    statusLabel,
    direction: dir,
    rejectionReasons: uniqueReasons,
    passedChecks,
    hardBlockTriggered: !authorized,
    revalidatedAt: nowMs,
  };
}

/**
 * Final microsecond-fresh revalidation immediately before order submission to Exness.
 * Cancels entry if market direction flipped, ticks inverted, spread expanded, or feed went stale.
 */
export function revalidateBeforeSubmission(
  intendedDirection: OrderDirection,
  freshFeatures: MarketFeaturesSnapshot,
  freshTick: MarketTick | null,
  decision: DecisionEngineOutput | null,
  nowMs: number = Date.now()
): { ok: boolean; reason: string } {
  if (!freshTick || freshTick.stale || !freshFeatures.data_quality.fresh) {
    return { ok: false, reason: 'Pre-submit abort: market data went stale' };
  }
  if (!freshFeatures.spread_health.healthy) {
    return { ok: false, reason: `Pre-submit abort: ${freshFeatures.spread_health.reason}` };
  }
  if (decision && decision.expiresAt <= nowMs) {
    return { ok: false, reason: 'Pre-submit abort: decision expired before submission' };
  }
  if (intendedDirection === 'BUY') {
    if (freshFeatures.trend_regime !== 'UPTREND') {
      return { ok: false, reason: `Pre-submit abort: trend shifted to ${freshFeatures.trend_regime}` };
    }
    if (freshFeatures.price_velocity.direction === 'BEARISH') {
      return { ok: false, reason: 'Pre-submit abort: velocity flipped BEARISH before submission' };
    }
    if (freshFeatures.tick_momentum.strongOpposingDirection === 'SELL') {
      return { ok: false, reason: 'Pre-submit abort: strong opposing SELL tick burst detected' };
    }
  } else {
    if (freshFeatures.trend_regime !== 'DOWNTREND') {
      return { ok: false, reason: `Pre-submit abort: trend shifted to ${freshFeatures.trend_regime}` };
    }
    if (freshFeatures.price_velocity.direction === 'BULLISH') {
      return { ok: false, reason: 'Pre-submit abort: velocity flipped BULLISH before submission' };
    }
    if (freshFeatures.tick_momentum.strongOpposingDirection === 'BUY') {
      return { ok: false, reason: 'Pre-submit abort: strong opposing BUY tick burst detected' };
    }
  }
  return { ok: true, reason: 'Pre-submit microstructure revalidation passed' };
}
