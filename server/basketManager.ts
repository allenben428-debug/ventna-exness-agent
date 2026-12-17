import crypto from 'node:crypto';
import type { IBrokerAdapter } from './brokers/brokerAdapter.ts';
import {
  appendAuditLog,
  clearIdempotencyKey,
  completeIdempotencyKey,
  getActiveBasket,
  getOpenPositions,
  registerIdempotencyKey,
  upsertBasket,
  upsertPosition,
} from './db.ts';
import type {
  BasketRecord,
  MarketTick,
  PositionRecord,
  RiskConfig,
  TrendAcceptanceState,
} from './types.ts';

export interface BasketEvaluation {
  basket: BasketRecord | null;
  shouldClose: boolean;
  reason: string;
}

export function computeStrictMinimumBasketProfit(
  totalLots: number,
  profitPer001Lot = 0.50
): number {
  const cleanLots = Math.max(0, Number.isFinite(totalLots) ? totalLots : 0);
  const rate = Math.max(0.01, Number.isFinite(profitPer001Lot) ? profitPer001Lot : 0.50);
  return Number(((cleanLots / 0.01) * rate).toFixed(2));
}

export class BasketProfitManager {
  private activeClosingBaskets = new Set<string>();

  constructor(private readonly strategyId: string) {}

  ensureOpenBasket(positions: PositionRecord[]): BasketRecord | null {
    const active = getActiveBasket(this.strategyId);
    if (active) return active;
    if (positions.length === 0) return null;

    const first = positions[0];
    const buyCount = positions.filter((p) => p.direction === 'BUY').length;
    const sellCount = positions.filter((p) => p.direction === 'SELL').length;
    const direction =
      buyCount > 0 && sellCount === 0
        ? 'BUY'
        : sellCount > 0 && buyCount === 0
        ? 'SELL'
        : 'FLAT';
    const totalVolume = Number(positions.reduce((s, p) => s + p.volume, 0).toFixed(2));
    const minimumProfitTargetUsd = computeStrictMinimumBasketProfit(totalVolume, 0.50);
    const basket: BasketRecord = {
      basketId: first.basketId || `BSK-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      strategyId: this.strategyId,
      direction,
      status: 'OPEN',
      openedAt: Math.min(...positions.map((p) => p.entryTimestamp)),
      positionCount: positions.length,
      buyCount,
      sellCount,
      floatingProfit: 0,
      totalSwap: 0,
      totalCommission: 0,
      estimatedExitCosts: 0,
      netProfit: 0,
      peakProfit: 0,
      trailingActive: false,
      trailingStopLevel: null,
      realizedProfit: null,
      breakevenActive: false,
      breakevenFloorUsd: null,
      profitLockStep: 0,
      profitLockStepLabel: 'STEP 0: INITIAL RISK (SL)',
      totalVolume,
      minimumProfitTargetUsd,
      closingStatus: 'HOLDING_BELOW_TARGET',
    };
    upsertBasket(basket);
    return basket;
  }

  evaluateBasket(
    positions: PositionRecord[],
    tick: MarketTick,
    config: RiskConfig,
    context?: {
      atr14?: number;
      accountEquity?: number;
      trendAcceptance?: TrendAcceptanceState | null;
      emergencyTriggered?: boolean;
      emergencyReason?: string;
      isDemo?: boolean;
    }
  ): BasketEvaluation {
    if (positions.length === 0) {
      return { basket: getActiveBasket(this.strategyId), shouldClose: false, reason: '' };
    }

    const basket = this.ensureOpenBasket(positions);
    if (!basket) return { basket: null, shouldClose: false, reason: '' };

    let floatingProfit = 0;
    let totalSwap = 0;
    let totalCommission = 0;
    let estimatedExitCosts = 0;

    for (const pos of positions) {
      // floatingProfit already uses tick.bid (BUY) / tick.ask (SELL), so subtract only a 1-tick slippage buffer ($0.02 per 0.01 lot)
      const estSlippageCost = Number((0.02 * pos.volume * 100).toFixed(2));
      pos.estimatedExitCost = estSlippageCost;
      pos.netProfit = Number(
        (pos.floatingProfit + pos.swap - pos.commission - estSlippageCost).toFixed(2)
      );
      floatingProfit += pos.floatingProfit;
      totalSwap += pos.swap;
      totalCommission += pos.commission;
      estimatedExitCosts += estSlippageCost;
    }

    // Core Basket Net Profit formula:
    // BASKET_NET_PROFIT = SUM(OPEN_POSITION_PROFIT) + SUM(OPEN_POSITION_SWAP) - ESTIMATED_SLIPPAGE_BUFFER - COMMISSION
    const netProfit = Number(
      (floatingProfit + totalSwap - estimatedExitCosts - totalCommission).toFixed(2)
    );

    if (basket.status === 'CLOSING' || basket.status === 'VERIFYING') {
      basket.status = 'OPEN';
      basket.closureReason = undefined;
    }
    basket.positionCount = positions.length;
    basket.buyCount = positions.filter((p) => p.direction === 'BUY').length;
    basket.sellCount = positions.filter((p) => p.direction === 'SELL').length;
    basket.direction =
      basket.buyCount > 0 && basket.sellCount === 0
        ? 'BUY'
        : basket.sellCount > 0 && basket.buyCount === 0
        ? 'SELL'
        : 'FLAT';
    basket.floatingProfit = Number(floatingProfit.toFixed(2));
    basket.totalSwap = Number(totalSwap.toFixed(2));
    basket.totalCommission = Number(totalCommission.toFixed(2));
    basket.estimatedExitCosts = Number(estimatedExitCosts.toFixed(2));
    basket.netProfit = netProfit;

    if (netProfit > basket.peakProfit) {
      basket.peakProfit = netProfit;
    }

    const totalLots = Number(positions.reduce((s, p) => s + p.volume, 0).toFixed(2));
    const atr = Math.max(0.4, context?.atr14 ?? 1.6);
    const equity = Math.max(10, context?.accountEquity ?? 500);
    const enforceStrict = config.enforceStrictBasketProfitRule !== false;
    const closeAtStrict = config.closeAtStrictMinTarget !== false;
    const strictTargetUsd = computeStrictMinimumBasketProfit(
      totalLots,
      config.strictBasketProfitPer001LotUsd ?? 0.50
    );
    const minCloseProfit = enforceStrict
      ? Math.max(strictTargetUsd, config.minProfitBeforeCloseUsd || 0.01)
      : Math.max(0.01, config.minProfitBeforeCloseUsd || 0.01);

    const lotScaleFactor = Math.max(0.01, totalLots);
    const lotBaselineScale = Math.max(1, totalLots / 0.05);
    const positionCountScale = Math.max(0.2, positions.length / 5);
    const configuredTp = Math.max(0.5, config.basketTakeProfitUsd || 10);
    const configuredSl = Math.max(1.0, config.basketMaxLossUsd || 8);

    // Core Basket TP & SL Scaling:
    // - When strict $0.50/0.01L closing is active, target profit is strictly (totalLots / 0.01) * $0.50.
    // - Never intentionally close a profitable basket below strictTargetUsd.
    const scaledTp = config.dynamicBasketPlSl
      ? Number((configuredTp * lotBaselineScale).toFixed(2))
      : configuredTp;
    const scaledSl = config.dynamicBasketPlSl
      ? Number((configuredSl * lotBaselineScale).toFixed(2))
      : configuredSl;

    const spreadDollarCost = Number((Math.max(0.15, tick.spread) * lotScaleFactor * 100).toFixed(2));
    const minSafeSlForSpread = Number(
      (spreadDollarCost * 2.25 + estimatedExitCosts + totalCommission).toFixed(2)
    );

    let effectiveStopLossUsd = scaledSl;
    if (config.dynamicBasketPlSl) {
      const volStopDist = Math.max(0.9, Math.min(2.2, atr * 1.15 + tick.spread));
      const tradeSl = Number((volStopDist * lotScaleFactor * 100).toFixed(2));
      const equityRiskCap = Number((equity * (config.maxRiskPerBasketPct / 100)).toFixed(2));
      const safeEquityCeiling = Number(
        Math.max(equityRiskCap, Math.min(equity * 0.45, minSafeSlForSpread * 1.35)).toFixed(2)
      );
      let dynSl = Number(
        Math.max(
          Math.min(scaledSl, minSafeSlForSpread),
          Math.min(scaledSl, safeEquityCeiling, Math.max(minSafeSlForSpread, tradeSl))
        ).toFixed(2)
      );
      if (basket.peakProfit >= 0.4 * lotScaleFactor) {
        dynSl = Math.max(minSafeSlForSpread * 0.65, Number((dynSl * 0.72).toFixed(2)));
      }
      effectiveStopLossUsd = Number(Math.max(2.0, dynSl).toFixed(2));
    }

    let effectiveTakeProfitUsd = scaledTp;
    if (enforceStrict && closeAtStrict) {
      effectiveTakeProfitUsd = strictTargetUsd;
    } else if (config.closeOnAnyProfit) {
      effectiveTakeProfitUsd = minCloseProfit;
    } else if (config.dynamicBasketPlSl) {
      const atrTpMove = Math.max(1.1, Math.min(2.6, atr * 1.35));
      const tradeTp = Number((atrTpMove * lotScaleFactor * 100).toFixed(2));
      const minCoreTp = Number((effectiveStopLossUsd * 1.25).toFixed(2));
      effectiveTakeProfitUsd = Number(
        Math.max(minCloseProfit, minCoreTp, Math.min(scaledTp, Math.max(minCoreTp, tradeTp))).toFixed(2)
      );
    } else {
      effectiveTakeProfitUsd = Math.max(minCloseProfit, configuredTp);
    }

    basket.totalVolume = totalLots;
    basket.minimumProfitTargetUsd = strictTargetUsd;
    basket.effectiveTakeProfitUsd = effectiveTakeProfitUsd;
    basket.effectiveStopLossUsd = effectiveStopLossUsd;
    basket.tradeAdjustmentNote = `${totalLots.toFixed(2)}L (${positions.length} legs) · Target +$${effectiveTakeProfitUsd.toFixed(2)} ($${(config.strictBasketProfitPer001LotUsd ?? 0.50).toFixed(2)}/0.01L) · Emergency Floor -$${effectiveStopLossUsd.toFixed(2)}`;

    // Position-count & lot-size scaled trailing parameters
    const scaledActivation = config.dynamicBasketPlSl
      ? Number(
          Math.max(
            config.basketTrailingActivationUsd,
            config.basketTrailingActivationUsd * lotBaselineScale * positionCountScale
          ).toFixed(2)
        )
      : Math.max(0.5, config.basketTrailingActivationUsd || 7);
    const scaledDistance = config.dynamicBasketPlSl
      ? Number((config.basketTrailingDistanceUsd * lotBaselineScale).toFixed(2))
      : Math.max(0.25, config.basketTrailingDistanceUsd || 2);

    // Track Trend State & Structural Invalidation Level
    const enableTrendHold = config.enableTrendHold !== false;
    const trendAcceptance = context?.trendAcceptance;
    const holdTrendActive = Boolean(enableTrendHold && trendAcceptance?.trendHoldActive);
    basket.holdTrendActive = holdTrendActive;

    if (!basket.trendStateAtEntry && trendAcceptance?.currentState) {
      basket.trendStateAtEntry = trendAcceptance.currentState;
    }

    // Monotonic structural invalidation price:
    // BUY: invalidation floor only moves UP, never down.
    // SELL: invalidation ceiling only moves DOWN, never up.
    if (trendAcceptance?.structuralInvalidationLevel != null) {
      const candidateInv = trendAcceptance.structuralInvalidationLevel;
      if (basket.direction === 'BUY') {
        basket.structuralInvalidationPrice =
          basket.structuralInvalidationPrice != null
            ? Math.max(basket.structuralInvalidationPrice, candidateInv)
            : candidateInv;
      } else if (basket.direction === 'SELL') {
        basket.structuralInvalidationPrice =
          basket.structuralInvalidationPrice != null
            ? Math.min(basket.structuralInvalidationPrice, candidateInv)
            : candidateInv;
      }
    }

    // Volatility-adjusted trailing ATR distance
    const trailingAtrDist = Math.max(0.60, Number((atr * 1.25).toFixed(2)));
    basket.trailingAtrDistance = trailingAtrDist;

    // PRO-AREA Basket Breakeven + Professional 6-Step Profit-Lock Ladder
    // Guarantee: Profit-lock floors NEVER sit below strictTargetUsd when strict profit closing is enforced.
    const baseBuffer = Math.max(0.15, config.breakevenLockBufferUsd ?? 0.50);
    const rawProFloorMinUsd = config.dynamicBasketPlSl
      ? Number(Math.max(0.35, Math.min(effectiveTakeProfitUsd * 0.06, totalLots * 4.0 + baseBuffer)).toFixed(2))
      : Number(Math.max(0.20, baseBuffer).toFixed(2));
    const proFloorMinUsd = enforceStrict
      ? Math.max(strictTargetUsd, rawProFloorMinUsd)
      : rawProFloorMinUsd;

    const armThresholdUsd = enforceStrict && closeAtStrict
      ? strictTargetUsd
      : enforceStrict
      ? Number(Math.max(strictTargetUsd, rawProFloorMinUsd).toFixed(2))
      : Number(
          Math.max(proFloorMinUsd, Math.min(effectiveTakeProfitUsd * 0.08, proFloorMinUsd * 1.5)).toFixed(2)
        );

    const enableBreakeven = config.enableBasketBreakeven !== false;
    if (!config.closeOnAnyProfit && (enableBreakeven || config.enableBasketTrailing)) {
      const prevFloor =
        basket.breakevenFloorUsd ?? basket.trailingStopLevel ?? null;
      const prevStep = basket.profitLockStep ?? 0;

      const progress = effectiveTakeProfitUsd > 0 ? basket.peakProfit / effectiveTakeProfitUsd : 0;

      let step = prevStep;
      let stepLabel = basket.profitLockStepLabel || 'STEP 0: INITIAL RISK (SL)';
      let stepFloor = 0;

      if (enableBreakeven && (basket.breakevenActive || (netProfit > 0 && basket.peakProfit >= armThresholdUsd))) {
        if (progress >= 0.88) {
          step = Math.max(step, 7);
          stepLabel = 'STEP 7: HYPER PROFIT HARVEST (86% TP)';
          stepFloor = Number((effectiveTakeProfitUsd * 0.86).toFixed(2));
        } else if (progress >= 0.78) {
          step = Math.max(step, 6);
          stepLabel = 'STEP 6: PEAK EXTRACTION (74% TP)';
          stepFloor = Number((effectiveTakeProfitUsd * 0.74).toFixed(2));
        } else if (progress >= 0.64) {
          step = Math.max(step, 5);
          stepLabel = 'STEP 5: AGGRESSIVE RUNNER (56% TP)';
          stepFloor = Number((effectiveTakeProfitUsd * 0.56).toFixed(2));
        } else if (progress >= 0.46) {
          step = Math.max(step, 4);
          stepLabel = 'STEP 4: MOMENTUM LOCK (38% TP)';
          stepFloor = Number((effectiveTakeProfitUsd * 0.38).toFixed(2));
        } else if (progress >= 0.30) {
          step = Math.max(step, 3);
          stepLabel = 'STEP 3: CORE PROFIT LOCK (22% TP)';
          stepFloor = Number((effectiveTakeProfitUsd * 0.22).toFixed(2));
        } else if (progress >= 0.16) {
          step = Math.max(step, 2);
          stepLabel = 'STEP 2: EARLY PROFIT LOCK (10% TP)';
          stepFloor = Number((effectiveTakeProfitUsd * 0.10).toFixed(2));
        } else {
          step = Math.max(step, 1);
          stepLabel = 'STEP 1: PRO BREAKEVEN LOCK (> $0)';
          stepFloor = proFloorMinUsd;
        }
        stepFloor = Math.max(proFloorMinUsd, stepFloor);
      }

      // Dynamic tightened trailing candidate (tightens aggressively as TP nears or in strong trend)
      let trailingCandidate = 0;
      const trailTriggered =
        config.enableBasketTrailing &&
        (basket.trailingActive || netProfit >= scaledActivation || progress >= 0.30);
      if (trailTriggered) {
        const isStrongTrend =
          (basket.direction === 'BUY' && trendAcceptance?.currentState === 'STRONG_BULLISH') ||
          (basket.direction === 'SELL' && trendAcceptance?.currentState === 'STRONG_BEARISH');
        const tightenMult = isStrongTrend
          ? 0.85
          : progress >= 0.85
          ? 0.35 // very tight trailing near TP to harvest maximum peak
          : progress >= 0.70
          ? 0.45
          : progress >= 0.50
          ? 0.60
          : progress >= 0.30
          ? 0.75
          : 0.95;
        const dynamicTrailDist = Math.max(proFloorMinUsd * 0.5, scaledDistance * tightenMult);
        trailingCandidate = Number((basket.peakProfit - dynamicTrailDist).toFixed(2));
        if (step === 0) {
          step = 1;
          stepLabel = 'STEP 1: PRO BREAKEVEN LOCK (> $0)';
        }
      }

      if (step > 0 || trailTriggered) {
        const computedFloor = Number(
          Math.max(proFloorMinUsd, stepFloor, trailingCandidate, prevFloor ?? 0).toFixed(2)
        );
        const justArmed = !basket.breakevenActive;
        const steppedUp = step > prevStep || (prevFloor !== null && computedFloor > prevFloor + 0.05);

        basket.breakevenActive = true;
        basket.breakevenFloorUsd = computedFloor;
        basket.trailingActive = true;
        basket.trailingStopLevel = computedFloor;
        basket.profitLockStep = step;
        basket.profitLockStepLabel = stepLabel;

        if (justArmed) {
          appendAuditLog(
            'EXECUTION',
            'PRO_BREAKEVEN',
            `PRO-AREA Breakeven Armed on ${basket.basketId}: Floor locked at +$${computedFloor.toFixed(2)} (Peak +$${basket.peakProfit.toFixed(2)})`,
            stepLabel
          );
        } else if (steppedUp) {
          appendAuditLog(
            'INFO',
            'PRO_BREAKEVEN',
            `Profit-Lock Ratchet Up on ${basket.basketId}: ${stepLabel} -> Floor +$${computedFloor.toFixed(2)} (Peak +$${basket.peakProfit.toFixed(2)})`
          );
        }
      }
    }

    basket.swingStopPrice =
      trendAcceptance?.swingStopPrice ?? basket.structuralInvalidationPrice ?? null;
    basket.atrTargetPrice = trendAcceptance?.dynamicAtrTrailTarget ?? null;
    basket.highestFavorableExcursionUsd = Math.max(
      basket.highestFavorableExcursionUsd ?? 0,
      basket.peakProfit
    );
    basket.maximumAdverseExcursionUsd = Math.min(
      basket.maximumAdverseExcursionUsd ?? 0,
      netProfit
    );
    basket.trendExitStage =
      basket.breakevenActive && (basket.profitLockStep ?? 0) >= 2
        ? 'RUNNER_TRAILING'
        : basket.breakevenActive
        ? 'BREAKEVEN_ARMED'
        : basket.holdTrendActive
        ? 'TREND_HOLD'
        : 'INITIAL_RISK';

    // Set initial closing status & action note before evaluating exits
    if (netProfit >= minCloseProfit) {
      basket.closingStatus = 'TARGET_REACHED';
    } else if (netProfit > 0) {
      basket.closingStatus = 'HOLDING_BELOW_TARGET';
    } else {
      basket.closingStatus = 'HOLDING_IN_DRAWDOWN';
    }

    if (basket.holdTrendActive) {
      const invStr = basket.structuralInvalidationPrice
        ? `$${basket.structuralInvalidationPrice.toFixed(3)}`
        : 'Active';
      basket.lastManagementAction = `HOLDING ${basket.direction} TREND · Target +$${effectiveTakeProfitUsd.toFixed(2)} · Invalidation @ ${invStr}`;
    } else {
      basket.lastManagementAction = `TARGET +$${effectiveTakeProfitUsd.toFixed(2)} ($0.50/0.01L) · Net ${netProfit >= 0 ? '+' : '-'}$${Math.abs(netProfit).toFixed(2)}`;
    }

    if (!config.enableBasketProfitClosing) {
      upsertBasket(basket);
      return { basket, shouldClose: false, reason: '' };
    }

    // =========================================================================
    // PRIORITY 1: CRITICAL SAFETY EXCEPTION (EMERGENCY PROTECTIVE RISK MGMT)
    // Always takes priority over the $0.50/0.01L target and zero-loss holding so
    // dangerous losing positions are NEVER held indefinitely in margin danger.
    // =========================================================================
    if (context?.emergencyTriggered) {
      basket.closingStatus = 'EMERGENCY_PROTECT';
      upsertBasket(basket);
      return {
        basket,
        shouldClose: true,
        reason: `Emergency Account Protection: ${context?.emergencyReason || 'Hard Emergency Risk Guard triggered'}`,
      };
    }

    if (equity > 10 && netProfit <= -(equity * 0.40)) {
      basket.closingStatus = 'EMERGENCY_PROTECT';
      upsertBasket(basket);
      return {
        basket,
        shouldClose: true,
        reason: `Emergency Equity Risk Ceiling Breached: net loss -$${Math.abs(netProfit).toFixed(2)} reached 40% equity floor`,
      };
    }

    if (netProfit <= -(effectiveStopLossUsd * 2.5)) {
      basket.closingStatus = 'EMERGENCY_PROTECT';
      upsertBasket(basket);
      return {
        basket,
        shouldClose: true,
        reason: `Catastrophic Protection Floor Breached: -$${Math.abs(netProfit).toFixed(2)} exceeded 2.5x stop boundary`,
      };
    }

    // Standard Basket Stop Loss (active when neverCloseAtLoss is disabled or non-trend-hold stop applies)
    if (!basket.holdTrendActive && config.neverCloseAtLoss === false && netProfit <= -effectiveStopLossUsd) {
      basket.closingStatus = 'STOP_LOSS_TRIGGERED';
      upsertBasket(basket);
      return {
        basket,
        shouldClose: true,
        reason: `Core Basket SL breached ($${netProfit.toFixed(2)} <= -$${effectiveStopLossUsd.toFixed(2)})`,
      };
    }

    // =========================================================================
    // PRIORITY 2: STRICT MINIMUM PROFIT CLOSING GUARD ($0.50 PER 0.01 LOT)
    // Rule 1: Never intentionally close a profitable basket below strictTargetUsd.
    // Zero-Loss Rule: Hold drawdowns when margin & emergency limits are healthy.
    // =========================================================================
    const enforceZeroLoss = config.neverCloseAtLoss !== false;
    if (enforceZeroLoss && netProfit <= 0) {
      basket.closingStatus = 'HOLDING_IN_DRAWDOWN';
      upsertBasket(basket);
      return {
        basket,
        shouldClose: false,
        reason: `Holding ${totalLots.toFixed(2)}L basket (-$${Math.abs(netProfit).toFixed(2)}) until net profit >= +$${minCloseProfit.toFixed(2)} ($0.50/0.01L)`,
      };
    }

    if (netProfit < minCloseProfit) {
      basket.closingStatus = netProfit >= 0 ? 'HOLDING_BELOW_TARGET' : 'HOLDING_IN_DRAWDOWN';
      upsertBasket(basket);
      return {
        basket,
        shouldClose: false,
        reason: `Strict Basket Profit Rule: Holding ${totalLots.toFixed(2)}L basket (net ${netProfit >= 0 ? '+' : '-'}$${Math.abs(netProfit).toFixed(2)} < +$${minCloseProfit.toFixed(2)} target @ $0.50/0.01L)`,
      };
    }

    // =========================================================================
    // PRIORITY 3: STRICT TARGET REACHED (netProfit >= minCloseProfit)
    // Rule 2: Close entire basket once synced net profit reaches or exceeds target.
    // =========================================================================
    if (enforceStrict && closeAtStrict && netProfit >= strictTargetUsd) {
      basket.closingStatus = 'TARGET_REACHED';
      upsertBasket(basket);
      return {
        basket,
        shouldClose: true,
        reason: `Strict Basket Profit Target reached: +$${netProfit.toFixed(2)} >= +$${strictTargetUsd.toFixed(2)} (${totalLots.toFixed(2)}L @ $${(config.strictBasketProfitPer001LotUsd ?? 0.50).toFixed(2)}/0.01L)`,
      };
    }

    // PRIORITY 4: Confirmed Structural Invalidation Exit (only when >= minCloseProfit)
    if (enableTrendHold && basket.structuralInvalidationPrice != null) {
      if (basket.direction === 'BUY') {
        const breached = tick.bid < basket.structuralInvalidationPrice;
        const confirmedReversal =
          (trendAcceptance?.consecutiveOpposingBars ?? 0) >= 2 ||
          trendAcceptance?.currentState === 'STRONG_BEARISH' ||
          Boolean(trendAcceptance?.invalidationReason?.includes('bearish'));
        if (breached && confirmedReversal) {
          basket.closingStatus = 'TARGET_REACHED';
          upsertBasket(basket);
          return {
            basket,
            shouldClose: true,
            reason: `Trend Reversal Exit: Confirmed Bearish CHoCH/BOS in profit +$${netProfit.toFixed(2)} (Bid $${tick.bid.toFixed(3)} < Invalidation $${basket.structuralInvalidationPrice.toFixed(3)})`,
          };
        }
      } else if (basket.direction === 'SELL') {
        const breached = tick.ask > basket.structuralInvalidationPrice;
        const confirmedReversal =
          (trendAcceptance?.consecutiveOpposingBars ?? 0) >= 2 ||
          trendAcceptance?.currentState === 'STRONG_BULLISH' ||
          Boolean(trendAcceptance?.invalidationReason?.includes('bullish'));
        if (breached && confirmedReversal) {
          basket.closingStatus = 'TARGET_REACHED';
          upsertBasket(basket);
          return {
            basket,
            shouldClose: true,
            reason: `Trend Reversal Exit: Confirmed Bullish CHoCH/BOS in profit +$${netProfit.toFixed(2)} (Ask $${tick.ask.toFixed(3)} > Invalidation $${basket.structuralInvalidationPrice.toFixed(3)})`,
          };
        }
      }
    }

    // PRIORITY 5: PRO-AREA Breakeven / Stepped Profit-Lock Floor Hit (guaranteed >= minCloseProfit)
    if (
      !config.closeOnAnyProfit &&
      (basket.breakevenActive || basket.trailingActive) &&
      basket.trailingStopLevel !== null &&
      basket.trailingStopLevel >= minCloseProfit &&
      netProfit <= basket.trailingStopLevel
    ) {
      basket.closingStatus = 'TARGET_REACHED';
      upsertBasket(basket);
      return {
        basket,
        shouldClose: true,
        reason: `${basket.profitLockStepLabel || 'PRO-AREA Profit-Lock'} triggered ($${netProfit.toFixed(2)} <= +$${basket.trailingStopLevel.toFixed(2)} locked floor from peak +$${basket.peakProfit.toFixed(2)})`,
      };
    }

    // PRIORITY 6: Take-Profit Target (or Close On Any Profit above strict minimum)
    if (config.closeOnAnyProfit && netProfit >= minCloseProfit) {
      basket.closingStatus = 'TARGET_REACHED';
      upsertBasket(basket);
      return {
        basket,
        shouldClose: true,
        reason: `Strict Profit Target reached ($${netProfit.toFixed(2)} >= $${minCloseProfit.toFixed(2)}) — closing basket cleanly`,
      };
    }

    if (netProfit >= effectiveTakeProfitUsd && netProfit >= minCloseProfit) {
      basket.closingStatus = 'TARGET_REACHED';
      upsertBasket(basket);
      return {
        basket,
        shouldClose: true,
        reason: `Core Basket TP reached (+$${netProfit.toFixed(2)} >= +$${effectiveTakeProfitUsd.toFixed(2)})`,
      };
    }

    // PRIORITY 7: Maximum Basket Duration (only when >= minCloseProfit)
    const elapsedSec = (Date.now() - basket.openedAt) / 1000;
    if (elapsedSec >= config.maxBasketDurationSec && netProfit >= minCloseProfit) {
      basket.closingStatus = 'TARGET_REACHED';
      upsertBasket(basket);
      return {
        basket,
        shouldClose: true,
        reason: `Max basket duration (${Math.round(elapsedSec)}s) reached above minimum profit ($${netProfit.toFixed(2)} >= $${minCloseProfit.toFixed(2)})`,
      };
    }

    upsertBasket(basket);
    return { basket, shouldClose: false, reason: '' };
  }

  /**
   * 11-Step Atomic & Idempotent Basket Closure Protocol
   */
  async closeBasketAtomically(
    basket: BasketRecord,
    broker: IBrokerAdapter,
    getCurrentTick: () => MarketTick | null,
    reason: string,
    onStateChange: (state: 'BASKET_CLOSING' | 'VERIFYING_CLOSURES' | 'RECOVERING', msg: string) => void
  ): Promise<{ success: boolean; closedCount: number; remainingCount: number; realizedProfit: number }> {
    if (this.activeClosingBaskets.has(basket.basketId)) {
      appendAuditLog('WARN', 'BASKET_CLOSE', `Duplicate close blocked for active basket ${basket.basketId}`);
      return {
        success: false,
        closedCount: 0,
        remainingCount: getOpenPositions(this.strategyId).length,
        realizedProfit: 0,
      };
    }
    this.activeClosingBaskets.add(basket.basketId);
    try {
      // Step 1: Freeze new entries & mark basket CLOSING
      onStateChange('BASKET_CLOSING', reason);
      basket.status = 'CLOSING';
      basket.closingStatus = 'CLOSING';
      basket.closureReason = reason;
      upsertBasket(basket);

      // Step 2 & 3: Retrieve latest positions & recalculate
      const brokerPositions = await broker.getOpenPositions(true);
      const localPositions = getOpenPositions(this.strategyId).filter(
        (p) => p.basketId === basket.basketId || p.strategyId === this.strategyId
      );

      const targetPositions = localPositions.filter((lp) =>
        brokerPositions.some((bp) => bp.brokerOrderId === lp.brokerOrderId)
      );

      // Reconcile any ghost local legs already absent from the broker
      for (const lp of localPositions) {
        if (!brokerPositions.some((bp) => bp.brokerOrderId === lp.brokerOrderId)) {
          lp.status = 'CLOSED';
          lp.closedAt = Date.now();
          lp.realizedProfit = lp.netProfit;
          lp.closeReason = `${reason} (already closed on broker)`;
          upsertPosition(lp);
        }
      }

      let totalRealized = 0;
      let closedCount = 0;

      const closeSingleWithIdempotency = async (pos: PositionRecord, attempt: number): Promise<boolean> => {
        const idemKey = `CLOSE:${basket.basketId}:${pos.executionId}`;
        const reg = registerIdempotencyKey(idemKey, 'CLOSE_POSITION');
        if (!reg.acquired) {
          const existing = reg.existingResult as { confirmed?: boolean } | null;
          if (existing?.confirmed) return true;
          const stillOnBroker = (await broker.getOpenPositions(true)).some(
            (bp) => bp.brokerOrderId === pos.brokerOrderId
          );
          if (!stillOnBroker) {
            completeIdempotencyKey(idemKey, 'COMPLETED', { confirmed: true });
            return true;
          }
          clearIdempotencyKey(idemKey);
          registerIdempotencyKey(idemKey, 'CLOSE_POSITION');
        }

        const tick = getCurrentTick();
        if (!tick) return false;

        pos.status = 'CLOSING';
        upsertPosition(pos);

        const conf = await broker.closePosition(pos, tick, reason);
        if (conf.confirmed) {
          pos.status = 'CLOSED';
          pos.currentPrice = conf.closePrice;
          pos.realizedProfit = conf.realizedProfit;
          pos.closedAt = conf.timestamp;
          pos.closeReason = `${reason} (attempt ${attempt})`;
          upsertPosition(pos);
          completeIdempotencyKey(idemKey, 'COMPLETED', conf);
          totalRealized += conf.realizedProfit;
          closedCount += 1;
          appendAuditLog(
            'EXECUTION',
            'BASKET_CLOSE',
            `Closed ${pos.direction} ${pos.volume} ${pos.symbol} (${pos.executionId}) @ ${conf.closePrice}`,
            `Realized $${conf.realizedProfit.toFixed(2)}`
          );
          return true;
        }

        clearIdempotencyKey(idemKey);
        pos.status = 'OPEN';
        upsertPosition(pos);
        appendAuditLog(
          'WARN',
          'BASKET_CLOSE',
          `Close attempt ${attempt} failed for ${pos.executionId}: ${conf.error || 'unknown error'}`
        );
        return false;
      };

      // Step 4, 5, 6: Submit close requests in parallel for lowest possible latency
      await Promise.all(targetPositions.map((pos) => closeSingleWithIdempotency(pos, 1)));

      // Step 7 & 8: Verify closures and retry ONLY failed / still-open positions
      onStateChange('VERIFYING_CLOSURES', `Verifying all positions closed for ${basket.basketId}`);
      basket.status = 'VERIFYING';
      basket.closingStatus = 'VERIFYING_BROKERS';
      upsertBasket(basket);

      let remaining: PositionRecord[] = [];
      for (let retry = 2; retry <= 4; retry++) {
        const liveBrokerPositions = await broker.getOpenPositions(true);
        remaining = targetPositions.filter((lp) =>
          liveBrokerPositions.some((bp) => bp.brokerOrderId === lp.brokerOrderId)
        );
        if (remaining.length === 0) break;

        basket.closingStatus = 'RECOVERY_REQUIRED';
        upsertBasket(basket);
        onStateChange('RECOVERING', `Retrying ${remaining.length} unclosed positions (attempt ${retry})`);
        await new Promise((r) => setTimeout(r, 60 * retry));
        await Promise.all(remaining.map((rem) => closeSingleWithIdempotency(rem, retry)));
      }

      // Step 9: Reconcile final broker state
      const finalBrokerOpen = await broker.getOpenPositions(true);
      const stillOpenInBasket = targetPositions.filter((lp) =>
        finalBrokerOpen.some((bp) => bp.brokerOrderId === lp.brokerOrderId)
      );

      const roundedRealized = Number(totalRealized.toFixed(2));

      if (stillOpenInBasket.length === 0) {
        // Step 10 & 11: Mark CLOSED only when 0 positions remain
        basket.status = 'CLOSED';
        basket.closingStatus = 'CLOSED_VERIFIED';
        basket.closedAt = Date.now();
        basket.realizedProfit = roundedRealized;
        basket.netProfit = roundedRealized;
        upsertBasket(basket);
        appendAuditLog(
          'EXECUTION',
          'BASKET_CLOSE',
          `Basket ${basket.basketId} fully CLOSED (${closedCount} positions). Realized Net Profit: $${roundedRealized.toFixed(2)}`
        );
        return {
          success: true,
          closedCount,
          remainingCount: 0,
          realizedProfit: roundedRealized,
        };
      } else {
        basket.status = 'RECOVERY_REQUIRED';
        basket.closingStatus = 'RECOVERY_REQUIRED';
        basket.realizedProfit = roundedRealized;
        upsertBasket(basket);
        appendAuditLog(
          'ERROR',
          'BASKET_CLOSE',
          `Basket ${basket.basketId} incomplete closure: ${stillOpenInBasket.length} positions remain open`
        );
        return {
          success: false,
          closedCount,
          remainingCount: stillOpenInBasket.length,
          realizedProfit: roundedRealized,
        };
      }
    } finally {
      this.activeClosingBaskets.delete(basket.basketId);
    }
  }
}
