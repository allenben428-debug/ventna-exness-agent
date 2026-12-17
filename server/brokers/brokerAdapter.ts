import crypto from 'node:crypto';
import type {
  AccountSnapshot,
  InstrumentSpec,
  MarketTick,
  OrderDirection,
  PositionRecord,
} from '../types.ts';

export interface OrderExecutionRequest {
  executionId: string;
  strategyId: string;
  basketId: string;
  symbol: string;
  direction: OrderDirection;
  volume: number;
  stopLoss: number;
  takeProfit: number;
  maxSlippagePoints: number;
  setupType: string;
  comment: string;
}

export interface OrderExecutionConfirmation {
  confirmed: boolean;
  executionId: string;
  brokerOrderId: string;
  brokerDealId: string;
  fillPrice: number;
  commission: number;
  timestamp: number;
  error?: string;
}

export interface ClosePositionConfirmation {
  confirmed: boolean;
  executionId: string;
  brokerOrderId: string;
  closePrice: number;
  realizedProfit: number;
  swap: number;
  commission: number;
  timestamp: number;
  error?: string;
}

export interface BrokerPositionState {
  brokerOrderId: string;
  executionId?: string;
  symbol: string;
  direction: OrderDirection;
  volume: number;
  entryPrice: number;
  currentPrice: number;
  stopLoss: number;
  takeProfit: number;
  profit: number;
  swap: number;
  commission: number;
  comment: string;
}

export interface IBrokerAdapter {
  readonly name: string;
  readonly isLiveAccount: boolean;
  connect(): Promise<boolean>;
  isConnectionHealthy?(): boolean;
  getAccountInfo(): Promise<AccountSnapshot>;
  getInstrumentSpec(symbol: string): Promise<InstrumentSpec>;
  getOpenPositions(forceRefresh?: boolean): Promise<BrokerPositionState[]>;
  executeMarketOrder(req: OrderExecutionRequest, currentTick: MarketTick): Promise<OrderExecutionConfirmation>;
  modifyPosition(brokerOrderId: string, stopLoss: number, takeProfit: number): Promise<boolean>;
  closePosition(
    pos: PositionRecord,
    currentTick: MarketTick,
    reason: string
  ): Promise<ClosePositionConfirmation>;
}

const DEFAULT_XAUUSD_SPEC: InstrumentSpec = {
  symbol: 'XAUUSD',
  description: 'Gold vs US Dollar (Exness Public API Spec)',
  digits: 3,
  tickSize: 0.001,
  contractSize: 100,
  volumeMin: 0.01,
  volumeMax: 100.0,
  volumeStep: 0.01,
  commissionPerLotRoundTurn: 7.0,
  swapLongPerLot: -18.4,
  swapShortPerLot: 8.2,
  stopsLevelPoints: 20,
};

/**
 * Sandbox Verification Broker Adapter.
 * Uses real live gold market ticks and exact Exness XAUUSD contract math
 * while explicitly flagging isLiveAccount = false so verification funds are
 * never confused with real Exness capital.
 */
export class SandboxBrokerAdapter implements IBrokerAdapter {
  readonly name = 'Sandbox Verification Engine (Live Gold Feed)';
  readonly isLiveAccount = false;

  private balance = 10000;
  private leverage = 2000;
  private positions = new Map<string, BrokerPositionState>();
  private commissionPerLot = 7.0;
  private faultInjectionOrderIds = new Set<string>();
  private specOverride: Partial<InstrumentSpec> = {};

  constructor(initialBalance = 10000, commissionPerLot = 7.0) {
    this.balance = initialBalance;
    this.commissionPerLot = commissionPerLot;
  }

  setCommissionPerLot(commission: number): void {
    this.commissionPerLot = Math.max(0, commission);
  }

  setLeverage(leverage: number): void {
    this.leverage = Math.max(1, Number.isFinite(leverage) ? leverage : 2000);
  }

  setInstrumentSpecOverride(patch: Partial<InstrumentSpec>): void {
    this.specOverride = { ...this.specOverride, ...patch };
  }

  resetInstrumentSpecOverride(): void {
    this.specOverride = {};
    this.leverage = 2000;
  }

  injectNextCloseFailure(brokerOrderId: string): void {
    this.faultInjectionOrderIds.add(brokerOrderId);
  }

  resetAccount(balance = 10000): void {
    this.balance = balance;
    this.positions.clear();
    this.faultInjectionOrderIds.clear();
  }

  syncPersistedPositions(persisted: PositionRecord[]): void {
    this.positions.clear();
    for (const p of persisted) {
      if (p.status === 'OPEN' || p.status === 'CLOSING' || p.status === 'MODIFYING') {
        this.positions.set(p.brokerOrderId, {
          brokerOrderId: p.brokerOrderId,
          executionId: p.executionId,
          symbol: p.symbol,
          direction: p.direction,
          volume: p.volume,
          entryPrice: p.entryPrice,
          currentPrice: p.currentPrice,
          stopLoss: p.stopLoss,
          takeProfit: p.takeProfit,
          profit: p.floatingProfit,
          swap: p.swap,
          commission: p.commission,
          comment: p.executionId,
        });
      }
    }
  }

