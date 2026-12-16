import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { BasketProfitManager } from './basketManager.ts';
import { SandboxBrokerAdapter, type IBrokerAdapter } from './brokers/brokerAdapter.ts';
import { ExnessPublicApiAdapter } from './brokers/exnessDirectAdapter.ts';
import { probeExnessRestApi } from './brokers/exnessInspector.ts';
import {
  DEFAULT_RISK_CONFIG,
  acquireWorkerLock,
  appendAuditLog,
  clearIdempotencyKey,
  completeIdempotencyKey,
  getActiveBasket,
  getClosedPositions,
  getClosedPositionsCount,
  getFailedPositionsCount,
  getKv,
  getOpenPositions,
  getRecentAuditLogs,
  getRecentBaskets,
  getRecentStateTransitions,
  getVerificationResults,
  logStateTransition,
  registerIdempotencyKey,
  releaseWorkerLock,
  resetDailyEquityAnchor,
  setKv,
  upsertBasket,
  upsertPosition,
} from './db.ts';
import { computeIndicators } from './indicators.ts';
import { MarketDecisionEngine } from './decisionEngine.ts';
import { evaluateExecutionGate, revalidateBeforeSubmission } from './executionGate.ts';
import { MarketDataEngine } from './marketData.ts';
import { computeMarketFeatures } from './marketFeatureEngine.ts';
import { synthesizeMultiTimeframeIntelligence } from './marketStructure.ts';
import { evaluateXauusdSignal } from './strategy.ts';
import { evaluateVolatilityAndNews } from './volatilityNewsGuard.ts';
import type {
  AccountSnapshot,
  ActiveDirectionMode,
  BasketRecord,
  CapitalGrowthTarget,
  DecisionEngineOutput,
  DirectionLockState,
  EngineSnapshot,
  EngineState,
  ExecutionGateResult,
  ExecutionMetricsSummary,
  ExnessDiagnosticReport,
  InstrumentSpec,
  LotSizingBreakdown,
  MarketFeaturesSnapshot,
  MarketTick,
  MultiTimeframeIntelligence,
  NeverIdleEngineStatus,
  OrderDirection,
  PerformanceMetrics,
  PositionRecord,
  RiskConfig,
  SignalHistoryRecord,
  Timeframe,
  TimeframeIndicators,
  TradeSignal,
  TradingMode,
  VolatilityStatus,
} from './types.ts';

export class AutonomousTradingEngine extends EventEmitter {
  readonly strategyId = 'XAUUSD_BASKET_SCALPER_V1';
  readonly workerId = `WRK-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

  private state: EngineState = 'INITIALIZING';
  private mode: TradingMode = 'DEMO_SANDBOX';
  private liveTradingUnlocked = false;
  private autonomousRunning = false;
  private newEntriesPaused = false;
  private cycleBusy = false;
  private emergencyBusy = false;
  private basketCloseInProgress = false;
  private entryExecutionLock = false;
  private lastEntryAt = 0;
  private lastExecutedFingerprint = '';
  private emergencyReason: string | null = null;
  private lastExecutionEvent: string | null = null;
  private directionLock: DirectionLockState;
  private basketClosureStatus = 'IDLE';

  private riskConfig: RiskConfig;
  private marketData = new MarketDataEngine();
  private sandboxBroker = new SandboxBrokerAdapter(10000, 7.0);
  private exnessDirectAdapter: ExnessPublicApiAdapter | null = null;
  private activeBroker: IBrokerAdapter = this.sandboxBroker;
  private basketManager = new BasketProfitManager(this.strategyId);

  private accountCache: AccountSnapshot | null = null;
  private instrumentCache: InstrumentSpec | null = null;
  private indicatorsCache: Record<Timeframe, TimeframeIndicators | null> = {
    M1: null,
    M3: null,
    M5: null,
    M10: null,
    M15: null,
    H1: null,
    H4: null,
  };
  private marketStructureCache: MultiTimeframeIntelligence | null = null;
  private latestSignal: TradeSignal | null = null;
  private latestLotSizing: LotSizingBreakdown | null = null;
  private exnessDiagnostics: ExnessDiagnosticReport | null = null;
  private volatilityStatusCache: VolatilityStatus = {
    inAbnormalVolatility: false,
    spreadExpansionRatio: 1.0,
    atrSurgeRatio: 1.0,
    activeNewsEvents: [],
    reason: null,
    cooldownRemainingSec: 0,
  };
  private decisionEngine = new MarketDecisionEngine();
  private marketFeaturesCache: MarketFeaturesSnapshot | null = null;
  private decisionCache: DecisionEngineOutput | null = null;
  private executionGateCache: ExecutionGateResult | null = null;
  private signalHistory: SignalHistoryRecord[] = [];
  private lastSignalHistoryKey = '';
  private lastSignalHistoryAt = 0;
  private totalEvaluatedSignals = 0;
  private totalRejectedSignals = 0;
  private executionLatencySamples: number[] = [];
  private slippagePointsSamples: number[] = [];
  private reconciliationComplete = false;

  private lockTimer: NodeJS.Timeout | null = null;
  private monitorTimer: NodeJS.Timeout | null = null;
  private emergencyWatchdogTimer: NodeJS.Timeout | null = null;
  private broadcastTimer: NodeJS.Timeout | null = null;
  private dailyStartEquity = 10000;
  private dailyStartDate = '';
  private studyWindowStartedAt = Date.now();
  private studyTicksAnalyzed = 0;
  private lastAccountSyncAt = 0;
  private analyzingEnteredAt = Date.now();

  constructor() {
    super();
    let savedConfig = getKv<Partial<RiskConfig>>('risk_config', {});
    const migratedCore = getKv<boolean>('core_tp_sl_breakeven_v1', false);
    if (!migratedCore) {
      savedConfig = {
        ...savedConfig,
        closeOnAnyProfit: false,
        enableBasketBreakeven: true,
        enableBasketTrailing: true,
        dynamicBasketPlSl: true,
        studyCooldownSec: savedConfig.studyCooldownSec ?? 1,
        breakevenLockBufferUsd: savedConfig.breakevenLockBufferUsd ?? 0.50,
      };
      setKv('risk_config', { ...DEFAULT_RISK_CONFIG, ...savedConfig, allowMixedDirectionBasket: false });
      setKv('core_tp_sl_breakeven_v1', true);
    }
    const migratedSpread3d = getKv<boolean>('spread_3digit_migration_v1', false);
    if (!migratedSpread3d) {
      if (savedConfig.maxSpreadPoints === 65) {
        savedConfig = { ...savedConfig, maxSpreadPoints: 250 };
        setKv('risk_config', { ...DEFAULT_RISK_CONFIG, ...savedConfig, allowMixedDirectionBasket: false });
      }
      setKv('spread_3digit_migration_v1', true);
    }
    const migratedQuantumFsm = getKv<boolean>('quantum_fsm_v1', false);
    if (!migratedQuantumFsm) {
      if (savedConfig.studyCooldownSec === undefined || savedConfig.studyCooldownSec >= 10) {
        savedConfig = { ...savedConfig, studyCooldownSec: 1 };
        setKv('risk_config', { ...DEFAULT_RISK_CONFIG, ...savedConfig, allowMixedDirectionBasket: false });
      }
      setKv('quantum_fsm_v1', true);
    }
    const migratedStrictRule = getKv<boolean>('strict_profit_no_daily_limit_v1', false);
    if (!migratedStrictRule) {
      savedConfig = {
        ...savedConfig,
        strictBasketProfitPer001LotUsd: 0.50,
        enforceStrictBasketProfitRule: true,
        closeAtStrictMinTarget: true,
        enforceDailyLimits: false,
      };
      setKv('risk_config', { ...DEFAULT_RISK_CONFIG, ...savedConfig, allowMixedDirectionBasket: false });
      setKv('strict_profit_no_daily_limit_v1', true);
    }
    const migratedTrendCapture = getKv<boolean>('trend_capture_upgrade_v1', false);
    if (!migratedTrendCapture) {
      savedConfig = {
        ...savedConfig,
        trendCaptureMode: true,
        closeAtStrictMinTarget: false,
        targetAtrMultipleTp: 3.0,
        swingTrailAtrBuffer: 1.0,
        antiChaseMaxAtrStretch: 2.6,
        confirmedReversalExit: true,
      };
      setKv('risk_config', { ...DEFAULT_RISK_CONFIG, ...savedConfig, allowMixedDirectionBasket: false });
      setKv('trend_capture_upgrade_v1', true);
    }
    this.riskConfig = {
      ...DEFAULT_RISK_CONFIG,
      ...savedConfig,
      allowMixedDirectionBasket: false,
    };

    const hasExnessCreds = Boolean(
      (process.env.EXNESS_ACCOUNT_ID || '').trim() &&
        (process.env.EXNESS_API_TOKEN || '').trim() &&
        (process.env.EXNESS_API_SECRET || '').trim()
    );
    const savedMode = getKv<string>('trading_mode', hasExnessCreds ? 'EXNESS_API' : 'DEMO_SANDBOX');
    this.mode = savedMode === 'EXNESS_API' ? 'EXNESS_API' : hasExnessCreds ? 'EXNESS_API' : 'DEMO_SANDBOX';

    this.liveTradingUnlocked = getKv<boolean>('live_trading_unlocked', false);
    this.autonomousRunning = getKv<boolean>('autonomous_running', hasExnessCreds);
    this.newEntriesPaused = getKv<boolean>('new_entries_paused', false);
    this.directionLock = getKv<DirectionLockState>('direction_lock_state', {
      activeDirection: 'FLAT',
      locked: false,
      basketId: null,
      reason: 'Initialized in FLAT MODE',
      updatedAt: Date.now(),
    });
    const savedDaily = getKv<{ date: string; equity: number }>('daily_equity_anchor', {
      date: new Date().toISOString().slice(0, 10),
      equity: 10000,
    });
    this.dailyStartDate = savedDaily.date;
    this.dailyStartEquity = savedDaily.equity;
    this.sandboxBroker.setCommissionPerLot(this.riskConfig.commissionPerLotRoundTurn);
  }

  getDirectionLock(): DirectionLockState {
    return { ...this.directionLock };
  }

  private setDirectionLock(next: DirectionLockState): void {
    const changed =
      this.directionLock.activeDirection !== next.activeDirection ||
      this.directionLock.locked !== next.locked ||
      this.directionLock.basketId !== next.basketId;
    this.directionLock = next;
    setKv('direction_lock_state', next);
    if (changed) {
      appendAuditLog(
        'INFO',
        'DIRECTION_LOCK',
        `${next.activeDirection} MODE (${next.locked ? 'LOCKED' : 'UNLOCKED'})`,
        next.reason ?? undefined
      );
      this.scheduleBroadcast();
    }
  }

  getSandboxBroker(): SandboxBrokerAdapter {
    return this.sandboxBroker;
  }

  getActiveBroker(): IBrokerAdapter {
    return this.activeBroker;
  }

  getMarketData(): MarketDataEngine {
    return this.marketData;
  }

  getRiskConfig(): RiskConfig {
    return this.riskConfig;
  }

  getState(): EngineState {
    return this.state;
  }

  getMode(): TradingMode {
    return this.mode;
  }

  isAutonomousRunning(): boolean {
    return this.autonomousRunning;
  }

  private resetMarketStudyWindow(reason?: string): void {
    this.studyWindowStartedAt = Date.now();
    const m1Ready = this.marketData.getCandles('M1').length >= 10;
    const tickReady = Boolean(this.marketData.getLatestTick() && !this.marketData.getLatestTick()?.stale);
    this.studyTicksAnalyzed = m1Ready && tickReady ? 1 : 0;
    if (reason) {
      appendAuditLog(
        'INFO',
        'MARKET_STUDY',
        `Quantum micro-sync window (${this.getStudyCooldownSec()}s max)`,
        reason
      );
    }
  }

  private getStudyCooldownSec(): number {
    return Math.max(0, Math.min(120, Math.round(this.riskConfig.studyCooldownSec ?? 1)));
  }

  private getStudyCooldownRemainingSec(): number {
    const cooldownMs = this.getStudyCooldownSec() * 1000;
    if (cooldownMs <= 0) return 0;
    // Quantum instant-ready bypass: once >=2 live ticks and M1 candles are ready, exit study wait immediately
    if (
      this.riskConfig.tradingFrequency === 'AGGRESSIVE' &&
      this.studyTicksAnalyzed >= 2 &&
      this.marketData.getCandles('M1').length >= 10
    ) {
      return 0;
    }
    const remainingMs = cooldownMs - (Date.now() - this.studyWindowStartedAt);
    return Math.max(0, Math.ceil(remainingMs / 1000));
  }

  private buildPriceStructureSummary(): string {
    const m1 = this.indicatorsCache.M1;
    const m5 = this.indicatorsCache.M5;
    const m15 = this.indicatorsCache.M15;
    const h1 = this.indicatorsCache.H1;
    if (!m1 || !m5 || !m15) {
      return 'Collecting M1/M3/M5/M10/M15/H1 candle structure...';
    }
    const trend = this.marketStructureCache?.trendAcceptance?.currentState ?? m15.trend;
    const h1Str = h1 ? `H1:${h1.trend} · ` : '';
    return `${trend} · ${h1Str}M15:${m15.trend}/${m15.structure} · M5:${m5.trend}/${m5.structure} · M1:${m1.trend}/${m1.structure} (Sup ${m1.support.toFixed(3)} / Res ${m1.resistance.toFixed(3)} · ADX ${m1.adx14.toFixed(1)})`;
  }

  private transitionTo(next: EngineState, reason: string): void {
    if (this.state === next) return;
    const prev = this.state;
    this.state = next;
    if (next === 'ANALYZING') {
      this.analyzingEnteredAt = Date.now();
    }
    logStateTransition(prev, next, reason);
    appendAuditLog('INFO', 'STATE_MACHINE', `${prev} -> ${next}`, reason);
    this.scheduleBroadcast();
  }

  async boot(): Promise<void> {
    this.transitionTo('INITIALIZING', 'Booting autonomous XAUUSD high-frequency basket engine');

    const lockAcquired = acquireWorkerLock(this.strategyId, this.workerId, 15000);
    if (!lockAcquired) {
      appendAuditLog('WARN', 'WORKER_LOCK', `Another worker holds lock for ${this.strategyId}`);
    }

    this.lockTimer = setInterval(() => {
      acquireWorkerLock(this.strategyId, this.workerId, 15000);
    }, 5000);

    this.transitionTo('CONNECTING', 'Connecting market data stream and checking Exness Public Trader API');
    await this.marketData.start();

    try {
      await this.selectBrokerAdapter(this.mode);
    } catch (err) {
      appendAuditLog(
        'WARN',
        'BROKER_CONNECT',
        `Could not attach ${this.mode} on boot; falling back to DEMO_SANDBOX`,
        err instanceof Error ? err.message : String(err)
      );
      this.mode = 'DEMO_SANDBOX';
      setKv('trading_mode', 'DEMO_SANDBOX');
      await this.selectBrokerAdapter('DEMO_SANDBOX');
    }

    this.exnessDiagnostics = getKv<ExnessDiagnosticReport | null>('exness_diagnostics', null);
    await this.reconcileOnStartup();
    if (this.mode === 'EXNESS_API' && !this.exnessDiagnostics) {
      this.runExnessDiagnostics().catch(() => {});
    }

    this.marketData.on('tick', (tick: MarketTick) => {
      this.onIncomingTick(tick).catch((err) => {
        appendAuditLog(
          'ERROR',
          'TICK_LOOP',
          'Tick handler exception',
          err instanceof Error ? err.message : String(err)
        );
      });
    });

    this.monitorTimer = setInterval(() => {
      this.refreshIndicators();
      this.refreshDynamicLotPreview();
      const latest = this.marketData.getLatestTick();
      if (
        latest &&
        !latest.stale &&
        !this.cycleBusy &&
        !this.emergencyBusy &&
        !this.basketCloseInProgress &&
        this.autonomousRunning &&
        !this.newEntriesPaused &&
        this.state !== 'EMERGENCY_STOP' &&
        this.state !== 'PAUSED' &&
        this.state !== 'RECOVERING' &&
        getOpenPositions(this.strategyId).length === 0
      ) {
        this.cycleBusy = true;
        this.runAutonomousCycle(latest)
          .catch(() => {})
          .finally(() => {
            this.cycleBusy = false;
            this.scheduleBroadcast();
          });
      }
      this.scheduleBroadcast();
    }, 300);

    // Independent Emergency Watchdog (protects positions even if tick feed freezes or disconnects & auto-refreshes Exness API limits when rate limits end)
    this.emergencyWatchdogTimer = setInterval(() => {
      if (this.exnessDirectAdapter && typeof (this.exnessDirectAdapter as { autoRefreshLimitsAndConnection?: () => Promise<boolean> }).autoRefreshLimitsAndConnection === 'function') {
        (this.exnessDirectAdapter as { autoRefreshLimitsAndConnection: () => Promise<boolean> }).autoRefreshLimitsAndConnection().catch(() => {});
      }
      this.evaluateEmergencyProtection().catch((err) => {
        appendAuditLog(
          'ERROR',
          'EMERGENCY_WATCHDOG',
          'Emergency watchdog exception',
          err instanceof Error ? err.message : String(err)
        );
      });
    }, 1000);

    appendAuditLog(
      'INFO',
      'ENGINE',
      `Engine online (worker=${this.workerId}, mode=${this.mode}, freq=${this.riskConfig.tradingFrequency})`
    );
  }

  async shutdown(): Promise<void> {
    if (this.lockTimer) clearInterval(this.lockTimer);
    if (this.monitorTimer) clearInterval(this.monitorTimer);
    if (this.emergencyWatchdogTimer) clearInterval(this.emergencyWatchdogTimer);
    if (this.broadcastTimer) clearTimeout(this.broadcastTimer);
    this.exnessDirectAdapter?.disconnect();
    this.marketData.stop();
    releaseWorkerLock(this.strategyId, this.workerId);
    appendAuditLog('INFO', 'ENGINE', `Graceful shutdown completed for ${this.workerId}`);
  }

  private async selectBrokerAdapter(targetMode: TradingMode): Promise<void> {
    if (targetMode === 'EXNESS_API') {
      const accountId = (process.env.EXNESS_ACCOUNT_ID || '').trim();
      const apiUrl = (process.env.EXNESS_API_URL || 'api.exness.com').trim();
      const apiToken = (process.env.EXNESS_API_TOKEN || '').trim();
      const apiSecret = (process.env.EXNESS_API_SECRET || '').trim();

      if (!accountId || !apiToken || !apiSecret) {
        throw new Error(
          'Configure EXNESS_ACCOUNT_ID, EXNESS_API_TOKEN, and EXNESS_API_SECRET in AI Studio Secrets to connect Exness Direct API.'
        );
      }

      this.exnessDirectAdapter?.disconnect();
      const adapter = new ExnessPublicApiAdapter(accountId, apiUrl, apiToken, apiSecret);
      await adapter.connect();

      const resolvedSym = adapter.getResolvedSymbol();
      adapter.on('tick', (t: { instrument: string; bid: number; ask: number; latencyMs: number }) => {
        if (t.instrument === resolvedSym || t.instrument.toUpperCase().startsWith('XAUUSD')) {
          this.marketData.ingestTick(
            t.bid,
            t.ask,
            `Exness Public API WebSocket (${resolvedSym})`,
            t.latencyMs
          );
        }
      });

      this.marketData.setExternalExnessFeed(true, `Exness Public API WebSocket (${resolvedSym})`, true);
      try {
        const results = await Promise.allSettled([
          adapter.fetchHistoricalCandles('M1', 150),
          adapter.fetchHistoricalCandles('M3', 150),
          adapter.fetchHistoricalCandles('M5', 150),
          adapter.fetchHistoricalCandles('M10', 150),
          adapter.fetchHistoricalCandles('M15', 150),
        ]);
        const tfs: Timeframe[] = ['M1', 'M3', 'M5', 'M10', 'M15'];
        results.forEach((r, idx) => {
          if (r.status === 'fulfilled' && r.value.length > 0) {
            this.marketData.seedExternalCandles(tfs[idx], r.value);
          }
        });
      } catch {
        // retain bootstrapped candle series if candle history endpoint is rate-limited
      }

      this.marketData.setInstrumentMeta(resolvedSym, adapter.isBidAskCandlesSupported());
      this.exnessDirectAdapter = adapter;
      this.activeBroker = adapter;
    } else {
      this.exnessDirectAdapter?.disconnect();
      this.exnessDirectAdapter = null;
      this.marketData.setExternalExnessFeed(false);
      this.marketData.setInstrumentMeta('XAUUSD', false);
      this.activeBroker = this.sandboxBroker;
      this.sandboxBroker.syncPersistedPositions(getOpenPositions(this.strategyId));
    }

    this.accountCache = await this.activeBroker.getAccountInfo();
    this.instrumentCache = await this.activeBroker.getInstrumentSpec(
      this.exnessDirectAdapter?.getResolvedSymbol() || 'XAUUSD'
    );
  }

  async reconcileOnStartup(): Promise<void> {
    this.reconciliationComplete = false;
    this.transitionTo('SYNCHRONIZING', 'Reconciling persisted positions & direction lock with broker state');
    let brokerOpen: Awaited<ReturnType<IBrokerAdapter['getOpenPositions']>>;
    try {
      brokerOpen = await this.activeBroker.getOpenPositions(true);
    } catch (err) {
      // Preserve persisted direction lock if API disconnected — never allow unverified entries
      const msg = err instanceof Error ? err.message : String(err);
      this.basketClosureStatus = this.directionLock.locked ? 'RECOVERY_REQUIRED' : 'IDLE';
      this.lastExecutionEvent = `Broker sync failed; direction lock preserved (${this.directionLock.activeDirection}): ${msg}`;
      appendAuditLog(
        'WARN',
        'RECONCILE',
        `Broker unreachable on startup — preserved ${this.directionLock.activeDirection} lock`,
        msg
      );
      this.transitionTo('PAUSED', 'Awaiting broker reconnection before allowing new entries');
      return;
    }

    const localOpen = getOpenPositions(this.strategyId);

    for (const lp of localOpen) {
      const matched = brokerOpen.find((bp) => bp.brokerOrderId === lp.brokerOrderId);
      if (matched) {
        lp.currentPrice = matched.currentPrice || lp.currentPrice;
        lp.floatingProfit = matched.profit;
        lp.swap = matched.swap;
        lp.commission = Math.abs(matched.commission);
        upsertPosition(lp);
      } else if (!this.activeBroker.isLiveAccount) {
        this.sandboxBroker.syncPersistedPositions(localOpen);
      } else {
        lp.status = 'CLOSED';
        lp.closedAt = Date.now();
        lp.closeReason = 'Closed externally prior to restart reconciliation';
        upsertPosition(lp);
      }
    }

    // Bidirectional adopt: ensure every open position on Exness is visible on AurumDesk
    if (this.activeBroker.isLiveAccount && brokerOpen.length > 0) {
      const stillLocal = getOpenPositions(this.strategyId);
      const activeBasket = getActiveBasket(this.strategyId);
      const adoptBasketId =
        activeBasket?.basketId || `BSK-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
      const tick = this.marketData.getLatestTick();
      const contractSize = this.instrumentCache?.contractSize || 100;