  async connect(): Promise<boolean> {
    return true;
  }

  updateMarks(tick: MarketTick): void {
    const spec = { ...DEFAULT_XAUUSD_SPEC, ...this.specOverride };
    for (const pos of this.positions.values()) {
      const exitPrice = pos.direction === 'BUY' ? tick.bid : tick.ask;
      const diff =
        pos.direction === 'BUY' ? exitPrice - pos.entryPrice : pos.entryPrice - exitPrice;
      pos.currentPrice = exitPrice;
      pos.profit = Number((diff * pos.volume * spec.contractSize).toFixed(2));
    }
  }

  async getAccountInfo(): Promise<AccountSnapshot> {
    const spec = { ...DEFAULT_XAUUSD_SPEC, ...this.specOverride };
    const marginFactor = spec.marginPercent && spec.marginPercent > 0 ? spec.marginPercent / 100 : 1;
    let floating = 0;
    let usedMargin = 0;
    for (const pos of this.positions.values()) {
      floating += pos.profit + pos.swap;
      usedMargin +=
        ((pos.volume * spec.contractSize * pos.entryPrice) / this.leverage) * marginFactor;
    }
    const equity = Number((this.balance + floating).toFixed(2));
    const roundedMargin = Number(usedMargin.toFixed(2));
    const freeMargin = Number(Math.max(0, equity - roundedMargin).toFixed(2));
    const marginLevel =
      roundedMargin > 0 ? Number(((equity / roundedMargin) * 100).toFixed(2)) : 0;

    return {
      accountId: process.env.EXNESS_ACCOUNT_ID || '11001308369',
      broker: 'Exness (Sandbox Verification)',
      server: process.env.EXNESS_API_URL || 'api.exness.com',
      adapterName: this.name,
      currency: 'USD',
      balance: Number(this.balance.toFixed(2)),
      equity,
      freeMargin,
      usedMargin: roundedMargin,
      marginLevel,
      leverage: this.leverage,
      isDemo: true,
      connected: true,
      lastSyncedAt: Date.now(),
    };
  }

  async getInstrumentSpec(symbol: string): Promise<InstrumentSpec> {
    return {
      ...DEFAULT_XAUUSD_SPEC,
      ...this.specOverride,
      symbol,
      commissionPerLotRoundTurn: this.commissionPerLot,
    };
  }

  async getOpenPositions(_forceRefresh?: boolean): Promise<BrokerPositionState[]> {
    return Array.from(this.positions.values()).map((p) => ({ ...p }));
  }

  async executeMarketOrder(
    req: OrderExecutionRequest,
    currentTick: MarketTick
  ): Promise<OrderExecutionConfirmation> {
    if (currentTick.stale) {
      return {
        confirmed: false,
        executionId: req.executionId,
        brokerOrderId: '',
        brokerDealId: '',
        fillPrice: 0,
        commission: 0,
        timestamp: Date.now(),
        error: 'Rejected: stale market tick',
      };
    }

    const spec = await this.getInstrumentSpec(req.symbol);
    if (spec.tradeMode === 'disabled' || spec.tradeMode === 'close_only') {
      return {
        confirmed: false,
        executionId: req.executionId,
        brokerOrderId: '',
        brokerDealId: '',
        fillPrice: 0,
        commission: 0,
        timestamp: Date.now(),
        error: `Rejected: instrument trade_mode=${spec.tradeMode}`,
      };
    }

    const step = Math.max(0.0001, spec.volumeStep);
    const stepRatio = req.volume / step;
    const stepMisaligned = Math.abs(stepRatio - Math.round(stepRatio)) > 1e-4;
    if (
      !Number.isFinite(req.volume) ||
      req.volume < spec.volumeMin - 1e-9 ||
      req.volume > spec.volumeMax + 1e-9 ||
      stepMisaligned
    ) {
      return {
        confirmed: false,
        executionId: req.executionId,
        brokerOrderId: '',
        brokerDealId: '',
        fillPrice: 0,
        commission: 0,
        timestamp: Date.now(),
        error: `Rejected: invalid volume ${req.volume} (min=${spec.volumeMin}, max=${spec.volumeMax}, step=${spec.volumeStep})`,
      };
    }

    const fillPrice = req.direction === 'BUY' ? currentTick.ask : currentTick.bid;
    const minStopDist = spec.stopsLevelPoints * spec.tickSize;
    if (req.stopLoss > 0) {
      const dist = req.direction === 'BUY' ? fillPrice - req.stopLoss : req.stopLoss - fillPrice;
      if (dist < minStopDist - 1e-9) {
        return {
          confirmed: false,
          executionId: req.executionId,
          brokerOrderId: '',
          brokerDealId: '',
          fillPrice: 0,
          commission: 0,
          timestamp: Date.now(),
          error: `Rejected: StopLoss ${req.stopLoss} violates broker stops_level (${spec.stopsLevelPoints} pts)`,
        };
      }
    }
    if (req.takeProfit > 0) {
      const dist = req.direction === 'BUY' ? req.takeProfit - fillPrice : fillPrice - req.takeProfit;
      if (dist < minStopDist - 1e-9) {
        return {
          confirmed: false,
          executionId: req.executionId,
          brokerOrderId: '',
          brokerDealId: '',
          fillPrice: 0,
          commission: 0,
          timestamp: Date.now(),
          error: `Rejected: TakeProfit ${req.takeProfit} violates broker stops_level (${spec.stopsLevelPoints} pts)`,
        };
      }
    }

    const acct = await this.getAccountInfo();
    const marginFactor = spec.marginPercent && spec.marginPercent > 0 ? spec.marginPercent / 100 : 1;
    const requiredMargin =
      ((req.volume * spec.contractSize * fillPrice) / Math.max(1, this.leverage)) * marginFactor;
    if (acct.freeMargin + 1e-6 < requiredMargin) {
      return {
        confirmed: false,
        executionId: req.executionId,
        brokerOrderId: '',
        brokerDealId: '',
        fillPrice: 0,
        commission: 0,
        timestamp: Date.now(),
        error: `Rejected: insufficient free margin ($${acct.freeMargin.toFixed(2)} < required $${requiredMargin.toFixed(2)})`,
      };
    }

    const brokerOrderId = `SBX-ORD-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    const brokerDealId = `SBX-DEAL-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    const commission = Number((this.commissionPerLot * req.volume).toFixed(2));

    this.positions.set(brokerOrderId, {
      brokerOrderId,
      executionId: req.executionId,
      symbol: req.symbol,
      direction: req.direction,
      volume: req.volume,
      entryPrice: fillPrice,
      currentPrice: req.direction === 'BUY' ? currentTick.bid : currentTick.ask,
      stopLoss: req.stopLoss,
      takeProfit: req.takeProfit,
      profit: Number(
        (
          (req.direction === 'BUY'
            ? currentTick.bid - fillPrice
            : fillPrice - currentTick.ask) *
          req.volume *
          spec.contractSize
        ).toFixed(2)
      ),
      swap: 0,
      commission,
      comment: req.executionId,
    });

    return {
      confirmed: true,
      executionId: req.executionId,
      brokerOrderId,
      brokerDealId,
      fillPrice,
      commission,
      timestamp: Date.now(),
    };
  }

  async modifyPosition(brokerOrderId: string, stopLoss: number, takeProfit: number): Promise<boolean> {
    const pos = this.positions.get(brokerOrderId);
    if (!pos) return false;
    pos.stopLoss = stopLoss;
    pos.takeProfit = takeProfit;
    return true;
  }

  async closePosition(
    pos: PositionRecord,
    currentTick: MarketTick
  ): Promise<ClosePositionConfirmation> {
    if (this.faultInjectionOrderIds.has(pos.brokerOrderId)) {
      this.faultInjectionOrderIds.delete(pos.brokerOrderId);
      return {
        confirmed: false,
        executionId: pos.executionId,
        brokerOrderId: pos.brokerOrderId,
        closePrice: 0,
        realizedProfit: 0,
        swap: pos.swap,
        commission: pos.commission,
        timestamp: Date.now(),
        error: 'Simulated broker requote / transient timeout on close request',
      };
    }

    const active = this.positions.get(pos.brokerOrderId);
    if (!active) {
      return {
        confirmed: false,
        executionId: pos.executionId,
        brokerOrderId: pos.brokerOrderId,
        closePrice: 0,
        realizedProfit: 0,
        swap: 0,
        commission: 0,
        timestamp: Date.now(),
        error: 'Position not found on broker',
      };
    }

    const closePrice = active.direction === 'BUY' ? currentTick.bid : currentTick.ask;
    const diff =
      active.direction === 'BUY'
        ? closePrice - active.entryPrice
        : active.entryPrice - closePrice;
    const grossProfit = diff * active.volume * DEFAULT_XAUUSD_SPEC.contractSize;
    const netRealized = Number((grossProfit + active.swap - active.commission).toFixed(2));
    this.balance = Number((this.balance + netRealized).toFixed(2));
    this.positions.delete(pos.brokerOrderId);

    return {
      confirmed: true,
      executionId: pos.executionId,
      brokerOrderId: pos.brokerOrderId,
      closePrice,
      realizedProfit: netRealized,
      swap: active.swap,
      commission: active.commission,
      timestamp: Date.now(),
    };
  }
}