      for (const bp of brokerOpen) {
        if (stillLocal.some((lp) => lp.brokerOrderId === bp.brokerOrderId)) continue;
        const exitPrice = tick
          ? bp.direction === 'BUY'
            ? tick.bid
            : tick.ask
          : bp.currentPrice || bp.entryPrice;
        const diff =
          bp.direction === 'BUY' ? exitPrice - bp.entryPrice : bp.entryPrice - exitPrice;
        const floatingProfit =
          bp.profit !== 0 ? bp.profit : Number((diff * bp.volume * contractSize).toFixed(2));
        const estCost = Number((0.02 * bp.volume * contractSize).toFixed(2));
        const adopted: PositionRecord = {
          executionId: `EXN-${bp.brokerOrderId}`,
          strategyId: this.strategyId,
          basketId: adoptBasketId,
          brokerOrderId: bp.brokerOrderId,
          brokerDealId: bp.brokerOrderId,
          symbol: bp.symbol || 'XAUUSD',
          direction: bp.direction,
          volume: bp.volume,
          entryPrice: bp.entryPrice,
          currentPrice: exitPrice || bp.entryPrice,
          stopLoss: bp.stopLoss,
          takeProfit: bp.takeProfit,
          floatingProfit,
          swap: bp.swap,
          commission: Math.abs(bp.commission),
          estimatedExitCost: estCost,
          netProfit: Number(
            (floatingProfit + bp.swap - Math.abs(bp.commission) - estCost).toFixed(2)
          ),
          entryTimestamp: Date.now(),
          status: 'OPEN',
          setupType: 'EXNESS_SYNCED',
        };
        upsertPosition(adopted);
        appendAuditLog(
          'INFO',
          'RECONCILE',
          `Synced Exness open position ${bp.brokerOrderId} (${bp.direction} ${bp.volume} ${bp.symbol}) onto AurumDesk`
        );
      }
    }

    const postReconcileOpen = getOpenPositions(this.strategyId);
    const buyCount = postReconcileOpen.filter((p) => p.direction === 'BUY').length;
    const sellCount = postReconcileOpen.filter((p) => p.direction === 'SELL').length;

    if (postReconcileOpen.length > 0) {
      const basket = this.basketManager.ensureOpenBasket(postReconcileOpen);
      if (buyCount > 0 && sellCount > 0 && basket) {
        // Legacy pre-rule mixed positions detected: lock and flatten immediately before entering FLAT MODE
        const dominant: ActiveDirectionMode = buyCount >= sellCount ? 'BUY' : 'SELL';
        this.setDirectionLock({
          activeDirection: dominant,
          locked: true,
          basketId: basket.basketId,
          reason: 'Legacy mixed BUY+SELL positions detected — flattening before Strict Single-Direction entry',
          updatedAt: Date.now(),
        });
        appendAuditLog(
          'WARN',
          'DIRECTION_LOCK',
          `Detected legacy mixed positions (${buyCount} BUY, ${sellCount} SELL) — closing legacy basket atomically`
        );
        await this.closeBasketAndVerifyRelease(
          basket,
          'Strict Single-Direction transition: flattening legacy mixed basket'
        );
      } else {
        const activeDir: ActiveDirectionMode = buyCount > 0 ? 'BUY' : 'SELL';
        const reconTotalLots = Number(postReconcileOpen.reduce((s, p) => s + p.volume, 0).toFixed(2));
        const reconTarget = Number(
          ((reconTotalLots / 0.01) * (this.riskConfig.strictBasketProfitPer001LotUsd ?? 0.50)).toFixed(2)
        );
        if (basket) {
          if (basket.status === 'CLOSING' || basket.status === 'VERIFYING') {
            basket.status = 'OPEN';
            basket.closureReason = undefined;
          }
          basket.totalVolume = reconTotalLots;
          basket.minimumProfitTargetUsd = reconTarget;
          basket.effectiveTakeProfitUsd =
            this.riskConfig.enforceStrictBasketProfitRule !== false &&
            this.riskConfig.closeAtStrictMinTarget !== false
              ? reconTarget
              : basket.effectiveTakeProfitUsd;
          basket.closingStatus =
            basket.netProfit >= reconTarget
              ? 'TARGET_REACHED'
              : basket.netProfit > 0
              ? 'HOLDING_BELOW_TARGET'
              : 'HOLDING_IN_DRAWDOWN';
          upsertBasket(basket);
        }
        this.basketClosureStatus = 'MONITORING';
        this.setDirectionLock({
          activeDirection: activeDir,
          locked: true,
          basketId: basket?.basketId ?? postReconcileOpen[0].basketId,
          reason: `Reconciled ${postReconcileOpen.length} open ${activeDir} position(s) — opposite direction locked out`,
          updatedAt: Date.now(),
        });
      }
    } else if (!this.activeBroker.isLiveAccount || brokerOpen.length === 0) {
      // Clear any dangling VERIFYING/CLOSING/OPEN/RECOVERY_REQUIRED basket left over from an interrupted shutdown
      const staleBasket = getActiveBasket(this.strategyId);
      if (staleBasket) {
        staleBasket.status = 'CLOSED';
        staleBasket.closedAt = staleBasket.closedAt || Date.now();
        staleBasket.closureReason =
          staleBasket.closureReason || 'Verified 0 open positions on broker during startup reconciliation';
        upsertBasket(staleBasket);
        appendAuditLog(
          'INFO',
          'RECONCILE',
          `Closed stale basket record ${staleBasket.basketId} (was ${staleBasket.status}, 0 broker positions open)`
        );
      }
      this.basketClosureStatus = 'IDLE';
      this.setDirectionLock({
        activeDirection: 'FLAT',
        locked: false,
        basketId: null,
        reason: 'Reconciled 0 open positions on broker — FLAT MODE unlocked',
        updatedAt: Date.now(),
      });
      if (this.state === 'RECOVERING') {
        this.state = 'MONITORING';
      }
    }

    this.reconciliationComplete = true;
    this.accountCache = await this.activeBroker.getAccountInfo();
    const today = new Date().toISOString().slice(0, 10);
    if (this.dailyStartDate !== today || (this.activeBroker.isLiveAccount && this.dailyStartEquity === 10000)) {
      this.dailyStartDate = today;
      this.dailyStartEquity = this.accountCache.equity;
      setKv('daily_equity_anchor', { date: today, equity: this.dailyStartEquity });
    }

    this.refreshIndicators();
    this.refreshDynamicLotPreview();
    if (postReconcileOpen.length === 0) {
      this.resetMarketStudyWindow('Startup reconciliation complete (0 open positions)');
    }

    if (this.state === 'EMERGENCY_STOP' || this.state === 'RECOVERING') {
      return;
    }
    if (this.autonomousRunning && !this.newEntriesPaused) {
      const rem = this.getStudyCooldownRemainingSec();
      this.transitionTo(
        postReconcileOpen.length === 0 && rem > 0 ? 'ANALYZING' : 'MONITORING',
        postReconcileOpen.length === 0 && rem > 0
          ? `Startup reconciliation complete — studying XAUUSD structure (${rem}s cooldown)`
          : `Startup reconciliation complete — ${this.directionLock.activeDirection} MODE`
      );
    } else {
      this.transitionTo('PAUSED', 'Startup reconciliation complete — awaiting operator resume');
    }
  }

  private refreshIndicators(): void {
    this.indicatorsCache.M1 = computeIndicators('M1', this.marketData.getCandles('M1'));
    this.indicatorsCache.M3 = computeIndicators('M3', this.marketData.getCandles('M3'));
    this.indicatorsCache.M5 = computeIndicators('M5', this.marketData.getCandles('M5'));
    this.indicatorsCache.M10 = computeIndicators('M10', this.marketData.getCandles('M10'));
    this.indicatorsCache.M15 = computeIndicators('M15', this.marketData.getCandles('M15'));
    this.indicatorsCache.H1 = computeIndicators('H1', this.marketData.getCandles('H1'));
    this.indicatorsCache.H4 = computeIndicators('H4', this.marketData.getCandles('H4'));

    const tick = this.marketData.getLatestTick();
    this.marketStructureCache = synthesizeMultiTimeframeIntelligence(
      this.marketData.getAllCandles(),
      this.indicatorsCache,
      tick,
      getActiveBasket(this.strategyId),
      this.riskConfig.invalidationBufferAtr
    );
    this.volatilityStatusCache = evaluateVolatilityAndNews(
      tick,
      this.marketData.getCandles('M1'),
      this.indicatorsCache.M1?.atr14 ?? null,
      this.riskConfig
    );

    const open = getOpenPositions(this.strategyId);
    const atr14 = this.indicatorsCache.M1?.atr14 ?? 1.0;
    const volRegime = this.indicatorsCache.M1?.volatilityRegime ?? 'NORMAL';
    this.marketFeaturesCache = computeMarketFeatures({
      symbol: this.marketFeedStatusSymbol(),
      m1Candles: this.marketData.getCandles('M1'),
      m5Candles: this.marketData.getCandles('M5'),
      recentTicks: this.marketData.getRecentTicks(400),
      latestTick: tick,
      atr14,
      volatilityRegime: volRegime,
      volatilityStatus: this.volatilityStatusCache,
      riskConfig: this.riskConfig,
    });

    this.decisionCache = this.decisionEngine.evaluate(this.marketFeaturesCache, tick);
    const perf = this.accountCache ? this.computePerformanceMetrics(this.accountCache) : null;
    const prevOrderUnknown = open.some((p) => p.status === 'PENDING' && Date.now() - p.entryTimestamp > 15_000);
    const proposedDir =
      this.latestSignal && this.latestSignal.direction !== 'HOLD'
        ? this.latestSignal.direction
        : this.decisionCache.action;

    this.executionGateCache = evaluateExecutionGate({
      proposedDirection: proposedDir,
      features: this.marketFeaturesCache,
      decision: this.decisionCache,
      tick,
      account: this.accountCache,
      openPositions: open,
      lotSizing: this.latestLotSizing,
      dailyDrawdownBreached: Boolean(perf?.dailyDrawdownBreached),
      reconciliationComplete: this.reconciliationComplete,
      previousOrderStatusKnown: !prevOrderUnknown,
      riskConfig: this.riskConfig,
    });
  }

  private marketFeedStatusSymbol(): string {
    return this.exnessDirectAdapter?.getResolvedSymbol() || this.instrumentCache?.symbol || 'XAUUSD';
  }

  private recordSignalHistory(
    setupType: string,
    executed: boolean
  ): void {
    const f = this.marketFeaturesCache;
    const d = this.decisionCache;
    const g = this.executionGateCache;
    if (!f || !d || !g) return;

    const now = Date.now();
    const key = `${g.statusLabel}|${g.direction}|${f.trend_regime}|${f.candle_type}|${d.action}|${executed}`;
    if (!executed && key === this.lastSignalHistoryKey && now - this.lastSignalHistoryAt < 6_000) {
      return;
    }

    this.lastSignalHistoryKey = key;
    this.lastSignalHistoryAt = now;
    this.totalEvaluatedSignals += 1;
    if (!g.authorized) {
      this.totalRejectedSignals += 1;
    }

    const rec: SignalHistoryRecord = {
      id: `SIG-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
      timestamp: now,
      symbol: f.symbol,
      direction: g.direction,
      setupType,
      candleType: f.candle_type,
      trendRegime: f.trend_regime,
      velocityShort: f.price_velocity.shortTerm,
      accelerationCondition: f.price_acceleration.condition,
      bullishTickRatio: f.tick_momentum.bullishTickRatio,
      bearishTickRatio: f.tick_momentum.bearishTickRatio,
      buyAlignment: f.signal_alignment.buyScore,
      sellAlignment: f.signal_alignment.sellScore,
      decisionAction: d.action,
      decisionConfidence: d.confidence,
      decisionSource: d.source,
      gateAuthorized: g.authorized,
      statusLabel: g.statusLabel,
      rejectionReasons: g.rejectionReasons.slice(0, 4),
      executed,
    };

    this.signalHistory.unshift(rec);
    if (this.signalHistory.length > 50) {
      this.signalHistory.length = 50;
    }
  }

  private refreshDynamicLotPreview(): void {
    const tick = this.marketData.getLatestTick();
    if (!tick || !this.accountCache) return;
    const open = getOpenPositions(this.strategyId);
    this.latestLotSizing = this.computeDynamicLotSizing(this.accountCache, open, tick);
  }

  /**
   * Separate Emergency Protection Mechanism (active regardless of individual SL/TP absence)
   */
  public async evaluateEmergencyProtection(overrideFeedAgeMs?: number): Promise<{
    triggered: boolean;
    reason: string | null;
  }> {
    if (this.emergencyBusy || this.state === 'EMERGENCY_STOP') {
      return { triggered: this.state === 'EMERGENCY_STOP', reason: this.emergencyReason };
    }

    const openPositions = getOpenPositions(this.strategyId);
    if (openPositions.length === 0) {
      return { triggered: false, reason: null };
    }

    const feedStatus = this.marketData.getStatus();
    const tickAgeMs =
      overrideFeedAgeMs !== undefined
        ? overrideFeedAgeMs
        : feedStatus.lastTickAgeMs >= 0
        ? feedStatus.lastTickAgeMs
        : 0;
    const staleThresholdMs = Math.max(5, this.riskConfig.emergencyFeedStaleSec) * 1000;

    const account = this.accountCache;
    let triggerReason: string | null = null;

    // 1. Execution backend connectivity lost
    if (
      this.activeBroker.isConnectionHealthy &&
      !this.activeBroker.isConnectionHealthy()
    ) {
      triggerReason = 'Emergency: Exness execution backend lost connectivity while positions open';
    }
    // 2. Market data unreliable / frozen beyond emergency threshold
    else if ((!feedStatus.connected && overrideFeedAgeMs === undefined) || tickAgeMs > staleThresholdMs) {
      triggerReason = `Emergency: Market data feed unreliable/stale (${Math.round(tickAgeMs / 1000)}s > ${this.riskConfig.emergencyFeedStaleSec}s)`;
    }
    // 3. Margin danger & emergency account exposure protection (active on both Demo and Live Exness; no daily loss/profit cap)
    else if (account && account.equity > 0) {
      const marginUtilPct = (account.usedMargin / account.equity) * 100;
      const emergencyUtilCap = Math.min(97, Math.max(85, this.riskConfig.maxMarginUtilizationPct + 2));
      const activeBasket = getActiveBasket(this.strategyId);

      if (
        account.marginLevel > 0 &&
        account.marginLevel < this.riskConfig.emergencyMarginFloorPct &&
        this.mode === 'EXNESS_API'
      ) {
        triggerReason = `Emergency Margin Protection: Margin level ${account.marginLevel.toFixed(0)}% below ${this.riskConfig.emergencyMarginFloorPct}% safety floor`;
      } else if (marginUtilPct >= emergencyUtilCap && this.mode === 'EXNESS_API') {
        triggerReason = `Emergency Margin Protection: Margin utilization ${marginUtilPct.toFixed(1)}% reached ${emergencyUtilCap.toFixed(1)}% cap`;
      } else if (
        activeBasket &&
        activeBasket.netProfit <= -(account.equity * 0.40) &&
        this.mode === 'EXNESS_API'
      ) {
        triggerReason = `Emergency Equity Risk Floor: Aggregate loss $${activeBasket.netProfit.toFixed(2)} reached 40% equity emergency limit`;
      } else if (
        activeBasket &&
        activeBasket.netProfit <=
          -(activeBasket.effectiveStopLossUsd ?? Math.abs(this.riskConfig.basketMaxLossUsd)) * 2.5 &&
        this.mode === 'EXNESS_API' &&
        !account.isDemo
      ) {
        triggerReason = `Emergency: Aggregate basket loss $${activeBasket.netProfit.toFixed(2)} exceeded emergency backstop`;
      }
    }

    if (!triggerReason) {
      return { triggered: false, reason: null };
    }

    this.emergencyBusy = true;
    try {
      this.emergencyReason = triggerReason;
      this.autonomousRunning = false;
      this.newEntriesPaused = true;
      setKv('autonomous_running', false);
      setKv('new_entries_paused', true);

      appendAuditLog('ERROR', 'EMERGENCY_GUARD', triggerReason);
      this.lastExecutionEvent = triggerReason;
      this.transitionTo('EMERGENCY_STOP', triggerReason);

      const basket = this.basketManager.ensureOpenBasket(openPositions);
      if (basket) {
        await this.closeBasketAndVerifyRelease(basket, triggerReason, true);
      }
      this.accountCache = await this.activeBroker.getAccountInfo();
      this.scheduleBroadcast();
      return { triggered: true, reason: triggerReason };
    } finally {
      this.emergencyBusy = false;
    }
  }

  /**
   * 10-Step Transactional Basket Completion & Direction Lock Release:
   * Freeze new entries -> Close every leg -> Confirm broker tx -> Re-retrieve open positions ->
   * Verify 0 remaining -> Release direction lock -> Switch to FLAT MODE -> Analyze next setup.
   */
  private async closeBasketAndVerifyRelease(
    basket: BasketRecord,
    reason: string,
    keepEmergencyState = false
  ): Promise<{ success: boolean; closedCount: number; remainingCount: number; realizedProfit: number }> {
    if (this.basketCloseInProgress) {
      return { success: false, closedCount: 0, remainingCount: getOpenPositions(this.strategyId).length, realizedProfit: 0 };
    }

    this.basketCloseInProgress = true;
    this.basketClosureStatus = 'CLOSING';
    try {
      const outcome = await this.basketManager.closeBasketAtomically(
        basket,
        this.activeBroker,
        () => this.marketData.getLatestTick(),
        reason,
        (nextState, msg) => {
          if (nextState === 'BASKET_CLOSING') this.basketClosureStatus = 'CLOSING';
          if (nextState === 'VERIFYING_CLOSURES') this.basketClosureStatus = 'VERIFYING_BROKERS';
          if (nextState === 'RECOVERING') this.basketClosureStatus = 'RECOVERY_REQUIRED';
          this.transitionTo(nextState, msg);
        }
      );

      // Independent post-closure broker verification
      this.basketClosureStatus = 'VERIFYING_BROKERS';
      const verifiedBrokerOpen = await this.activeBroker.getOpenPositions(true);
      const localRemaining = getOpenPositions(this.strategyId);
      const brokerStillHasOpen = this.activeBroker.isLiveAccount
        ? verifiedBrokerOpen.length > 0
        : localRemaining.length > 0;

      const totalRemaining = Math.max(
        outcome.remainingCount,
        localRemaining.length,
        this.activeBroker.isLiveAccount ? verifiedBrokerOpen.length : 0
      );

      this.accountCache = await this.activeBroker.getAccountInfo();
      this.lastExecutionEvent = `${reason} · Realized $${outcome.realizedProfit.toFixed(2)}`;

      if (outcome.success && !brokerStillHasOpen && totalRemaining === 0) {
        this.basketClosureStatus = 'CLOSED_VERIFIED';
        const prevDir = this.directionLock.activeDirection;
        this.setDirectionLock({
          activeDirection: 'FLAT',
          locked: false,
          basketId: null,
          reason: `Completed ${prevDir} basket (${basket.basketId}) verified 0 remaining -> FLAT MODE (Quantum scanner ready)`,
          updatedAt: Date.now(),
        });
        this.lastExecutedFingerprint = '';
        this.lastEntryAt = 0;
        this.resetMarketStudyWindow(`Completed ${prevDir} basket ${basket.basketId} — Quantum re-entry ready`);
        if (this.marketData.getCandles('M1').length >= 10 && this.marketData.getLatestTick()) {
          this.studyTicksAnalyzed = 2;
        }
        if (!keepEmergencyState && this.state !== 'EMERGENCY_STOP') {
          if (this.autonomousRunning && !this.newEntriesPaused) {
            const rem = this.getStudyCooldownRemainingSec();
            this.transitionTo(
              rem > 0 ? 'ANALYZING' : 'MONITORING',
              rem > 0
                ? `Basket ${basket.basketId} closed — Quantum sync (${rem}s)`
                : `Basket ${basket.basketId} verified closed (0 remaining) — FLAT MODE scanning next setup`
            );
          } else {
            this.transitionTo('PAUSED', 'Basket verified closed — paused');
          }
        } else if (keepEmergencyState) {
          this.transitionTo('EMERGENCY_STOP', `${reason} — all positions flattened`);
        }
        return { ...outcome, remainingCount: 0 };
      }

      // FAILURE PROTECTION: Never release direction lock while any position fails to close
      this.basketClosureStatus = 'RECOVERY_REQUIRED';
      const lockedDir = this.directionLock.activeDirection;
      this.setDirectionLock({
        activeDirection: lockedDir,
        locked: true,
        basketId: basket.basketId,
        reason: `Close verification incomplete (${totalRemaining} remaining) — ${lockedDir} lock preserved, opposite direction blocked`,
        updatedAt: Date.now(),
      });
      this.lastExecutionEvent = `ALERT: Incomplete basket closure (${totalRemaining} remaining) — ${lockedDir} LOCKED, retrying safely`;
      appendAuditLog(
        'ERROR',
        'DIRECTION_LOCK',
        `Closure verification incomplete (${totalRemaining} open) — preserving ${lockedDir} lock & blocking opposite entries`
      );
      if (!keepEmergencyState && this.state !== 'EMERGENCY_STOP') {
        this.transitionTo(
          'RECOVERING',
          `Retrying ${totalRemaining} unresolved positions (${lockedDir} lock preserved)`
        );
      } else {
        this.transitionTo(
          'RECOVERING',
          `Emergency closure incomplete (${totalRemaining} remaining) — ${lockedDir} lock preserved`
        );
      }
      return { ...outcome, success: false, remainingCount: totalRemaining };
    } finally {
      this.basketCloseInProgress = false;
      this.scheduleBroadcast();
    }
  }

  private async onIncomingTick(tick: MarketTick): Promise<void> {
    if (!this.activeBroker.isLiveAccount) {
      this.sandboxBroker.updateMarks(tick);
    }

    this.refreshIndicators();
    const effectiveLockedDir: ActiveDirectionMode = this.directionLock.locked
      ? this.directionLock.activeDirection
      : 'FLAT';
    this.latestSignal = evaluateXauusdSignal({
      tick,
      recentTicks: this.marketData.getRecentTicks(20),
      m1Candles: this.marketData.getCandles('M1'),
      m1: this.indicatorsCache.M1,
      m3: this.indicatorsCache.M3,
      m5: this.indicatorsCache.M5,
      m10: this.indicatorsCache.M10,
      m15: this.indicatorsCache.M15,
      h1: this.indicatorsCache.H1,
      h4: this.indicatorsCache.H4,
      marketStructure: this.marketStructureCache,
      riskConfig: this.riskConfig,
      lockedDirection: effectiveLockedDir,
    });

    if (this.accountCache) {
      this.latestLotSizing = this.computeDynamicLotSizing(
        this.accountCache,
        getOpenPositions(this.strategyId),
        tick
      );
    }

    if (this.cycleBusy || this.emergencyBusy || this.basketCloseInProgress) {
      this.scheduleBroadcast();
      return;
    }

    this.cycleBusy = true;
    try {
      await this.runAutonomousCycle(tick);
    } finally {
      this.cycleBusy = false;
      this.scheduleBroadcast();
    }
  }

  private async runAutonomousCycle(tick: MarketTick): Promise<void> {
    const now = Date.now();
    if (!this.accountCache || now - this.lastAccountSyncAt > 2000) {
      this.accountCache = await this.activeBroker.getAccountInfo();
      this.lastAccountSyncAt = Date.now();
    } else {
      // Non-blocking background sync keeps tick-to-entry decision latency < 5ms
      this.activeBroker
        .getAccountInfo()
        .then((acct) => {
          this.accountCache = acct;
          this.lastAccountSyncAt = Date.now();
        })
        .catch(() => {});
    }
    const openPositions = await this.syncAndGetOpenPositions(tick);

    const emergency = await this.evaluateEmergencyProtection();
    if (emergency.triggered) {
      return;
    }

    // Failure Protection: safely retry unresolved closures before anything else
    if (this.state === 'RECOVERING' && openPositions.length > 0) {
      const recoveryBasket = this.basketManager.ensureOpenBasket(openPositions);
      if (recoveryBasket) {
        await this.closeBasketAndVerifyRelease(
          recoveryBasket,
          'Failure Protection: retrying unresolved basket closure'
        );
      }
      return;
    }

    if (openPositions.length > 0) {
      await this.monitorIndividualPositions(openPositions, tick);
      const remainingOpen = getOpenPositions(this.strategyId);

      if (remainingOpen.length > 0) {
        this.basketClosureStatus = 'MONITORING';
        if (this.autonomousRunning && this.state !== 'EMERGENCY_STOP') {
          this.transitionTo(
            'BASKET_PROFIT_MONITORING',
            `Monitoring ${remainingOpen.length} ${this.directionLock.activeDirection} legs in basket`
          );
        }

        const evalRes = this.basketManager.evaluateBasket(remainingOpen, tick, this.riskConfig, {
          atr14: this.indicatorsCache.M1?.atr14,
          accountEquity: this.accountCache?.equity,
          trendAcceptance: this.marketStructureCache?.trendAcceptance,
          emergencyTriggered: Boolean(this.emergencyReason),
          emergencyReason: this.emergencyReason ?? undefined,
          isDemo: this.accountCache?.isDemo,
        });
        if (evalRes.shouldClose && evalRes.basket) {
          const isEmergencyOrSl =
            evalRes.basket.closingStatus === 'EMERGENCY_PROTECT' ||
            evalRes.basket.closingStatus === 'STOP_LOSS_TRIGGERED';

          if (!isEmergencyOrSl) {
            // RULE 5: Synchronize actual Exness P/L before finalizing any profit-based basket closure
            evalRes.basket.closingStatus = 'SYNCING_EXNESS_PL';
            upsertBasket(evalRes.basket);
            const freshBrokerOpen = await this.activeBroker.getOpenPositions(true);
            this.accountCache = await this.activeBroker.getAccountInfo();
            this.lastAccountSyncAt = Date.now();
            const freshTick = this.marketData.getLatestTick() || tick;
            const syncedOpen = await this.syncAndGetOpenPositions(freshTick, freshBrokerOpen);

            if (syncedOpen.length === 0) {
              return;
            }

            const syncedEval = this.basketManager.evaluateBasket(syncedOpen, freshTick, this.riskConfig, {
              atr14: this.indicatorsCache.M1?.atr14,
              accountEquity: this.accountCache?.equity,
              trendAcceptance: this.marketStructureCache?.trendAcceptance,
              emergencyTriggered: Boolean(this.emergencyReason),
              emergencyReason: this.emergencyReason ?? undefined,
              isDemo: this.accountCache?.isDemo,
            });

            const syncedTarget = syncedEval.basket?.minimumProfitTargetUsd ?? 0;
            const enforceStrict = this.riskConfig.enforceStrictBasketProfitRule !== false;
            const exnessEquityDeltaNet =
              this.activeBroker.isLiveAccount &&
              freshBrokerOpen.length === syncedOpen.length &&
              this.accountCache &&
              this.accountCache.balance > 0
                ? Number(
                    (
                      this.accountCache.equity -
                      this.accountCache.balance -
                      (syncedEval.basket?.estimatedExitCosts ?? 0)
                    ).toFixed(2)
                  )
                : syncedEval.basket?.netProfit ?? 0;
            const verifiedNet = Math.min(syncedEval.basket?.netProfit ?? 0, exnessEquityDeltaNet);

            if (
              !syncedEval.shouldClose ||
              !syncedEval.basket ||
              (enforceStrict && verifiedNet < syncedTarget)
            ) {
              if (syncedEval.basket) {
                syncedEval.basket.closingStatus =
                  verifiedNet >= 0 ? 'HOLDING_BELOW_TARGET' : 'HOLDING_IN_DRAWDOWN';
                upsertBasket(syncedEval.basket);
              }
              appendAuditLog(
                'INFO',
                'BASKET_SYNC',
                `Exness P/L sync held basket ${evalRes.basket.basketId}: verified net $${verifiedNet.toFixed(2)} < target $${syncedTarget.toFixed(2)}`
              );
              return;
            }

            await this.closeBasketAndVerifyRelease(syncedEval.basket, syncedEval.reason);
            return;
          }

          await this.closeBasketAndVerifyRelease(evalRes.basket, evalRes.reason);
          return;
        }
        // Basket is full and actively monitored; keep state calmly in BASKET_PROFIT_MONITORING without bouncing to ANALYZING
        if (remainingOpen.length >= Math.max(1, Math.round(this.riskConfig.simultaneousOrdersCount || 5))) {
          return;
        }
      }
    }

    if (
      !this.autonomousRunning ||
      this.newEntriesPaused ||
      this.basketCloseInProgress ||
      this.state === 'EMERGENCY_STOP' ||
      this.state === 'PAUSED' ||
      this.state === 'RECOVERING'
    ) {
      return;
    }

    // Clean up any stale non-OPEN basket record if 0 positions remain and no close is active
    const activeBasket = getActiveBasket(this.strategyId);
    if (activeBasket) {
      if (openPositions.length === 0 && !this.basketCloseInProgress) {
        activeBasket.status = 'CLOSED';
        activeBasket.closedAt = activeBasket.closedAt || Date.now();
        activeBasket.closureReason = activeBasket.closureReason || 'Cleaned stale basket (0 open positions)';
        upsertBasket(activeBasket);
      } else if (activeBasket.status !== 'OPEN') {
        return;
      }
    }

    // Track live tick samples during the quick quantum micro-sync window
    if (openPositions.length === 0) {
      this.studyTicksAnalyzed += 1;
    }

    // Anti-stall guard: clear stale fingerprint after 8s so ANALYZING never locks out new entries
    if (
      this.state === 'ANALYZING' &&
      this.lastExecutedFingerprint &&
      Date.now() - this.analyzingEnteredAt > 8_000
    ) {
      this.lastExecutedFingerprint = '';
    }

    const studyRemaining = openPositions.length === 0 ? this.getStudyCooldownRemainingSec() : 0;
    if (studyRemaining > 0) {
      this.transitionTo(
        'ANALYZING',
        `Quantum micro-sync (${studyRemaining}s / ${this.getStudyCooldownSec()}s): ${this.buildPriceStructureSummary()}`
      );
      return;
    }

    if (openPositions.length === 0 && this.state !== 'ANALYZING' && this.state !== 'MONITORING') {
      this.transitionTo(
        'ANALYZING',
        `Quantum scanning XAUUSD (${this.directionLock.activeDirection} MODE · ${this.directionLock.locked ? 'LOCKED' : 'UNLOCKED'})`
      );
    }

    const signal = this.latestSignal;
    const effectiveDirection: OrderDirection | 'HOLD' =
      signal && signal.direction !== 'HOLD'
        ? signal.direction
        : this.decisionCache && this.decisionCache.action !== 'HOLD'
        ? this.decisionCache.action
        : this.executionGateCache?.authorized && this.executionGateCache.direction !== 'HOLD'
        ? this.executionGateCache.direction
        : 'HOLD';

    if (effectiveDirection === 'HOLD') {
      this.recordSignalHistory(signal?.setupType ?? 'NO_SETUP', false);
      if (openPositions.length > 0) {
        this.transitionTo(
          'POSITION_MONITORING',
          `Monitoring ${this.directionLock.activeDirection} basket; scanning additional ${this.directionLock.activeDirection} setups`
        );
      } else {
        this.transitionTo(
          'ANALYZING',
          this.executionGateCache?.rejectionReasons[0] ||
            signal?.reason ||
            'Quantum scanner awaiting valid directional impulse'
        );
      }
      return;
    }

    const evalSignal: TradeSignal =
      signal && signal.direction !== 'HOLD'
        ? signal
        : {
            id: this.decisionCache?.id || `SIG-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
            timestamp: Date.now(),
            direction: effectiveDirection,
            setupType: 'MOMENTUM_SCALP',
            confidence: this.decisionCache?.confidence ?? 60,
            buyConfidence: this.marketFeaturesCache?.signal_alignment.buyScore ?? 0,
            sellConfidence: this.marketFeaturesCache?.signal_alignment.sellScore ?? 0,
            buySetupType: effectiveDirection === 'BUY' ? 'MOMENTUM_SCALP' : 'NO_SETUP',
            sellSetupType: effectiveDirection === 'SELL' ? 'MOMENTUM_SCALP' : 'NO_SETUP',
            signalFingerprint: `${effectiveDirection}-${this.marketFeaturesCache?.candle_type}-${this.marketFeaturesCache?.trend_regime}`,
            entryPrice: effectiveDirection === 'BUY' ? tick.ask : tick.bid,
            stopLoss: this.decisionCache?.suggestedStopLoss ?? 0,
            takeProfit: this.decisionCache?.suggestedTakeProfit ?? 0,
            spreadOk: this.marketFeaturesCache?.spread_health.healthy ?? true,
            volatilityOk: !this.volatilityStatusCache.inAbnormalVolatility,
            riskOk: true,
            rulesPassed: this.executionGateCache?.passedChecks ?? [],
            rulesFailed: this.executionGateCache?.rejectionReasons ?? [],
            reason: this.decisionCache?.explanation || 'Decision engine directional trigger',
          };

    const gate = this.validateRiskAndEntryGates(evalSignal, openPositions, tick);
    if (!gate.allowed) {
      evalSignal.riskOk = false;
      if (!evalSignal.rulesFailed.includes(gate.reason)) {
        evalSignal.rulesFailed.push(gate.reason);
      }
      this.recordSignalHistory(evalSignal.setupType, false);
      if (openPositions.length > 0) {
        this.transitionTo('POSITION_MONITORING', gate.reason);
      } else {
        this.transitionTo('ANALYZING', gate.reason);
      }
      return;
    }

    this.recordSignalHistory(evalSignal.setupType, true);
    this.transitionTo(
      'ENTRY_VALIDATED',
      `${evalSignal.direction} ${evalSignal.setupType} (${evalSignal.confidence}/100) · ${gate.count}x ${gate.lotSize.toFixed(2)} lots (${gate.totalVolume.toFixed(2)}L total)`
    );
    await this.executeFiveSimultaneousOrders(evalSignal, gate.lotSize, gate.count, tick);
  }

  private async syncAndGetOpenPositions(
    tick: MarketTick,
    preFetchedBrokerPositions?: Awaited<ReturnType<IBrokerAdapter['getOpenPositions']>>
  ): Promise<PositionRecord[]> {
    const local = getOpenPositions(this.strategyId);
    let brokerPositions = preFetchedBrokerPositions ?? (await this.activeBroker.getOpenPositions());
    const contractSize = this.instrumentCache?.contractSize || 100;

    // Verify any local OPEN positions that appear missing on Exness (e.g., closed directly on Exness app)
    const potentiallyClosedOnBroker = this.activeBroker.isLiveAccount
      ? local.filter(
          (pos) =>
            pos.status === 'OPEN' &&
            Boolean(pos.brokerOrderId) &&
            Date.now() - pos.entryTimestamp > 3_000 &&
            !brokerPositions.some((b) => b.brokerOrderId === pos.brokerOrderId)
        )
      : [];

    if (potentiallyClosedOnBroker.length > 0) {
      brokerPositions = await this.activeBroker.getOpenPositions(true);
    }

    for (const pos of local) {
      const bp = brokerPositions.find((b) => b.brokerOrderId === pos.brokerOrderId);
      if (bp) {
        const exitPrice = pos.direction === 'BUY' ? tick.bid : tick.ask;
        const diff =
          pos.direction === 'BUY' ? exitPrice - pos.entryPrice : pos.entryPrice - exitPrice;
        pos.currentPrice = bp.currentPrice || exitPrice;
        pos.floatingProfit =
          bp.profit !== 0 ? bp.profit : Number((diff * pos.volume * contractSize).toFixed(2));
        pos.swap = bp.swap;
        pos.commission = Math.abs(bp.commission);
      } else if (!this.activeBroker.isLiveAccount) {
        const exitPrice = pos.direction === 'BUY' ? tick.bid : tick.ask;
        const diff =
          pos.direction === 'BUY' ? exitPrice - pos.entryPrice : pos.entryPrice - exitPrice;
        pos.currentPrice = exitPrice;
        pos.floatingProfit = Number((diff * pos.volume * contractSize).toFixed(2));
      } else if (
        pos.status === 'OPEN' &&
        Boolean(pos.brokerOrderId) &&
        Date.now() - pos.entryTimestamp > 3_000
      ) {
        pos.status = 'CLOSED';
        pos.closedAt = Date.now();
        pos.realizedProfit = pos.netProfit;
        pos.closeReason = 'Closed externally on Exness account';
        upsertPosition(pos);
        appendAuditLog(
          'INFO',
          'RECONCILE',
          `Position ${pos.brokerOrderId} (${pos.direction} ${pos.volume}) closed externally on Exness`
        );
        continue;
      }
      pos.estimatedExitCost = Number((0.02 * pos.volume * contractSize).toFixed(2));
      pos.netProfit = Number(
        (pos.floatingProfit + pos.swap - pos.commission - pos.estimatedExitCost).toFixed(2)
      );
      upsertPosition(pos);
    }

    // Adopt any open Exness positions that aren't in SQLite yet
    if (this.activeBroker.isLiveAccount && brokerPositions.length > 0) {
      const activeBasket = getActiveBasket(this.strategyId);
      const adoptBasketId =
        activeBasket?.basketId || `BSK-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

      for (const bp of brokerPositions) {
        if (local.some((p) => p.brokerOrderId === bp.brokerOrderId)) continue;
        const exitPrice = bp.direction === 'BUY' ? tick.bid : tick.ask;
        const diff =
          bp.direction === 'BUY' ? exitPrice - bp.entryPrice : bp.entryPrice - exitPrice;
        const floatingProfit =
          bp.profit !== 0 ? bp.profit : Number((diff * bp.volume * contractSize).toFixed(2));
        const estCost = Number((0.02 * bp.volume * contractSize).toFixed(2));
        const adopted: PositionRecord = {
          executionId: `EXN-${bp.brokerOrderId}`,
          strategyId: this.strategyId,
          basketId: adoptBasketId,
          brokerOrderId: bp.brokerOrderId,
          brokerDealId: bp.brokerOrderId,
          symbol: bp.symbol || 'XAUUSD',
          direction: bp.direction,
          volume: bp.volume,
          entryPrice: bp.entryPrice,
          currentPrice: exitPrice,
          stopLoss: bp.stopLoss,
          takeProfit: bp.takeProfit,
          floatingProfit,
          swap: bp.swap,
          commission: Math.abs(bp.commission),
          estimatedExitCost: estCost,
          netProfit: Number(
            (floatingProfit + bp.swap - Math.abs(bp.commission) - estCost).toFixed(2)
          ),
          entryTimestamp: Date.now(),
          status: 'OPEN',
          setupType: 'EXNESS_SYNCED',
        };
        upsertPosition(adopted);
        appendAuditLog(
          'INFO',
          'RECONCILE',
          `Adopted open Exness position ${bp.brokerOrderId} (${bp.direction} ${bp.volume})`
        );
      }
    }

    const updatedOpen = getOpenPositions(this.strategyId);
    if (updatedOpen.length === 0) {
      const openBasket = getActiveBasket(this.strategyId);
      if (openBasket && !this.basketCloseInProgress) {
        openBasket.status = 'CLOSED';
        openBasket.closedAt = openBasket.closedAt || Date.now();
        openBasket.closureReason = openBasket.closureReason || 'All positions closed on Exness';
        upsertBasket(openBasket);
      }
      if (this.directionLock.locked && !this.basketCloseInProgress) {
        const verifiedEmpty = !this.activeBroker.isLiveAccount || (await this.activeBroker.getOpenPositions(true)).length === 0;
        if (verifiedEmpty) {
          this.basketClosureStatus = 'CLOSED_VERIFIED';
          this.setDirectionLock({
            activeDirection: 'FLAT',
            locked: false,
            basketId: null,
            reason: 'Verified 0 open positions remain on broker — released to FLAT MODE',
            updatedAt: Date.now(),
          });
          this.resetMarketStudyWindow('External/manual basket close verified 0 open positions');
        }
      }
    } else {
      this.basketManager.ensureOpenBasket(updatedOpen);
      if (!this.directionLock.locked || this.directionLock.activeDirection === 'FLAT') {
        const hasBuy = updatedOpen.some((p) => p.direction === 'BUY');
        const hasSell = updatedOpen.some((p) => p.direction === 'SELL');
        if (hasBuy !== hasSell) {
          this.setDirectionLock({
            activeDirection: hasBuy ? 'BUY' : 'SELL',
            locked: true,
            basketId: updatedOpen[0].basketId,
            reason: `Synchronized active ${hasBuy ? 'BUY' : 'SELL'} positions — direction locked`,
            updatedAt: Date.now(),
          });
        }
      }
    }

    return updatedOpen;
  }

  /**
   * Primary exit mechanism is centralized Basket Profit Manager.
   * Individual positions only execute SL/TP if explicitly configured on the order (stopLoss > 0 / takeProfit > 0).
   */
  private async monitorIndividualPositions(
    positions: PositionRecord[],
    tick: MarketTick
  ): Promise<void> {
    if (!this.riskConfig.useIndividualPositionSlTp) {
      return;
    }

    for (const pos of positions) {
      if (pos.status !== 'OPEN') continue;
      const exitPrice = pos.direction === 'BUY' ? tick.bid : tick.ask;
      let exitReason: string | null = null;

      if (pos.stopLoss > 0) {
        if (pos.direction === 'BUY' && exitPrice <= pos.stopLoss) {
          exitReason = `Protective Stop Loss hit @ ${exitPrice}`;
        } else if (pos.direction === 'SELL' && exitPrice >= pos.stopLoss) {
          exitReason = `Protective Stop Loss hit @ ${exitPrice}`;
        }
      }

      if (!exitReason && pos.takeProfit > 0 && this.riskConfig.enforceStrictBasketProfitRule === false) {
        if (pos.direction === 'BUY' && exitPrice >= pos.takeProfit) {
          exitReason = `Take Profit hit @ ${exitPrice}`;
        } else if (pos.direction === 'SELL' && exitPrice <= pos.takeProfit) {
          exitReason = `Take Profit hit @ ${exitPrice}`;
        }
      }

      if (exitReason) {
        await this.closeSinglePosition(pos, exitReason);
      }
    }
  }

  /**
   * Capital-Based Lot Sizing & Coordinated 5-Order Basket Safety:
   * LOT_PER_POSITION = (ACCOUNT_EQUITY / referenceCapitalUsd) * referenceLotSize
   * Validated against Exness specs, rounded strictly DOWN to volume step, and checked for 5 simultaneous positions together.
   */
  public computeDynamicLotSizing(
    account: AccountSnapshot,
    openPositions: PositionRecord[],
    tick: MarketTick,
    options?: { skipDailyDrawdownCheck?: boolean }
  ): LotSizingBreakdown {
    const spec = this.instrumentCache || {
      symbol: 'XAUUSD',
      description: 'Gold vs US Dollar',
      digits: 3,
      tickSize: 0.001,
      contractSize: 100,
      volumeMin: 0.01,
      volumeMax: 100,
      volumeStep: 0.01,
      commissionPerLotRoundTurn: this.riskConfig.commissionPerLotRoundTurn,
      swapLongPerLot: -18.4,
      swapShortPerLot: 8.2,
      stopsLevelPoints: 20,
    };

    // Strictly round DOWN to permitted volume step — never round UP to an unsafe volume
    const roundDownStep = (val: number): number => {
      if (!Number.isFinite(val) || val <= 0) return 0;
      const stepped = Math.floor(Number((val / spec.volumeStep).toFixed(6))) * spec.volumeStep;
      return Number(Math.max(0, stepped).toFixed(2));
    };

    const refCapital = Math.max(1, this.riskConfig.referenceCapitalUsd || 10);
    const refLot = Math.max(0.001, this.riskConfig.referenceLotSize || 0.01);
    const simultaneousCount = Math.max(1, Math.round(this.riskConfig.simultaneousOrdersCount || 5));

    // Balance-responsive capital: adopt lot size from account balance (falling back to equity if balance unavailable)
    const responsiveCapital = Math.max(0, account.balance > 0 ? account.balance : account.equity);

    // Proportional formula: LOT_PER_POSITION = (ACCOUNT_BALANCE / refCapital) * refLot
    const proportionalLotRaw = (responsiveCapital / refCapital) * refLot;
    const capitalBasedSize = roundDownStep(proportionalLotRaw);
    const rawLotPerOrder =
      this.riskConfig.baseLotSizeOverride > 0 && !this.riskConfig.dynamicLotSizing
        ? roundDownStep(this.riskConfig.baseLotSizeOverride)
        : capitalBasedSize;

    const contractSize = spec.contractSize || 100;
    const leverage = Math.max(1, account.leverage || 2000);
    const marginPerLot = (tick.mid * contractSize) / leverage;

    const maxAllowedMarginUsd = account.equity * (this.riskConfig.maxMarginUtilizationPct / 100);
    const marginRoomByCap = Math.max(0, maxAllowedMarginUsd - account.usedMargin);
    const marginRoomByFree = Math.max(0, account.freeMargin * 0.95);
    const actualAvailableMarginUsd = Number(Math.min(marginRoomByCap, marginRoomByFree).toFixed(2));

    const maxExposurePerOrder = roundDownStep(
      this.riskConfig.maxBasketExposureLots / simultaneousCount
    );
    const maxMarginPerOrder = roundDownStep(
      actualAvailableMarginUsd / Math.max(0.01, marginPerLot * simultaneousCount)
    );

    // Safely clamp lotPerOrder to max basket exposure and broker volume cap instead of aborting trades above $1,000 balance
    const clampedLotPerOrder = Math.max(
      0,
      Math.min(
        rawLotPerOrder,
        maxExposurePerOrder > 0 ? maxExposurePerOrder : rawLotPerOrder,
        spec.volumeMax
      )
    );
    const lotPerOrder =
      maxMarginPerOrder >= spec.volumeMin
        ? Math.min(clampedLotPerOrder, maxMarginPerOrder)
        : clampedLotPerOrder;

    const totalBasketVolume = Number((lotPerOrder * simultaneousCount).toFixed(2));
    const estimatedMarginRequiredUsd = Number((totalBasketVolume * marginPerLot).toFixed(2));

    const perf = this.computePerformanceMetrics(account);
    const currentOpenLots = Number(
      openPositions.reduce((sum, p) => sum + p.volume, 0).toFixed(2)
    );

    let safeToExecuteBatch = true;
    let rejectedReason: string | undefined;

    if (account.equity <= 0) {
      safeToExecuteBatch = false;
      rejectedReason = 'Account equity is zero or unavailable';
    } else if (
      this.riskConfig.enforceDailyLimits &&
      !options?.skipDailyDrawdownCheck &&
      perf.dailyDrawdownBreached
    ) {
      safeToExecuteBatch = false;
      rejectedReason = `Daily drawdown (${perf.dailyDrawdownPct.toFixed(2)}%) reached max daily limit (${this.riskConfig.maxDailyDrawdownPct}%)`;
    } else if (account.marginLevel > 0 && account.marginLevel < this.riskConfig.emergencyMarginFloorPct) {
      safeToExecuteBatch = false;
      rejectedReason = `Account margin level (${account.marginLevel.toFixed(0)}%) is below emergency floor (${this.riskConfig.emergencyMarginFloorPct}%)`;
    } else if (estimatedMarginRequiredUsd > actualAvailableMarginUsd) {
      safeToExecuteBatch = false;
      rejectedReason = `Account cannot safely support ${simultaneousCount} orders: required margin $${estimatedMarginRequiredUsd.toFixed(2)} exceeds available margin $${actualAvailableMarginUsd.toFixed(2)} (${this.riskConfig.maxMarginUtilizationPct}% max util cap)`;
    } else if (lotPerOrder < spec.volumeMin) {
      safeToExecuteBatch = false;
      rejectedReason = `Calculated lot per position (${proportionalLotRaw.toFixed(3)}) rounds down below broker minimum volume (${spec.volumeMin} lots)`;
    } else if (lotPerOrder > spec.volumeMax) {
      safeToExecuteBatch = false;
      rejectedReason = `Calculated lot per position (${lotPerOrder.toFixed(2)}) exceeds broker maximum volume (${spec.volumeMax} lots)`;
    } else if (totalBasketVolume > this.riskConfig.maxBasketExposureLots) {
      safeToExecuteBatch = false;
      rejectedReason = `Total ${simultaneousCount}-order basket volume (${totalBasketVolume.toFixed(2)} lots) exceeds max basket exposure cap (${this.riskConfig.maxBasketExposureLots.toFixed(2)} lots)`;
    }

    const finalLotSize = safeToExecuteBatch ? lotPerOrder : 0;
    const projectedMarginUtilPct =
      account.equity > 0
        ? Number((((account.usedMargin + estimatedMarginRequiredUsd) / account.equity) * 100).toFixed(2))
        : 100;

    return {
      capitalBasedSize,
      riskBasedSize: lotPerOrder,
      availableMarginLimit: maxMarginPerOrder,
      brokerVolumeLimit: roundDownStep(this.riskConfig.maxBasketExposureLots / simultaneousCount),
      finalLotSize,
      responsiveCapital: Number(responsiveCapital.toFixed(2)),
      allocatedCapitalUsd: Number((responsiveCapital * (this.riskConfig.capitalAllocationPct / 100)).toFixed(2)),
      remainingRiskBudgetUsd: Number(actualAvailableMarginUsd.toFixed(2)),
      projectedMarginUtilPct,
      currentBasketExposureLots: currentOpenLots,
      maxBasketExposureLots: this.riskConfig.maxBasketExposureLots,
      rejectedReason,
      referenceCapitalUsd: refCapital,
      referenceLotSize: refLot,
      simultaneousOrdersCount: simultaneousCount,
      lotPerOrder,
      totalBasketVolume,
      estimatedMarginRequiredUsd,
      actualAvailableMarginUsd,
      safeToExecuteBatch,
    };
  }

  public calculateLotSize(_entryPrice: number, _stopLoss: number, _equity: number): number {
    const account = this.accountCache;
    const tick = this.marketData.getLatestTick();
    if (!account || !tick) return 0.01;
    const sizing = this.computeDynamicLotSizing(account, getOpenPositions(this.strategyId), tick);
    return sizing.finalLotSize;
  }

  public validateRiskAndEntryGates(
    signal: TradeSignal,
    openPositions: PositionRecord[],
    tick: MarketTick
  ): {
    allowed: boolean;
    lotSize: number;
    count: number;
    totalVolume: number;
    reason: string;
    sizing?: LotSizingBreakdown;
  } {
    const account = this.accountCache;
    if (!account) {
      return { allowed: false, lotSize: 0, count: 0, totalVolume: 0, reason: 'Account snapshot unavailable' };
    }

    if (this.activeBroker.isLiveAccount && !account.isDemo && !this.liveTradingUnlocked) {
      return {
        allowed: false,
        lotSize: 0,
        count: 0,
        totalVolume: 0,
        reason: 'Live non-demo Exness account gated — unlock Live Execution Gate to trade',
      };
    }

    // FINAL RULE: ONE ACTIVE BASKET AT A TIME
    if (openPositions.length > 0) {
      return {
        allowed: false,
        lotSize: 0,
        count: 0,
        totalVolume: 0,
        reason: `Active basket in progress (${openPositions.length} positions) — wait for complete basket closure`,
      };
    }

    const _perf = this.computePerformanceMetrics(account);

    // Mandatory 10-second Market-Study Cooldown before opening 5-order basket
    const studyRemainingSec = this.getStudyCooldownRemainingSec();
    if (studyRemainingSec > 0) {
      return {
        allowed: false,
        lotSize: 0,
        count: 0,
        totalVolume: 0,
        reason: `Studying XAUUSD Price Structure (${studyRemainingSec}s / ${this.getStudyCooldownSec()}s · ${this.studyTicksAnalyzed} ticks) before entry`,
      };
    }

    // STRICT SINGLE-DIRECTION BASKET LOCK ENFORCEMENT
    if (
      this.basketCloseInProgress ||
      this.state === 'BASKET_CLOSING' ||
      this.state === 'VERIFYING_CLOSURES' ||
      this.state === 'RECOVERING'
    ) {
      return {
        allowed: false,
        lotSize: 0,
        count: 0,
        totalVolume: 0,
        reason: 'Entries frozen until active basket closure & broker verification complete',
      };
    }

    if (
      this.directionLock.locked &&
      this.directionLock.activeDirection !== 'FLAT' &&
      this.directionLock.activeDirection !== signal.direction
    ) {
      return {
        allowed: false,
        lotSize: 0,
        count: 0,
        totalVolume: 0,
        reason: `DIRECTION LOCK (${this.directionLock.activeDirection} MODE): ${signal.direction} strictly rejected until ${this.directionLock.activeDirection} basket closes`,
      };
    }

    if (
      this.riskConfig.volatilityNewsGuard !== false &&
      this.volatilityStatusCache.inAbnormalVolatility
    ) {
      return {
        allowed: false,
        lotSize: 0,
        count: 0,
        totalVolume: 0,
        reason:
          this.volatilityStatusCache.reason ||
          'Volatility / High-Impact News Guard active — pausing new entries',
      };
    }

    const sizing = this.computeDynamicLotSizing(account, openPositions, tick);
    this.latestLotSizing = sizing;
    if (!sizing.safeToExecuteBatch || sizing.finalLotSize <= 0) {
      return {
        allowed: false,
        lotSize: 0,
        count: sizing.simultaneousOrdersCount,
        totalVolume: sizing.totalBasketVolume,
        reason: sizing.rejectedReason || 'Batch safety validation rejected entry',
        sizing,
      };
    }

    // Hard Deterministic Execution Gate check (cannot be bypassed by LLM confidence)
    if (this.marketFeaturesCache) {
      const prevOrderUnknown = openPositions.some(
        (p) => p.status === 'PENDING' && Date.now() - p.entryTimestamp > 15_000
      );
      const gateResult = evaluateExecutionGate({
        proposedDirection: signal.direction,
        features: this.marketFeaturesCache,
        decision: this.decisionCache,
        tick,
        account,
        openPositions,
        lotSizing: sizing,
        dailyDrawdownBreached: _perf.dailyDrawdownBreached,
        reconciliationComplete: this.reconciliationComplete,
        previousOrderStatusKnown: !prevOrderUnknown,
        riskConfig: this.riskConfig,
      });
      this.executionGateCache = gateResult;
      if (!gateResult.authorized) {
        return {
          allowed: false,
          lotSize: 0,
          count: sizing.simultaneousOrdersCount,
          totalVolume: sizing.totalBasketVolume,
          reason: gateResult.rejectionReasons[0] || `Execution gate blocked (${gateResult.statusLabel})`,
          sizing,
        };
      }
    }

    return {
      allowed: true,
      lotSize: sizing.lotPerOrder,
      count: sizing.simultaneousOrdersCount,
      totalVolume: sizing.totalBasketVolume,
      reason: 'All microstructure, execution gate & batch risk checks passed',
      sizing,
    };
  }

  public async executeValidatedEntry(
    signal: TradeSignal,
    volume: number,
    tick: MarketTick,
    explicitExecutionId?: string
  ): Promise<PositionRecord | null> {
    if (signal.direction === 'HOLD') return null;

    if (this.entryExecutionLock || this.basketCloseInProgress) {
      appendAuditLog(
        'WARN',
        'DIRECTION_LOCK',
        `Blocked concurrent ${signal.direction} order while transactional execution/close lock active`
      );
      return null;
    }

    this.entryExecutionLock = true;
    try {
      // Backend non-negotiable Single-Direction Lock check right inside execution service
      if (
        this.directionLock.locked &&
        this.directionLock.activeDirection !== 'FLAT' &&
        this.directionLock.activeDirection !== signal.direction
      ) {
        appendAuditLog(
          'WARN',
          'DIRECTION_LOCK',
          `Rejected ${signal.direction} entry — locked in ${this.directionLock.activeDirection} MODE`
        );
        return null;
      }

      const currentOpen = getOpenPositions(this.strategyId);
      if (currentOpen.some((p) => p.direction !== signal.direction)) {
        appendAuditLog(
          'ERROR',
          'DIRECTION_LOCK',
          `Rejected ${signal.direction} entry — opposite direction position exists in basket`
        );
        return null;
      }

      const executionId =
        explicitExecutionId || `EXE-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
      const idemKey = `OPEN:${executionId}`;
      const reg = registerIdempotencyKey(idemKey, 'OPEN_POSITION');
      if (!reg.acquired) {
        appendAuditLog('WARN', 'IDEMPOTENCY', `Blocked duplicate order submission for ${executionId}`);
        return null;
      }

      this.transitionTo('EXECUTING', `Executing ${signal.direction} ${volume.toFixed(2)} XAUUSD (${executionId})`);

      const existingBasket = getActiveBasket(this.strategyId);
      const basketId =
        existingBasket?.basketId || `BSK-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

      const pendingPos: PositionRecord = {
        executionId,
        strategyId: this.strategyId,
        basketId,
        brokerOrderId: '',
        brokerDealId: '',
        symbol: 'XAUUSD',
        direction: signal.direction,
        volume,
        entryPrice: signal.entryPrice,
        currentPrice: signal.entryPrice,
        stopLoss: signal.stopLoss,
        takeProfit: signal.takeProfit,
        floatingProfit: 0,
        swap: 0,
        commission: 0,
        estimatedExitCost: 0,
        netProfit: 0,
        entryTimestamp: Date.now(),
        status: 'PENDING',
        setupType: signal.setupType,
      };
      upsertPosition(pendingPos);

      try {
        const conf = await this.activeBroker.executeMarketOrder(
          {
            executionId,
            strategyId: this.strategyId,
            basketId,
            symbol: 'XAUUSD',
            direction: signal.direction,
            volume,
            stopLoss: signal.stopLoss,
            takeProfit: signal.takeProfit,
            maxSlippagePoints: this.riskConfig.maxSlippagePoints,
            setupType: signal.setupType,
            comment: executionId,
          },
          tick
        );

        if (!conf.confirmed) {
          pendingPos.status = 'FAILED';
          pendingPos.closeReason = conf.error || 'Execution unconfirmed';
          upsertPosition(pendingPos);
          completeIdempotencyKey(idemKey, 'FAILED', conf);
          appendAuditLog('ERROR', 'EXECUTION', `Order ${executionId} failed: ${pendingPos.closeReason}`);
          this.lastExecutionEvent = `FAILED ${signal.direction} ${volume.toFixed(2)} (${pendingPos.closeReason})`;
          this.transitionTo('MONITORING', 'Order rejected; returning to monitoring');
          return null;
        }

        pendingPos.brokerOrderId = conf.brokerOrderId;
        pendingPos.brokerDealId = conf.brokerDealId;
        pendingPos.entryPrice = conf.fillPrice;
        pendingPos.currentPrice = conf.fillPrice;
        pendingPos.commission = conf.commission;
        pendingPos.status = 'OPEN';
        upsertPosition(pendingPos);
        completeIdempotencyKey(idemKey, 'COMPLETED', conf);

        this.lastEntryAt = Date.now();
        this.lastExecutedFingerprint = signal.signalFingerprint || '';
        this.basketManager.ensureOpenBasket(getOpenPositions(this.strategyId));

        // Absolute Direction Lock: Set active_direction upon confirmed position
        this.basketClosureStatus = 'MONITORING';
        if (!this.directionLock.locked || this.directionLock.activeDirection === 'FLAT') {
          this.setDirectionLock({
            activeDirection: pendingPos.direction,
            locked: true,
            basketId: pendingPos.basketId,
            reason: `First ${pendingPos.direction} confirmed (${conf.brokerOrderId}) — locked in ${pendingPos.direction} MODE`,
            updatedAt: Date.now(),
          });
        }

        const sltpNote =
          pendingPos.stopLoss === 0 && pendingPos.takeProfit === 0
            ? 'Basket-Managed (No Indiv SL/TP)'
            : `SL=${pendingPos.stopLoss}, TP=${pendingPos.takeProfit}`;
        this.lastExecutionEvent = `OPENED ${pendingPos.direction} ${pendingPos.volume.toFixed(2)} @ ${pendingPos.entryPrice.toFixed(3)} (${signal.setupType})`;

        appendAuditLog(
          'EXECUTION',
          'ORDER_OPENED',
          `Opened ${pendingPos.direction} ${pendingPos.volume} XAUUSD @ ${pendingPos.entryPrice}`,
          `Order=${conf.brokerOrderId}, ${sltpNote} | ${pendingPos.direction} LOCKED`
        );
        this.transitionTo('POSITION_MONITORING', `Position ${executionId} confirmed open (${pendingPos.direction} LOCKED)`);
        return pendingPos;
      } catch (err) {
        clearIdempotencyKey(idemKey);
        pendingPos.status = 'FAILED';
        pendingPos.closeReason = err instanceof Error ? err.message : 'Execution error';
        upsertPosition(pendingPos);
        this.lastExecutionEvent = `ERROR ${executionId}: ${pendingPos.closeReason}`;
        appendAuditLog(
          'ERROR',
          'EXECUTION',
          `Execution exception for ${executionId}`,
          pendingPos.closeReason
        );
        return null;
      }
    } finally {
      this.entryExecutionLock = false;
    }
  }

  /**
   * Executes EXACTLY five simultaneous positions in the same direction as one coordinated basket:
   * - All 5 orders share the same calculated volume.
   * - All 5 orders belong to one unique basketId.
   * - Submitted asynchronously with concurrent transaction tracking.
   * - Does not wait for the first order to close before submitting remaining four.
   * - Confirms each broker execution before claiming opening.
   * - Reconciles and safely manages the basket if execution is partially successful.
   */
  public async executeFiveSimultaneousOrders(
    signal: TradeSignal,
    lotPerOrder: number,
    count: number,
    tick: MarketTick
  ): Promise<{ success: boolean; confirmedCount: number; positions: PositionRecord[] }> {
    if (signal.direction === 'HOLD' || lotPerOrder <= 0 || count <= 0) {
      return { success: false, confirmedCount: 0, positions: [] };
    }
    const direction: OrderDirection = signal.direction;

    if (this.entryExecutionLock || this.basketCloseInProgress) {
      appendAuditLog(
        'WARN',
        'DIRECTION_LOCK',
        `Blocked concurrent ${count}x ${direction} batch order while execution/close lock active`
      );
      return { success: false, confirmedCount: 0, positions: [] };
    }

    this.entryExecutionLock = true;
    try {
      // Backend non-negotiable Single-Direction Lock check right inside execution service
      if (
        this.directionLock.locked &&
        this.directionLock.activeDirection !== 'FLAT' &&
        this.directionLock.activeDirection !== direction
      ) {
        appendAuditLog(
          'WARN',
          'DIRECTION_LOCK',
          `Rejected ${direction} batch — locked in ${this.directionLock.activeDirection} MODE`
        );
        return { success: false, confirmedCount: 0, positions: [] };
      }

      const currentOpen = getOpenPositions(this.strategyId);
      if (currentOpen.length > 0) {
        appendAuditLog(
          'WARN',
          'BASKET_COORDINATION',
          `Rejected new ${direction} batch: active basket already exists (${currentOpen.length} positions)`
        );
        return { success: false, confirmedCount: 0, positions: [] };
      }

      // Immediate Pre-Submission Revalidation against freshest tick & features
      const freshTick = this.marketData.getLatestTick() || tick;
      const freshFeatures = computeMarketFeatures({
        symbol: this.marketFeedStatusSymbol(),
        m1Candles: this.marketData.getCandles('M1'),
        m5Candles: this.marketData.getCandles('M5'),
        recentTicks: this.marketData.getRecentTicks(400),
        latestTick: freshTick,
        atr14: this.indicatorsCache.M1?.atr14 ?? 1.0,
        volatilityRegime: this.indicatorsCache.M1?.volatilityRegime ?? 'NORMAL',
        volatilityStatus: this.volatilityStatusCache,
        riskConfig: this.riskConfig,
      });
      this.marketFeaturesCache = freshFeatures;
      const preCheck = revalidateBeforeSubmission(
        direction,
        freshFeatures,
        freshTick,
        this.decisionCache
      );
      if (!preCheck.ok) {
        appendAuditLog('WARN', 'EXECUTION_GATE', preCheck.reason);
        this.lastExecutionEvent = preCheck.reason;
        this.transitionTo('ANALYZING', preCheck.reason);
        return { success: false, confirmedCount: 0, positions: [] };
      }

      const totalBatchVolume = Number((lotPerOrder * count).toFixed(2));
      const basketId = `BSK-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

      // 1. Pre-register all 5 pending positions with unique execution IDs under the same basketId
      const pendingPositions: PositionRecord[] = [];
      for (let i = 1; i <= count; i++) {
        const executionId = `EXE-${crypto.randomBytes(3).toString('hex').toUpperCase()}-L${i}`;
        const pos: PositionRecord = {
          executionId,
          strategyId: this.strategyId,
          basketId,
          brokerOrderId: '',
          brokerDealId: '',
          symbol: 'XAUUSD',
          direction,
          volume: lotPerOrder,
          entryPrice: signal.entryPrice,
          currentPrice: signal.entryPrice,
          stopLoss: 0,
          takeProfit: 0,
          floatingProfit: 0,
          swap: 0,
          commission: 0,
          estimatedExitCost: 0,
          netProfit: 0,
          entryTimestamp: Date.now(),
          status: 'PENDING',
          setupType: signal.setupType,
        };
        upsertPosition(pos);
        pendingPositions.push(pos);
      }

      // 2. Lock direction immediately to prevent opposite-direction entries
      this.basketClosureStatus = 'MONITORING';
      this.setDirectionLock({
        activeDirection: direction,
        locked: true,
        basketId,
        reason: `Submitting ${count} coordinated ${direction} market orders (${totalBatchVolume}L total) in ${basketId}`,
        updatedAt: Date.now(),
      });

      this.transitionTo(
        'EXECUTING',
        `Submitting ${count} simultaneous ${direction} orders (${lotPerOrder} lots each, ${totalBatchVolume}L total) in ${basketId}`
      );

      // 3. Submit all 5 orders asynchronously without waiting for the first order to close
      const submitLeg = async (pos: PositionRecord, idx: number) => {
        const idemKey = `OPEN:${pos.executionId}`;
        registerIdempotencyKey(idemKey, 'OPEN_POSITION');
        const legStarted = Date.now();
        const expectedPrice = direction === 'BUY' ? freshTick.ask : freshTick.bid;
        try {
          const conf = await this.activeBroker.executeMarketOrder(
            {
              executionId: pos.executionId,
              strategyId: this.strategyId,
              basketId,
              symbol: 'XAUUSD',
              direction,
              volume: lotPerOrder,
              stopLoss: 0,
              takeProfit: 0,
              maxSlippagePoints: this.riskConfig.maxSlippagePoints,
              setupType: signal.setupType,
              comment: `${basketId}-${idx}`,
            },
            freshTick
          );

          if (conf.confirmed) {
            const legLatency = Math.max(1, Date.now() - legStarted);
            const slipPts = Math.round(Math.abs(conf.fillPrice - expectedPrice) * 1000);
            this.executionLatencySamples.push(legLatency);
            this.slippagePointsSamples.push(slipPts);
            if (this.executionLatencySamples.length > 100) this.executionLatencySamples.shift();
            if (this.slippagePointsSamples.length > 100) this.slippagePointsSamples.shift();

            pos.brokerOrderId = conf.brokerOrderId;
            pos.brokerDealId = conf.brokerDealId;
            pos.entryPrice = conf.fillPrice;
            pos.currentPrice = conf.fillPrice;
            pos.commission = conf.commission;
            pos.status = 'OPEN';
            upsertPosition(pos);
            completeIdempotencyKey(idemKey, 'COMPLETED', conf);
            appendAuditLog(
              'EXECUTION',
              'ORDER_OPENED',
              `Confirmed ${signal.direction} position ${idx}/${count} (${pos.brokerOrderId}) @ ${conf.fillPrice}`,
              `Basket: ${basketId} · Vol: ${pos.volume} lots · Comm: $${pos.commission.toFixed(2)} · Latency ${legLatency}ms · Slip ${slipPts}pts`
            );
            return { confirmed: true, pos };
          } else {
            pos.status = 'FAILED';
            pos.closeReason = conf.error || 'Execution unconfirmed';
            upsertPosition(pos);
            completeIdempotencyKey(idemKey, 'FAILED', conf);
            appendAuditLog(
              'WARN',
              'EXECUTION',
              `Position ${idx}/${count} (${pos.executionId}) unconfirmed: ${pos.closeReason}`
            );
            return { confirmed: false, pos, error: pos.closeReason };
          }
        } catch (err) {
          clearIdempotencyKey(idemKey);
          pos.status = 'FAILED';
          pos.closeReason = err instanceof Error ? err.message : 'Execution error';
          upsertPosition(pos);
          return { confirmed: false, pos, error: pos.closeReason };
        }
      };

      await Promise.allSettled(pendingPositions.map((p, idx) => submitLeg(p, idx + 1)));

      // 4. Reconcile confirmed positions on broker
      const confirmedOpen = getOpenPositions(this.strategyId).filter(
        (p) => p.basketId === basketId && p.status === 'OPEN'
      );
      const confirmedCount = confirmedOpen.length;
      this.lastEntryAt = Date.now();
      this.lastExecutedFingerprint = signal.signalFingerprint || '';

      if (confirmedCount === count) {
        this.lastExecutionEvent = `OPENED ${count}/${count} ${signal.direction} orders (${totalBatchVolume}L total) in ${basketId}`;
        appendAuditLog(
          'EXECUTION',
          'BASKET_OPENED',
          `Coordinated basket ${basketId} confirmed 5/5 orders: ${count}x ${lotPerOrder} lots ${signal.direction} (${totalBatchVolume}L total)`
        );
        this.basketManager.ensureOpenBasket(confirmedOpen);
        this.transitionTo(
          'POSITION_MONITORING',
          `Coordinated basket ${basketId} active: 5/5 ${signal.direction} positions confirmed (${totalBatchVolume}L total)`
        );
        return { success: true, confirmedCount, positions: confirmedOpen };
      } else if (confirmedCount > 0) {
        this.lastExecutionEvent = `PARTIAL BASKET: ${confirmedCount}/${count} ${signal.direction} orders confirmed in ${basketId}; managing safely`;
        appendAuditLog(
          'WARN',
          'BASKET_PARTIAL',
          `Partial execution in basket ${basketId}: ${confirmedCount}/${count} orders confirmed. Safely managing ${confirmedCount} positions.`
        );
        this.basketManager.ensureOpenBasket(confirmedOpen);
        this.transitionTo(
          'POSITION_MONITORING',
          `Partial basket ${basketId} active (${confirmedCount}/${count} ${signal.direction} confirmed)`
        );
        return { success: true, confirmedCount, positions: confirmedOpen };
      } else {
        // 0 orders confirmed: release direction lock back to FLAT MODE and study market 10s
        this.setDirectionLock({
          activeDirection: 'FLAT',
          locked: false,
          basketId: null,
          reason: `All ${count} orders failed to confirm on broker — released to FLAT MODE`,
          updatedAt: Date.now(),
        });
        this.lastExecutionEvent = `FAILED: 0/${count} ${signal.direction} orders confirmed on broker`;
        appendAuditLog('ERROR', 'BASKET_FAILED', `Failed to open basket ${basketId}: 0/${count} orders confirmed`);
        this.resetMarketStudyWindow(`Order batch ${basketId} failed confirmation — studying market before retry`);
        this.transitionTo('ANALYZING', 'Basket execution unconfirmed — studying XAUUSD structure before next attempt');
        return { success: false, confirmedCount: 0, positions: [] };
      }
    } finally {
      this.entryExecutionLock = false;
      this.scheduleBroadcast();
    }
  }

  public getCapitalGrowthTarget(): CapitalGrowthTarget {
    const currentBalance = this.accountCache?.balance ?? 476.96;
    const saved = getKv<{ initialAnchor: number; achievedAt?: number }>('capital_growth_anchor', {
      initialAnchor: currentBalance > 0 ? currentBalance : 476.96,
    });
    const initialAnchor = saved.initialAnchor > 0 ? saved.initialAnchor : currentBalance;
    const targetGainPct = this.riskConfig.targetCapitalIncreasePct || 100;
    const targetBalance = Number((initialAnchor * (1 + targetGainPct / 100)).toFixed(2));
    const currentGainUsd = Number((currentBalance - initialAnchor).toFixed(2));
    const currentGainPct = initialAnchor > 0 ? Number(((currentGainUsd / initialAnchor) * 100).toFixed(2)) : 0;
    const achieved = currentBalance >= targetBalance;

    if (achieved && !saved.achievedAt) {
      setKv('capital_growth_anchor', { initialAnchor, achievedAt: Date.now() });
      appendAuditLog(
        'EXECUTION',
        'CAPITAL_GROWTH_MILESTONE',
        `+100% CAPITAL GROWTH ACHIEVED! Balance increased from $${initialAnchor.toFixed(2)} to $${currentBalance.toFixed(2)} (+${currentGainPct.toFixed(1)}%)`
      );
    }

    return {
      initialAnchorBalance: initialAnchor,
      targetBalance,
      currentBalance,
      currentGainUsd,
      currentGainPct,
      targetGainPct,
      achieved,
      achievedAt: saved.achievedAt,
    };
  }

  async closeSinglePosition(pos: PositionRecord, reason: string): Promise<boolean> {
    const tick = this.marketData.getLatestTick();
    if (!tick) return false;
    const idemKey = `CLOSE_SINGLE:${pos.executionId}`;
    const reg = registerIdempotencyKey(idemKey, 'CLOSE_SINGLE');
    if (!reg.acquired) return false;

    pos.status = 'CLOSING';
    upsertPosition(pos);

    const conf = await this.activeBroker.closePosition(pos, tick, reason);
    if (conf.confirmed) {
      pos.status = 'CLOSED';
      pos.currentPrice = conf.closePrice;
      pos.realizedProfit = conf.realizedProfit;
      pos.closedAt = conf.timestamp;
      pos.closeReason = reason;
      upsertPosition(pos);
      completeIdempotencyKey(idemKey, 'COMPLETED', conf);
      this.accountCache = await this.activeBroker.getAccountInfo();
      this.lastExecutionEvent = `CLOSED ${pos.direction} ${pos.volume.toFixed(2)} @ ${conf.closePrice.toFixed(3)} ($${conf.realizedProfit.toFixed(2)})`;
      appendAuditLog(
        'EXECUTION',
        'POSITION_CLOSED',
        `Closed ${pos.direction} ${pos.volume} ${pos.symbol} @ ${conf.closePrice}`,
        `Reason: ${reason} | Realized: $${conf.realizedProfit.toFixed(2)}`
      );

      const remainingLocal = getOpenPositions(this.strategyId);
      const brokerOpen = await this.activeBroker.getOpenPositions(true);
      if (remainingLocal.length === 0 && (!this.activeBroker.isLiveAccount || brokerOpen.length === 0)) {
        const activeBasket = getActiveBasket(this.strategyId);
        if (activeBasket && activeBasket.status !== 'CLOSED') {
          activeBasket.status = 'CLOSED';
          activeBasket.closedAt = Date.now();
          activeBasket.closureReason = reason;
          upsertBasket(activeBasket);
        }
        this.basketClosureStatus = 'CLOSED_VERIFIED';
        this.setDirectionLock({
          activeDirection: 'FLAT',
          locked: false,
          basketId: null,
          reason: 'All basket positions verified closed — released to FLAT MODE',
          updatedAt: Date.now(),
        });
      }

      this.scheduleBroadcast();
      return true;
    }

    clearIdempotencyKey(idemKey);
    pos.status = 'OPEN';
    upsertPosition(pos);
    return false;
  }

  startAutonomous(): void {
    this.emergencyReason = null;
    this.autonomousRunning = true;
    this.newEntriesPaused = false;
    setKv('autonomous_running', true);
    setKv('new_entries_paused', false);
    const hasOpen = getOpenPositions(this.strategyId).length > 0;
    if (!hasOpen) {
      this.resetMarketStudyWindow('Operator started autonomous engine');
      // Quantum instant-activation when feed & candles are already warm
      if (this.marketData.getCandles('M1').length >= 10 && this.marketData.getLatestTick()) {
        this.studyTicksAnalyzed = 2;
      }
    }
    this.transitionTo(
      hasOpen ? 'BASKET_PROFIT_MONITORING' : 'ANALYZING',
      hasOpen
        ? `Operator started engine — resuming monitoring (${this.riskConfig.tradingFrequency})`
        : `Operator started engine — Quantum scanner active`
    );
    const latest = this.marketData.getLatestTick();
    if (latest && !latest.stale && !hasOpen && !this.cycleBusy) {
      setTimeout(() => {
        if (!this.cycleBusy && this.autonomousRunning && !this.newEntriesPaused) {
          this.cycleBusy = true;
          this.runAutonomousCycle(latest)
            .catch(() => {})
            .finally(() => {
              this.cycleBusy = false;
              this.scheduleBroadcast();
            });
        }
      }, 25);
    }
  }

  pauseNewEntries(): void {
    this.newEntriesPaused = true;
    setKv('new_entries_paused', true);
    this.transitionTo('PAUSED', 'Operator paused new entries (basket & emergency protection remain active)');
  }

  resumeTrading(): void {
    this.emergencyReason = null;
    this.autonomousRunning = true;
    this.newEntriesPaused = false;
    setKv('autonomous_running', true);
    setKv('new_entries_paused', false);
    const hasOpen = getOpenPositions(this.strategyId).length > 0;
    if (!hasOpen) {
      this.resetMarketStudyWindow('Operator resumed autonomous engine');
      if (this.marketData.getCandles('M1').length >= 10 && this.marketData.getLatestTick()) {
        this.studyTicksAnalyzed = 2;
      }
    }
    this.transitionTo(
      hasOpen ? 'BASKET_PROFIT_MONITORING' : 'ANALYZING',
      hasOpen
        ? `Operator resumed trading (${this.riskConfig.tradingFrequency})`
        : `Operator resumed engine — Quantum scanner active`
    );
    const latest = this.marketData.getLatestTick();
    if (latest && !latest.stale && !hasOpen && !this.cycleBusy) {
      setTimeout(() => {
        if (!this.cycleBusy && this.autonomousRunning && !this.newEntriesPaused) {
          this.cycleBusy = true;
          this.runAutonomousCycle(latest)
            .catch(() => {})
            .finally(() => {
              this.cycleBusy = false;
              this.scheduleBroadcast();
            });
        }
      }, 25);
    }
  }

  async emergencyStop(): Promise<void> {
    this.autonomousRunning = false;
    this.newEntriesPaused = true;
    this.emergencyReason = 'Operator triggered EMERGENCY STOP';
    setKv('autonomous_running', false);
    setKv('new_entries_paused', true);
    this.transitionTo('EMERGENCY_STOP', 'Operator triggered EMERGENCY STOP — halting & flattening');
    const open = getOpenPositions(this.strategyId);
    if (open.length > 0) {
      await this.closeAllStrategyPositions('Operator EMERGENCY STOP flatten');
      if (getOpenPositions(this.strategyId).length === 0) {
        this.transitionTo('EMERGENCY_STOP', 'Emergency flatten completed');
      }
    }
    this.scheduleBroadcast();
  }

  async closeAllStrategyPositions(
    reason = 'Operator requested Close All Strategy Positions'
  ): Promise<{ closed: number; remaining: number }> {
    const open = getOpenPositions(this.strategyId);
    if (open.length === 0) return { closed: 0, remaining: 0 };
    const basket = this.basketManager.ensureOpenBasket(open);
    if (!basket) return { closed: 0, remaining: 0 };

    const res = await this.closeBasketAndVerifyRelease(
      basket,
      reason,
      this.state === 'EMERGENCY_STOP'
    );
    return { closed: res.closedCount, remaining: res.remainingCount };
  }

  updateRiskConfig(patch: Partial<RiskConfig>): RiskConfig {
    const merged: RiskConfig = {
      ...this.riskConfig,
      ...patch,
      allowMixedDirectionBasket: false, // Mandatory Strict Single-Direction Basket Trading
    };
    if (patch.tradingFrequency && patch.minSignalConfidence === undefined) {
      merged.minSignalConfidence =
        patch.tradingFrequency === 'AGGRESSIVE'
          ? 54
          : patch.tradingFrequency === 'ACTIVE'
          ? 62
          : 72;
    }
    this.riskConfig = merged;
    this.sandboxBroker.setCommissionPerLot(merged.commissionPerLotRoundTurn);
    setKv('risk_config', merged);
    this.refreshDynamicLotPreview();
    appendAuditLog(
      'INFO',
      'RISK_CONFIG',
      `Updated strategy config (freq=${merged.tradingFrequency}, singleDir=STRICT, dynamicLots=${merged.dynamicLotSizing}, closeAboveZero=${merged.closeOnAnyProfit}, dynamicPlSl=${merged.dynamicBasketPlSl}, TP=$${merged.basketTakeProfitUsd}, SL=$${merged.basketMaxLossUsd})`
    );
    this.scheduleBroadcast();
    return merged;
  }

  async switchMode(targetMode: TradingMode): Promise<void> {
    await this.selectBrokerAdapter(targetMode);
    this.mode = targetMode;
    setKv('trading_mode', targetMode);
    await this.reconcileOnStartup();
    appendAuditLog('WARN', 'MODE_SWITCH', `Switched broker adapter mode to ${targetMode}`);
    this.scheduleBroadcast();
  }

  unlockLiveTrading(unlocked: boolean): void {
    this.liveTradingUnlocked = unlocked;
    setKv('live_trading_unlocked', unlocked);
    appendAuditLog(
      'WARN',
      'LIVE_GATE',
      unlocked ? 'Operator unlocked LIVE execution gate' : 'Operator locked LIVE execution gate'
    );
    this.scheduleBroadcast();
  }

  async runExnessDiagnostics(): Promise<ExnessDiagnosticReport> {
    this.exnessDiagnostics = await probeExnessRestApi();
    setKv('exness_diagnostics', this.exnessDiagnostics);
    this.scheduleBroadcast();
    return this.exnessDiagnostics;
  }

  private computePerformanceMetrics(account: AccountSnapshot): PerformanceMetrics {
    const closed = getClosedPositions(500);
    const now = Date.now();
    const dayAgo = now - 86_400_000;
    const weekAgo = now - 7 * 86_400_000;
    const monthAgo = now - 30 * 86_400_000;

    let dailyProfit = 0;
    let weeklyProfit = 0;
    let monthlyProfit = 0;
    let totalRealizedProfit = 0;
    let wins = 0;
    let losses = 0;
    let sumWins = 0;
    let sumLosses = 0;
    let totalCosts = 0;

    let runningPeak = 0;
    let cumProfit = 0;
    let maxDdUsd = 0;

    const chrono = [...closed].reverse();
    for (const p of chrono) {
      const rp = p.realizedProfit ?? 0;
      totalRealizedProfit += rp;
      totalCosts += p.commission + Math.abs(p.swap < 0 ? p.swap : 0);
      if (rp >= 0) {
        wins += 1;
        sumWins += rp;
      } else {
        losses += 1;
        sumLosses += rp;
      }
      if ((p.closedAt || 0) >= dayAgo) dailyProfit += rp;
      if ((p.closedAt || 0) >= weekAgo) weeklyProfit += rp;
      if ((p.closedAt || 0) >= monthAgo) monthlyProfit += rp;

      cumProfit += rp;
      if (cumProfit > runningPeak) runningPeak = cumProfit;
      const dd = runningPeak - cumProfit;
      if (dd > maxDdUsd) maxDdUsd = dd;
    }

    const totalTrades = wins + losses;
    const dailyDrawdownPct =
      this.dailyStartEquity > 0
        ? Math.max(0, ((this.dailyStartEquity - account.equity) / this.dailyStartEquity) * 100)
        : 0;

    return {
      dailyProfit: Number(dailyProfit.toFixed(2)),
      weeklyProfit: Number(weeklyProfit.toFixed(2)),
      monthlyProfit: Number(monthlyProfit.toFixed(2)),
      totalRealizedProfit: Number(totalRealizedProfit.toFixed(2)),
      totalTrades,
      winningTrades: wins,
      losingTrades: losses,
      winRatePct: totalTrades > 0 ? Number(((wins / totalTrades) * 100).toFixed(1)) : 0,
      avgWinningTrade: wins > 0 ? Number((sumWins / wins).toFixed(2)) : 0,
      avgLosingTrade: losses > 0 ? Number((sumLosses / losses).toFixed(2)) : 0,
      maxDrawdownUsd: Number(maxDdUsd.toFixed(2)),
      maxDrawdownPct:
        this.dailyStartEquity > 0 ? Number(((maxDdUsd / this.dailyStartEquity) * 100).toFixed(2)) : 0,
      totalTradingCosts: Number(totalCosts.toFixed(2)),
      dailyStartEquity: this.dailyStartEquity,
      dailyDrawdownPct: Number(dailyDrawdownPct.toFixed(2)),
      dailyDrawdownBreached:
        this.riskConfig.enforceDailyLimits === true && this.riskConfig.maxDailyDrawdownPct > 0
          ? dailyDrawdownPct >= this.riskConfig.maxDailyDrawdownPct
          : false,
    };
  }

  private computeNeverIdleStatus(
    openPositions: PositionRecord[],
    _account: AccountSnapshot
  ): NeverIdleEngineStatus {
    const feed = this.marketData.getStatus();
    const brokerConnected =
      this.mode === 'DEMO_SANDBOX'
        ? true
        : this.activeBroker.isConnectionHealthy
        ? this.activeBroker.isConnectionHealthy()
        : true;
    const apiConnection: 'CONNECTED' | 'DISCONNECTED' =
      brokerConnected && feed.connected ? 'CONNECTED' : 'DISCONNECTED';

    const countTarget = this.riskConfig.simultaneousOrdersCount || 5;
    const countText =
      openPositions.length > 0
        ? `${openPositions.length} / ${countTarget} Positions (${this.directionLock.activeDirection})`
        : `0 / ${countTarget} (FLAT - Scanning)`;

    let nextOpportunity: NeverIdleEngineStatus['nextOpportunity'] = 'SCANNING';
    if (this.state === 'EXECUTING') {
      nextOpportunity = 'EXECUTING';
    } else if (openPositions.length > 0 || this.basketCloseInProgress) {
      nextOpportunity = 'MANAGING_BASKET';
    } else if (this.newEntriesPaused || this.state === 'EMERGENCY_STOP' || apiConnection === 'DISCONNECTED') {
      nextOpportunity = 'SAFETY_PAUSED';
    } else {
      nextOpportunity = 'SCANNING';
    }

    let basketStatus: NeverIdleEngineStatus['basketStatus'] = 'CLOSED';
    if (this.basketCloseInProgress || this.state === 'BASKET_CLOSING' || this.state === 'VERIFYING_CLOSURES') {
      basketStatus = 'CLOSING';
    } else if (openPositions.length > 0) {
      basketStatus = 'ACTIVE';
    } else {
      basketStatus = 'CLOSED';
    }

    const safetyReason =
      apiConnection === 'DISCONNECTED'
        ? 'Broker connection disconnected'
        : this.emergencyReason ||
          (this.newEntriesPaused ? 'Safety threshold active' : null);

    const tradingPermission: NeverIdleEngineStatus['tradingPermission'] =
      apiConnection === 'CONNECTED' &&
      !this.newEntriesPaused &&
      this.autonomousRunning &&
      (this.mode === 'DEMO_SANDBOX' || _account.isDemo || this.liveTradingUnlocked)
        ? 'ENABLED'
        : 'SAFETY_PAUSED';

    const studyRemaining = openPositions.length === 0 ? this.getStudyCooldownRemainingSec() : 0;
    const studyStatus: NeverIdleEngineStatus['studyStatus'] =
      openPositions.length > 0
        ? 'IN_BASKET'
        : !this.autonomousRunning || this.newEntriesPaused || this.state === 'EMERGENCY_STOP'
        ? 'PAUSED'
        : studyRemaining > 0
        ? 'STUDYING'
        : 'READY';

    return {
      engine: this.autonomousRunning ? 'ALWAYS ON' : 'STOPPED',
      marketMonitoring: feed.connected ? 'ACTIVE' : 'DISCONNECTED',
      signalEngine: feed.connected && this.latestSignal ? 'ACTIVE' : 'PAUSED',
      currentDirection: this.directionLock.activeDirection,
      openPositionsCountText: countText,
      nextOpportunity,
      basketStatus,
      apiConnection,
      tradingPermission,
      safetyReason,
      activeSetupType: this.latestSignal?.setupType || null,
      studyCooldownRemainingSec: studyRemaining,
      studyStatus,
      priceStructureSummary: this.buildPriceStructureSummary(),
      trendState: this.marketStructureCache?.trendAcceptance?.currentState ?? 'RANGE',
      trendHoldActive: Boolean(this.marketStructureCache?.trendAcceptance?.trendHoldActive),
      structuralInvalidationLevel:
        this.marketStructureCache?.trendAcceptance?.structuralInvalidationLevel ?? null,
      volatilityStatus:
        this.volatilityStatusCache.activeNewsEvents.length > 0
          ? 'HIGH_IMPACT_NEWS'
          : this.volatilityStatusCache.inAbnormalVolatility
          ? 'ABNORMAL_VOLATILITY'
          : 'NORMAL',
    };
  }

  getSnapshot(): EngineSnapshot {
    const account: AccountSnapshot = this.accountCache || {
      accountId: process.env.EXNESS_ACCOUNT_ID || '11001308369',
      broker: 'Exness',
      server: process.env.EXNESS_API_URL || 'api.exness.com',
      adapterName: this.activeBroker.name,
      currency: 'USD',
      balance: 0,
      equity: 0,
      freeMargin: 0,
      usedMargin: 0,
      marginLevel: 0,
      leverage: 2000,
      isDemo: true,
      connected: false,
      lastSyncedAt: Date.now(),
    };

    const openPositions = getOpenPositions(this.strategyId);
    const activeBasket = getActiveBasket(this.strategyId);

    return {
      strategyId: this.strategyId,
      workerId: this.workerId,
      mode: this.mode,
      liveTradingUnlocked: this.liveTradingUnlocked,
      autonomousRunning: this.autonomousRunning,
      newEntriesPaused: this.newEntriesPaused,
      state: this.state,
      activeDirection: this.directionLock.activeDirection,
      directionLockStatus: this.directionLock.locked ? 'LOCKED' : 'UNLOCKED',
      directionLockBasketId: this.directionLock.basketId,
      directionLockReason: this.directionLock.reason,
      basketClosureStatus: this.basketClosureStatus,
      emergencyReason: this.emergencyReason,
      lastExecutionEvent: this.lastExecutionEvent,
      account,
      instrument: this.instrumentCache || {
        symbol: 'XAUUSD',
        description: 'Gold vs US Dollar',
        digits: 3,
        tickSize: 0.001,
        contractSize: 100,
        volumeMin: 0.01,
        volumeMax: 100,
        volumeStep: 0.01,
        commissionPerLotRoundTurn: this.riskConfig.commissionPerLotRoundTurn,
        swapLongPerLot: -18.4,
        swapShortPerLot: 8.2,
        stopsLevelPoints: 20,
      },
      tick: this.marketData.getLatestTick(),
      candles: this.marketData.getAllCandles(),
      indicators: { ...this.indicatorsCache },
      latestSignal: this.latestSignal,
      lotSizing: this.latestLotSizing,
      openPositions,
      recentClosedPositions: getClosedPositions(30),
      activeBasket,
      recentBaskets: getRecentBaskets(15),
      executionCounters: {
        totalOpenPositions: openPositions.length,
        activeBuyPositions: openPositions.filter((p) => p.direction === 'BUY').length,
        activeSellPositions: openPositions.filter((p) => p.direction === 'SELL').length,
        pendingExecutionRequests: openPositions.filter((p) => p.status === 'PENDING').length,
        successfullyClosedPositions: getClosedPositionsCount(),
        failedExecutions: getFailedPositionsCount(),
      },
      performance: this.computePerformanceMetrics(account),
      riskConfig: this.riskConfig,
      stateTransitions: getRecentStateTransitions(30),
      auditLogs: getRecentAuditLogs(60),
      exnessDiagnostics: this.exnessDiagnostics,
      verificationTests: getVerificationResults(),
      capitalGrowth: this.getCapitalGrowthTarget(),
      executionConfirmationCount:
        openPositions.length > 0
          ? `${openPositions.length} / ${this.riskConfig.simultaneousOrdersCount || 5} confirmed`
          : `0 / ${this.riskConfig.simultaneousOrdersCount || 5} (FLAT)`,
      neverIdleStatus: this.computeNeverIdleStatus(openPositions, account),
      marketStructure: this.marketStructureCache,
      trendAcceptance: this.marketStructureCache?.trendAcceptance ?? null,
      volatilityStatus: this.volatilityStatusCache,
      marketFeatures: this.marketFeaturesCache,
      decisionEngineOutput: this.decisionCache,
      executionGateResult: this.executionGateCache,
      signalHistory: this.signalHistory.slice(0, 30),
      executionMetrics: this.computeExecutionMetrics(this.computePerformanceMetrics(account)),
      marketFeedStatus: this.marketData.getStatus(),
    };
  }

  private computeExecutionMetrics(perf: PerformanceMetrics): ExecutionMetricsSummary {
    const grossWins = Math.abs(perf.winningTrades * perf.avgWinningTrade);
    const grossLosses = Math.abs(perf.losingTrades * perf.avgLosingTrade);
    const profitFactor =
      grossLosses > 0 ? Number((grossWins / grossLosses).toFixed(2)) : grossWins > 0 ? 99.9 : 0;
    const falseEntryRatePct =
      perf.totalTrades > 0 ? Number(((perf.losingTrades / perf.totalTrades) * 100).toFixed(1)) : 0;
    const rejectedSignalRatePct =
      this.totalEvaluatedSignals > 0
        ? Number(((this.totalRejectedSignals / this.totalEvaluatedSignals) * 100).toFixed(1))
        : 0;
    const avgSlippagePoints =
      this.slippagePointsSamples.length > 0
        ? Number(
            (
              this.slippagePointsSamples.reduce((a, b) => a + b, 0) /
              this.slippagePointsSamples.length
            ).toFixed(1)
          )
        : 0;
    const avgExecutionLatencyMs =
      this.executionLatencySamples.length > 0
        ? Math.round(
            this.executionLatencySamples.reduce((a, b) => a + b, 0) /
              this.executionLatencySamples.length
          )
        : 0;

    return {
      winRatePct: perf.winRatePct,
      avgWinUsd: Math.abs(perf.avgWinningTrade),
      avgLossUsd: Math.abs(perf.avgLosingTrade),
      maxDrawdownUsd: perf.maxDrawdownUsd,
      profitFactor,
      falseEntryRatePct,
      rejectedSignalRatePct,
      avgSlippagePoints,
      avgExecutionLatencyMs,
      totalEvaluatedSignals: this.totalEvaluatedSignals,
      totalRejectedSignals: this.totalRejectedSignals,
      totalExecutedTrades: perf.totalTrades,
    };
  }

  public async startOverTrading(): Promise<{
    success: boolean;
    dailyStartEquity: number;
    message: string;
  }> {
    const today = new Date().toISOString().slice(0, 10);
    try {
      this.accountCache = await this.activeBroker.getAccountInfo();
    } catch {
      // ignore
    }
    const currentEq = this.accountCache?.equity && this.accountCache.equity > 0
      ? this.accountCache.equity
      : this.accountCache?.balance && this.accountCache.balance > 0
      ? this.accountCache.balance
      : 500;

    this.dailyStartDate = today;
    this.dailyStartEquity = Number(currentEq.toFixed(2));
    resetDailyEquityAnchor(this.dailyStartEquity);

    this.emergencyReason = null;
    this.newEntriesPaused = false;
    setKv('new_entries_paused', false);
    this.autonomousRunning = true;
    setKv('autonomous_running', true);

    this.studyWindowStartedAt = Date.now();
    this.studyTicksAnalyzed = this.marketData.getCandles('M1').length >= 10 ? 2 : 0;

    appendAuditLog(
      'INFO',
      'USER_CONTROL',
      `User initiated 'Start Over Trading'. Reset daily baseline equity anchor to $${this.dailyStartEquity.toFixed(2)}, cleared emergency pause, resumed Quantum execution.`
    );

    this.scheduleBroadcast(true);
    setTimeout(() => {
      const tick = this.marketData.getLatestTick();
      if (tick && !this.cycleBusy) {
        this.cycleBusy = true;
        this.runAutonomousCycle(tick)
          .catch(() => {})
          .finally(() => {
            this.cycleBusy = false;
            this.scheduleBroadcast();
          });
      }
    }, 25);

    return {
      success: true,
      dailyStartEquity: this.dailyStartEquity,
      message: `Trading restarted. Daily baseline re-anchored at $${this.dailyStartEquity.toFixed(2)}. Quantum autonomous scanning active.`,
    };
  }

  public stopTrading(): { success: boolean; message: string } {
    this.autonomousRunning = false;
    this.newEntriesPaused = true;
    setKv('autonomous_running', false);
    setKv('new_entries_paused', true);

    appendAuditLog(
      'WARN',
      'USER_CONTROL',
      `User clicked 'Stop Trading'. Paused autonomous order execution. Positions remain monitored.`
    );
    this.scheduleBroadcast(true);
    return {
      success: true,
      message: 'Trading stopped. Autonomous entry generation is paused.',
    };
  }

  public restartTrading(): { success: boolean; message: string } {
    this.autonomousRunning = true;
    this.newEntriesPaused = false;
    setKv('autonomous_running', true);
    setKv('new_entries_paused', false);
    this.studyWindowStartedAt = Date.now();
    this.studyTicksAnalyzed = this.marketData.getCandles('M1').length >= 10 ? 2 : 0;

    appendAuditLog(
      'INFO',
      'USER_CONTROL',
      `User clicked 'Restart Trading'. Resumed Quantum autonomous entry generation.`
    );
    this.scheduleBroadcast(true);
    setTimeout(() => {
      const tick = this.marketData.getLatestTick();
      if (tick && !this.cycleBusy) {
        this.cycleBusy = true;
        this.runAutonomousCycle(tick)
          .catch(() => {})
          .finally(() => {
            this.cycleBusy = false;
            this.scheduleBroadcast();
          });
      }
    }, 25);
    return {
      success: true,
      message: 'Trading resumed. Quantum autonomous scanning active.',
    };
  }

  private scheduleBroadcast(immediate = false): void {
    if (immediate) {
      if (this.broadcastTimer) {
        clearTimeout(this.broadcastTimer);
        this.broadcastTimer = null;
      }
      this.emit('snapshot', this.getSnapshot());
      return;
    }
    if (this.broadcastTimer) return;
    this.broadcastTimer = setTimeout(() => {
      this.broadcastTimer = null;
      this.emit('snapshot', this.getSnapshot());
    }, 25);
  }
}
