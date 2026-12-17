export type EngineState =
  | 'INITIALIZING'
  | 'CONNECTING'
  | 'SYNCHRONIZING'
  | 'MONITORING'
  | 'ANALYZING'
  | 'ENTRY_VALIDATED'
  | 'EXECUTING'
  | 'POSITION_MONITORING'
  | 'BASKET_PROFIT_MONITORING'
  | 'BASKET_CLOSING'
  | 'VERIFYING_CLOSURES'
  | 'RECOVERING'
  | 'PAUSED'
  | 'EMERGENCY_STOP';

export type RecoveryState =
  | 'RUNNING'
  | 'MARKET_CLOSED'
  | 'WAITING_FOR_MARKET_OPEN'
  | 'API_RATE_LIMITED'
  | 'WAITING_FOR_API_RECOVERY'
  | 'NEWS_RESTRICTED'
  | 'WAITING_FOR_NEWS_EXPIRATION'
  | 'CONNECTION_LOST'
  | 'RECONNECTING'
  | 'SYNCHRONIZING'
  | 'RECOVERING'
  | 'RESUMING'
  | 'ERROR_RECOVERY';

export interface RecoveryTransitionEntry {
  id?: number;
  fromState: RecoveryState;
  toState: RecoveryState;
  reason: string;
  timestamp: number;
}

export interface RecoveryCheckpoint {
  desiredAutonomousRunning: boolean;
  lastMode: TradingMode;
  recoveryState: RecoveryState;
  cleanShutdown: boolean;
  lastHealthyAt: number;
  lastRecoveryAt: number | null;
  cooldownUntil: number | null;
  nextRetryAt: number | null;
  retryCount: number;
  consecutiveFailures: number;
  totalRecoveries: number;
  openPositionsCount: number;
  activeBasketId: string | null;
  lastError: string | null;
  updatedAt: number;
}

export interface RecoveryStatus {
  state: RecoveryState;
  previousState: RecoveryState | null;
  reason: string;
  desiredAutonomousRunning: boolean;
  cleanShutdownRecovered: boolean;
  marketOpen: boolean;
  marketCloseReason: string | null;
  nextMarketOpenAt: number | null;
  rateLimited: boolean;
  rateLimitCooldownUntil: number | null;
  rateLimitRetryAfterSec: number;
  restRateLimitPerMin: number | null;
  newsRestricted: boolean;
  newsRestrictionReason: string | null;
  newsExpiresAt: number | null;
  connectionLost: boolean;
  lastHealthyAt: number;
  lastRecoveryAt: number | null;
  nextRetryAt: number | null;
  retryCount: number;
  consecutiveFailures: number;
  totalRecoveries: number;
  backoffDelayMs: number;
  watchdogHealthy: boolean;
  offlineAutonomousReady: boolean;
  openPositionsProtectedCount: number;
  lastError: string | null;
  transitions: RecoveryTransitionEntry[];
  updatedAt: number;
}

export type NotificationCategory =
  | 'SYSTEM'
  | 'TRADE_OPENED'
  | 'BASKET_CLOSED'
  | 'RECOVERY'
  | 'RATE_LIMIT'
  | 'MARKET_SESSION'
  | 'NEWS_GUARD'
  | 'EMERGENCY';

export type NotificationSeverity = 'INFO' | 'SUCCESS' | 'WARN' | 'CRITICAL';

export interface NotificationEntry {
  id?: number;
  category: NotificationCategory;
  severity: NotificationSeverity;
  title: string;
  message: string;
  details?: string;
  profitUsd?: number | null;
  basketId?: string | null;
  offlineGenerated: boolean;
  timestamp: number;
}

export interface OfflineAutonomyStats {
  backendStartedAt: number;
  lastClientConnectedAt: number | null;
  connectedDashboardClients: number;
  tradesExecutedOffline: number;
  basketsClosedOffline: number;
  recoveriesOffline: number;
  offlineNetProfitUsd: number;
  autonomousUptimeSec: number;
}

export interface ReconnectSyncPayload {
  serverTime: number;
  offlineDurationMs: number;
  missedNotifications: NotificationEntry[];
  liveStatus: {
    state: EngineState;
    recoveryState: RecoveryState;
    autonomousRunning: boolean;
    newEntriesPaused: boolean;
    activeDirection: ActiveDirectionMode;
    openPositionsCount: number;
    balance: number;
    equity: number;
    activeBasketNetProfit: number;
    mode: TradingMode;
  };
  stats: OfflineAutonomyStats;
}

export type TradingMode = 'DEMO_SANDBOX' | 'EXNESS_API';

export type OrderDirection = 'BUY' | 'SELL';

export type ActiveDirectionMode = 'BUY' | 'SELL' | 'FLAT';

export type DirectionLockStatus = 'LOCKED' | 'UNLOCKED';

export interface DirectionLockState {
  activeDirection: ActiveDirectionMode;
  locked: boolean;
  basketId: string | null;
  reason: string | null;
  updatedAt: number;
}

export type PositionStatus =
  | 'PENDING'
  | 'OPEN'
  | 'MODIFYING'
  | 'CLOSING'
  | 'CLOSED'
  | 'FAILED';

export type BasketStatus =
  | 'OPEN'
  | 'CLOSING'
  | 'VERIFYING'
  | 'CLOSED'
  | 'RECOVERY_REQUIRED';

export type Timeframe = 'M1' | 'M3' | 'M5' | 'M10' | 'M15' | 'H1' | 'H4';

export type StructureStatus = 'CONFIRMED' | 'DEVELOPING';

export type MarketStructureEventType =
  | 'BOS_BULLISH'
  | 'BOS_BEARISH'
  | 'CHOCH_BULLISH'
  | 'CHOCH_BEARISH'
  | 'SWING_HIGH'
  | 'SWING_LOW'
  | 'LIQUIDITY_SWEEP_HIGH'
  | 'LIQUIDITY_SWEEP_LOW'
  | 'ENGULFING_BULLISH'
  | 'ENGULFING_BEARISH'
  | 'REJECTION_BULLISH'
  | 'REJECTION_BEARISH';

export interface MarketStructureEvent {
  id: string;
  type: MarketStructureEventType;
  label: string;
  direction: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  timeframe: Timeframe;
  timestamp: number;
  price: number;
  status: StructureStatus;
  description: string;
}

export interface PriceZone {
  id: string;
  kind: 'SUPPLY' | 'DEMAND' | 'ORDER_BLOCK_BULL' | 'ORDER_BLOCK_BEAR' | 'FVG_BULL' | 'FVG_BEAR' | 'LIQUIDITY_BSL' | 'LIQUIDITY_SSL';
  timeframe: Timeframe;
  timestamp: number;
  priceHigh: number;
  priceLow: number;
  midPrice: number;
  status: StructureStatus;
  mitigated: boolean;
  description: string;
}

export interface TimeframeStructure {
  timeframe: Timeframe;
  bias: 'BULLISH' | 'BEARISH' | 'RANGING';
  sequence: 'HH_HL' | 'LH_LL' | 'CONSOLIDATION';
  lastBos: MarketStructureEvent | null;
  lastChoch: MarketStructureEvent | null;
  lastSweep: MarketStructureEvent | null;
  lastCandlePattern: MarketStructureEvent | null;
  events: MarketStructureEvent[];
  zones: PriceZone[];
  supportLevels: number[];
  resistanceLevels: number[];
  lastSwingHigh: number | null;
  lastSwingLow: number | null;
  developingSwingHigh: number | null;
  developingSwingLow: number | null;
}

export type TrendState =
  | 'STRONG_BULLISH'
  | 'STRONG_BEARISH'
  | 'WEAK_BULLISH'
  | 'WEAK_BEARISH'
  | 'RANGE'
  | 'TREND_TRANSITION'
  | 'EMERGENCY_RISK';

export interface VolatilityNewsEvent {
  id: string;
  title: string;
  impact: 'HIGH' | 'MEDIUM';
  time: number;
  currency: string;
  actual?: string;
  forecast?: string;
  previous?: string;
  status: 'UPCOMING' | 'ACTIVE' | 'PASSED';
}

export interface VolatilityStatus {
  inAbnormalVolatility: boolean;
  spreadExpansionRatio: number;
  atrSurgeRatio: number;
  activeNewsEvents: VolatilityNewsEvent[];
  reason: string | null;
  cooldownRemainingSec: number;
  cooldownUntil?: number;
}

export interface TrendAcceptanceState {
  currentState: TrendState;
  primaryM15Trend: 'BULLISH' | 'BEARISH' | 'RANGING';
  m10m5Confirmation: 'BULLISH' | 'BEARISH' | 'MIXED' | 'NEUTRAL';
  m3Validation: 'BULLISH' | 'BEARISH' | 'WAIT';
  m1Trigger: 'BUY_READY' | 'SELL_READY' | 'SCANNING';
  structuralInvalidationLevel: number | null;
  swingStopPrice?: number | null;
  dynamicAtrTrailTarget?: number | null;
  reversalSeverity?: string;
  invalidationReason: string | null;
  lastConfirmedBos: string | null;
  lastConfirmedChoch: string | null;
  trendHoldActive: boolean;
  holdRationale: string;
  consecutiveOpposingBars: number;
  updatedAt: number;
}

export interface MultiTimeframeIntelligence {
  macroDirection: 'BULLISH' | 'BEARISH' | 'RANGING'; // M15
  structureConfirmation: 'BULLISH' | 'BEARISH' | 'MIXED' | 'NEUTRAL'; // M10 + M5
  setupConfirmation: 'BULLISH' | 'BEARISH' | 'WAIT'; // M3
  executionTrigger: 'BUY_READY' | 'SELL_READY' | 'SCANNING'; // M1
  overallBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  confluenceScore: number; // -100 (strong bear) to +100 (strong bull)
  summary: string;
  trendAcceptance?: TrendAcceptanceState | null;
  primaryH1Trend?: 'BULLISH' | 'BEARISH' | 'RANGING';
  macroH4Structure?: 'BULLISH' | 'BEARISH' | 'RANGING';
  entryConfirmationM5M15?: 'BULLISH' | 'BEARISH' | 'MIXED' | 'NEUTRAL';
  pullbackConfirmed?: boolean;
  breakoutConfirmed?: boolean;
  trendExhaustion?: boolean;
  antiChaseWarning?: string | null;
  perTimeframe: Record<Timeframe, TimeframeStructure | null>;
  recentAlerts: MarketStructureEvent[];
  activeZones: PriceZone[];
}

export interface InstrumentSpec {
  symbol: string;
  description: string;
  digits: number;
  tickSize: number;
  contractSize: number;
  volumeMin: number;
  volumeMax: number;
  volumeStep: number;
  commissionPerLotRoundTurn: number;
  swapLongPerLot: number;
  swapShortPerLot: number;
  stopsLevelPoints: number;
  marginPercent?: number;
  calcMode?: string;
  tradeMode?: string;
  execMode?: string;
}

export interface AccountSnapshot {
  accountId: string;
  broker: string;
  server: string;
  adapterName: string;
  currency: string;
  balance: number;
  equity: number;
  freeMargin: number;
  usedMargin: number;
  marginLevel: number;
  leverage: number;
  isDemo: boolean;
  connected: boolean;
  lastSyncedAt: number;
}

export interface MarketTick {
  symbol: string;
  bid: number;
  ask: number;
  mid: number;
  spread: number;
  spreadPoints: number;
  timestamp: number;
  source: string;
  latencyMs: number;
  stale: boolean;
}

export interface Candle {
  timeframe: Timeframe;
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  askOpen?: number;
  askHigh?: number;
  askLow?: number;
  askClose?: number;
}

export interface TimeframeIndicators {
  timeframe: Timeframe;
  ema9: number;
  ema21: number;
  ema50: number;
  ema200?: number;
  ema200Slope?: number;
  trendStrength?: number;
  isTrendAligned?: boolean;
  extendedMove?: boolean;
  momentumExhaustion?: boolean;
  rsi14: number;
  macd: number;
  macdSignal: number;
  macdHist: number;
  atr14: number;
  vwap: number;
  bbUpper: number;
  bbMiddle: number;
  bbLower: number;
  support: number;
  resistance: number;
  trend: 'BULLISH' | 'BEARISH' | 'RANGING';
  structure: 'HH_HL' | 'LH_LL' | 'CONSOLIDATION';
  volatilityRegime: 'LOW' | 'NORMAL' | 'HIGH' | 'EXTREME';
  momentumDelta: number;
  adx14: number;
  emaSlope: number;
  bbWidthPct: number;
}

export type TradingFrequency = 'SELECTIVE' | 'ACTIVE' | 'AGGRESSIVE';

export interface LotSizingBreakdown {
  capitalBasedSize: number;
  riskBasedSize: number;
  availableMarginLimit: number;
  brokerVolumeLimit: number;
  finalLotSize: number;
  responsiveCapital: number;
  allocatedCapitalUsd: number;
  remainingRiskBudgetUsd: number;
  projectedMarginUtilPct: number;
  currentBasketExposureLots: number;
  maxBasketExposureLots: number;
  rejectedReason?: string;
  referenceCapitalUsd: number;
  referenceLotSize: number;
  simultaneousOrdersCount: number;
  lotPerOrder: number;
  totalBasketVolume: number;
  estimatedMarginRequiredUsd: number;
  actualAvailableMarginUsd: number;
  safeToExecuteBatch: boolean;
  effectiveOrdersCount?: number;
  configuredOrdersCount?: number;
  minimumOrderMarginUsd?: number;
  adaptiveMinLotFloorApplied?: boolean;
}

export interface TradeSignal {
  id: string;
  timestamp: number;
  direction: OrderDirection | 'HOLD';
  setupType:
    | 'TREND_CONTINUATION'
    | 'MOMENTUM_SCALP'
    | 'PULLBACK_ENTRY'
    | 'BREAKOUT_CONFIRMATION'
    | 'REVERSAL_DETECTION'
    | 'LIQUIDITY_SWEEP'
    | 'NO_SETUP';
  confidence: number;
  buyConfidence: number;
  sellConfidence: number;
  buySetupType: string;
  sellSetupType: string;
  signalFingerprint: string;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  spreadOk: boolean;
  volatilityOk: boolean;
  riskOk: boolean;
  rulesPassed: string[];
  rulesFailed: string[];
  reason: string;
}

export interface PositionRecord {
  executionId: string;
  strategyId: string;
  basketId: string;
  brokerOrderId: string;
  brokerDealId: string;
  symbol: string;
  direction: OrderDirection;
  volume: number;
  entryPrice: number;
  currentPrice: number;
  stopLoss: number;
  takeProfit: number;
  floatingProfit: number;
  swap: number;
  commission: number;
  estimatedExitCost: number;
  netProfit: number;
  entryTimestamp: number;
  status: PositionStatus;
  setupType: string;
  closeReason?: string;
  closedAt?: number;
  realizedProfit?: number;
}

export interface BasketRecord {
  basketId: string;
  strategyId: string;
  direction?: ActiveDirectionMode;
  status: BasketStatus;
  openedAt: number;
  closedAt?: number;
  positionCount: number;
  buyCount: number;
  sellCount: number;
  floatingProfit: number;
  totalSwap: number;
  totalCommission: number;
  estimatedExitCosts: number;
  netProfit: number;
  peakProfit: number;
  trailingActive: boolean;
  trailingStopLevel: number | null;
  realizedProfit: number | null;
  closureReason?: string;
  effectiveTakeProfitUsd?: number;
  effectiveStopLossUsd?: number;
  tradeAdjustmentNote?: string;
  breakevenActive?: boolean;
  breakevenFloorUsd?: number | null;
  profitLockStep?: number;
  profitLockStepLabel?: string;
  trendStateAtEntry?: TrendState;
  structuralInvalidationPrice?: number | null;
  trailingAtrDistance?: number | null;
  holdTrendActive?: boolean;
  lastManagementAction?: string;
  totalVolume?: number;
  minimumProfitTargetUsd?: number;
  closingStatus?: string;
  trendExitStage?: string;
  swingStopPrice?: number | null;
  atrTargetPrice?: number | null;
  highestFavorableExcursionUsd?: number;
  maximumAdverseExcursionUsd?: number;
}

export interface RiskConfig {
  tradingFrequency: TradingFrequency;
  dynamicLotSizing: boolean;
  capitalAllocationPct: number;
  riskPerTradePct: number;
  maxRiskPerBasketPct: number;
  maxAggregateRiskPct: number;
  maxBasketExposureLots: number;
  maxSimultaneousPositions: number;
  maxDailyDrawdownPct: number;
  maxSpreadPoints: number;
  maxSlippagePoints: number;
  maxMarginUtilizationPct: number;
  mandatoryStopLoss: boolean;
  useIndividualPositionSlTp: boolean;
  allowMixedDirectionBasket: boolean;
  emergencyFeedStaleSec: number;
  emergencyMarginFloorPct: number;
  basketTakeProfitUsd: number;
  basketMaxLossUsd: number;
  basketTrailingActivationUsd: number;
  basketTrailingDistanceUsd: number;
  minProfitBeforeCloseUsd: number;
  maxBasketDurationSec: number;
  enableBasketProfitClosing: boolean;
  enableBasketTrailing: boolean;
  enableBasketBreakeven: boolean;
  breakevenLockBufferUsd: number;
  closeOnAnyProfit: boolean;
  dynamicBasketPlSl: boolean;
  studyCooldownSec: number;
  baseLotSizeOverride: number;
  minSignalConfidence: number;
  commissionPerLotRoundTurn: number;
  simultaneousOrdersCount: number;
  referenceCapitalUsd: number;
  referenceLotSize: number;
  targetCapitalIncreasePct: number;
  enableTrendHold: boolean;
  holdThroughNormalPullbacks: boolean;
  invalidationBufferAtr: number;
  volatilityNewsGuard: boolean;
  maxSpreadExpansionMultiplier: number;
  atrSurgeMultiplier: number;
  neverCloseAtLoss: boolean;
  strictBasketProfitPer001LotUsd: number;
  enforceStrictBasketProfitRule: boolean;
  closeAtStrictMinTarget: boolean;
  enforceDailyLimits: boolean;
  trendCaptureMode?: boolean;
  targetAtrMultipleTp?: number;
  swingTrailAtrBuffer?: number;
  antiChaseMaxAtrStretch?: number;
  confirmedReversalExit?: boolean;
}

export interface CapitalGrowthTarget {
  initialAnchorBalance: number;
  targetBalance: number;
  currentBalance: number;
  currentGainUsd: number;
  currentGainPct: number;
  targetGainPct: number;
  achieved: boolean;
  achievedAt?: number;
}

export interface PerformanceMetrics {
  dailyProfit: number;
  weeklyProfit: number;
  monthlyProfit: number;
  totalRealizedProfit: number;
  totalTrades: number;
  winningTrades: number;
  losingTrades: number;
  winRatePct: number;
  avgWinningTrade: number;
  avgLosingTrade: number;
  maxDrawdownUsd: number;
  maxDrawdownPct: number;
  totalTradingCosts: number;
  dailyStartEquity: number;
  dailyDrawdownPct: number;
  dailyDrawdownBreached: boolean;
}

export interface ExecutionCounters {
  totalOpenPositions: number;
  activeBuyPositions: number;
  activeSellPositions: number;
  pendingExecutionRequests: number;
  successfullyClosedPositions: number;
  failedExecutions: number;
}

export interface StateTransitionEntry {
  id?: number;
  fromState: EngineState;
  toState: EngineState;
  reason: string;
  timestamp: number;
}

export interface AuditLogEntry {
  id?: number;
  timestamp: number;
  level: 'INFO' | 'WARN' | 'ERROR' | 'EXECUTION';
  category: string;
  message: string;
  details?: string;
}

export interface BrokerEndpointCheck {
  endpoint: string;
  method: string;
  statusCode: number | null;
  serverHeader: string | null;
  latencyMs: number;
  supported: boolean;
  note: string;
}

export interface ExnessDiagnosticReport {
  checkedAt: number;
  configuredAccountId: string;
  configuredApiUrl: string;
  accessPoint: string | null;
  hasApiToken: boolean;
  hasApiSecret: boolean;
  authenticated: boolean;
  rateLimited: boolean;
  retryAfterSec: number | null;
  clockOffsetMs: number;
  xauusdValidated: boolean;
  restRateLimitPerMin: number | null;
  summary: string;
  checks: BrokerEndpointCheck[];
}

export interface VerificationTestResult {
  testNumber: number;
  name: string;
  status: 'PENDING' | 'PASSED' | 'FAILED' | 'UNSUPPORTED';
  evidence: string;
  durationMs: number;
  executedAt: number;
}

export interface NeverIdleEngineStatus {
  engine: 'ALWAYS ON' | 'STOPPED';
  marketMonitoring: 'ACTIVE' | 'DISCONNECTED';
  signalEngine: 'ACTIVE' | 'EVALUATING' | 'PAUSED';
  currentDirection: 'BUY' | 'SELL' | 'FLAT';
  openPositionsCountText: string;
  nextOpportunity: 'SCANNING' | 'EXECUTING' | 'MANAGING_BASKET' | 'SAFETY_PAUSED';
  basketStatus: 'ACTIVE' | 'CLOSING' | 'CLOSED';
  apiConnection: 'CONNECTED' | 'DISCONNECTED';
  tradingPermission: 'ENABLED' | 'SAFETY_PAUSED';
  safetyReason?: string | null;
  activeSetupType?: string | null;
  studyCooldownRemainingSec?: number;
  studyStatus?: 'STUDYING' | 'READY' | 'IN_BASKET' | 'PAUSED';
  priceStructureSummary?: string | null;
  trendState?: TrendState;
  trendHoldActive?: boolean;
  structuralInvalidationLevel?: number | null;
  volatilityStatus?: 'NORMAL' | 'ABNORMAL_VOLATILITY' | 'HIGH_IMPACT_NEWS';
}

export type CandleClassification =
  | 'bullish_impulse'
  | 'bearish_impulse'
  | 'bullish_rejection'
  | 'bearish_rejection'
  | 'doji_indecision'
  | 'neutral';

export type TrendRegime = 'UPTREND' | 'DOWNTREND' | 'RANGE';

export type AccelerationCondition =
  | 'BULLISH_BUILDING'
  | 'BEARISH_BUILDING'
  | 'BULLISH_STALLING'
  | 'BEARISH_STALLING'
  | 'BULLISH_REVERSAL'
  | 'BEARISH_REVERSAL'
  | 'UNSTABLE'
  | 'NEUTRAL';

export type GateStatusLabel =
  | 'EXECUTION AUTHORIZED'
  | 'TREND CONFIRMED'
  | 'MOMENTUM CONFIRMED'
  | 'WAITING FOR TICK CONFIRMATION'
  | 'RANGE MARKET'
  | 'SPREAD TOO HIGH'
  | 'SIGNAL REJECTED';

export interface CandleFeatureDetail {
  classification: CandleClassification;
  timeframe: Timeframe;
  barTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  body: number;
  upperWick: number;
  lowerWick: number;
  range: number;
  bodyRatio: number;
  upperWickRatio: number;
  lowerWickRatio: number;
  completedBarUsed: boolean;
  zeroRangeHandled: boolean;
}

export interface TrendRegimeDetail {
  regime: TrendRegime;
  ema9: number;
  ema21: number;
  ema50: number;
  ema9SlopeAtr: number;
  ema21SlopeAtr: number;
  ema50SlopeAtr: number;
  emaSpreadAtr: number;
  confirmedBars: number;
  rationale: string;
}

export interface PriceVelocityDetail {
  shortTerm: number;
  mediumTerm: number;
  atrNormalized: number;
  direction: 'BULLISH' | 'BEARISH' | 'FLAT';
  strength: 'STRONG' | 'MODERATE' | 'WEAK' | 'NONE';
  elapsedSecShort: number;
  elapsedSecMed: number;
}

export interface PriceAccelerationDetail {
  value: number;
  smoothedValue: number;
  condition: AccelerationCondition;
  building: boolean;
  stalling: boolean;
  reversalRisk: 'BULLISH' | 'BEARISH' | 'NONE';
}

export interface TickMomentumDetail {
  tickVelocity: number;
  tickAcceleration: number;
  bullishTickRatio: number;
  bearishTickRatio: number;
  upwardTicks: number;
  downwardTicks: number;
  validDirectionalTicks: number;
  totalTicksInWindow: number;
  consecutiveUpTicks: number;
  consecutiveDownTicks: number;
  quoteUpdateFrequencyHz: number;
  spreadPoints: number;
  spreadExpansionRatio: number;
  dataFreshnessMs: number;
  windowSec: number;
  sufficientTicks: boolean;
  strongOpposingDirection: OrderDirection | null;
}

export interface SpreadHealthDetail {
  spreadPoints: number;
  maxSpreadPoints: number;
  baselineSpreadPoints: number;
  expansionRatio: number;
  healthy: boolean;
  reason: string;
}

export interface SignalAlignmentDetail {
  buyScore: number;
  sellScore: number;
  dominantDirection: OrderDirection | 'HOLD';
  authorizedByScore: boolean;
  rejectionReasons: string[];
  breakdown: {
    trendPoints: number;
    candlePoints: number;
    velocityPoints: number;
    accelerationPoints: number;
    tickPoints: number;
    spreadPoints: number;
  };
}

export interface MarketFeaturesSnapshot {
  symbol: string;
  timestamp: string;
  timestampMs: number;
  candle_type: CandleClassification;
  candle: CandleFeatureDetail;
  trend_regime: TrendRegime;
  trend_detail: TrendRegimeDetail;
  price_velocity: PriceVelocityDetail;
  price_acceleration: PriceAccelerationDetail;
  tick_momentum: TickMomentumDetail;
  spread_health: SpreadHealthDetail;
  volatility: {
    atr14: number;
    regime: 'LOW' | 'NORMAL' | 'HIGH' | 'EXTREME';
    atrSurgeRatio: number;
    inAbnormalVolatility: boolean;
    reason: string | null;
  };
  signal_alignment: SignalAlignmentDetail;
  data_quality: {
    fresh: boolean;
    stale: boolean;
    tickAgeMs: number;
    completedCandlesCount: number;
    validQuoteBuffer: number;
    issues: string[];
  };
}

export interface DecisionEngineOutput {
  id: string;
  action: OrderDirection | 'HOLD';
  confidence: number;
  explanation: string;
  entryConditions: string[];
  suggestedStopLoss: number;
  suggestedTakeProfit: number;
  issuedAt: number;
  expiresAt: number;
  source: 'GEMINI_INTERACTIONS' | 'DETERMINISTIC_SYNTHESIS';
  valid: boolean;
  validationErrors: string[];
}

export interface ExecutionGateResult {
  authorized: boolean;
  statusLabel: GateStatusLabel;
  direction: OrderDirection | 'HOLD';
  rejectionReasons: string[];
  passedChecks: string[];
  hardBlockTriggered: boolean;
  revalidatedAt: number;
}

export interface SignalHistoryRecord {
  id: string;
  timestamp: number;
  symbol: string;
  direction: OrderDirection | 'HOLD';
  setupType: string;
  candleType: CandleClassification;
  trendRegime: TrendRegime;
  velocityShort: number;
  accelerationCondition: AccelerationCondition;
  bullishTickRatio: number;
  bearishTickRatio: number;
  buyAlignment: number;
  sellAlignment: number;
  decisionAction: OrderDirection | 'HOLD';
  decisionConfidence: number;
  decisionSource: 'GEMINI_INTERACTIONS' | 'DETERMINISTIC_SYNTHESIS';
  gateAuthorized: boolean;
  statusLabel: GateStatusLabel;
  rejectionReasons: string[];
  executed: boolean;
}

export interface ExecutionMetricsSummary {
  winRatePct: number;
  avgWinUsd: number;
  avgLossUsd: number;
  maxDrawdownUsd: number;
  profitFactor: number;
  falseEntryRatePct: number;
  rejectedSignalRatePct: number;
  avgSlippagePoints: number;
  avgExecutionLatencyMs: number;
  totalEvaluatedSignals: number;
  totalRejectedSignals: number;
  totalExecutedTrades: number;
}

export type MarketLossClassification =
  | 'HEALTHY'
  | 'MINOR_NOISE'
  | 'TEMPORARY_PULLBACK'
  | 'STRUCTURAL_WEAKNESS'
  | 'CONFIRMED_REVERSAL'
  | 'DANGEROUS_VOLATILITY';

export type LossRecoveryActionType =
  | 'NONE'
  | 'HOLD_PULLBACK'
  | 'TIGHTEN_PROTECTION'
  | 'PARTIAL_RISK_REDUCTION'
  | 'DEFENSIVE_FULL_EXIT'
  | 'RISK_THROTTLE_PAUSE';

export type RecoveryVerificationOutcome =
  | 'PENDING'
  | 'IMPROVING'
  | 'STABILIZED'
  | 'ESCALATED_RISK';

export interface PositionLossTelemetry {
  executionId: string;
  symbol: string;
  direction: OrderDirection;
  volume: number;
  entryPrice: number;
  currentPrice: number;
  stopLoss: number;
  floatingProfit: number;
  netProfit: number;
  drawdownPctOfEquity: number;
  adverseAtrMultiple: number;
  heldSec: number;
  riskStatus: 'PROFITABLE' | 'MINOR_NOISE' | 'PULLBACK_HOLD' | 'AT_RISK' | 'CRITICAL';
}

export interface AdaptiveSetupMetric {
  setupType: string;
  totalTrades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  netProfitUsd: number;
  avgLossUsd: number;
  throttled: boolean;
}

export interface AdaptiveLearningProfile {
  sampleSize: number;
  recentWinRatePct: number;
  lossStreak: number;
  winStreak: number;
  profitFactor: number;
  avgMaeUsd: number;
  avgMfeUsd: number;
  lotScaleMultiplier: number;
  confidenceAdjustment: number;
  extraCooldownSec: number;
  riskRegimeLabel: 'OPTIMAL' | 'CAUTIOUS' | 'DEFENSIVE';
  blockedSetups: string[];
  setupMetrics: AdaptiveSetupMetric[];
  lastUpdatedAt: number;
  rationale: string;
}

export interface RecoveryActionVerification {
  id: string;
  action: LossRecoveryActionType;
  classification: MarketLossClassification;
  reason: string;
  triggerNetProfitUsd: number;
  triggerEquityUsd: number;
  triggerExposureLots: number;
  postActionNetProfitUsd: number | null;
  postActionEquityUsd: number | null;
  postActionExposureLots: number | null;
  outcome: RecoveryVerificationOutcome;
  verifiedAt: number | null;
  createdAt: number;
}

export interface TradingModeRecoveryProfile {
  modeLabel: string;
  pullbackAtrTolerance: number;
  partialTrimDrawdownPct: number;
  defensiveExitDrawdownPct: number;
  maxExposureScaleFactor: number;
  lossCooldownSec: number;
}

export interface IntelligentLossMonitorState {
  enabled: boolean;
  nonMartingaleEnforced: boolean;
  activeModeProfile: TradingModeRecoveryProfile;
  marketClassification: MarketLossClassification;
  recommendedAction: LossRecoveryActionType;
  actionReason: string;
  structureBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  pullbackConfidence: number;
  reversalConfidence: number;
  floatingDrawdownUsd: number;
  floatingDrawdownPct: number;
  worstLegLossUsd: number;
  worstLegExecutionId: string | null;
  spreadRiskScore: number;
  slippageRiskScore: number;
  lossPreventionBlocked: boolean;
  lossPreventionReasons: string[];
  lossCooldownRemainingSec: number;
  exposureReductionApplied: boolean;
  learningProfile: AdaptiveLearningProfile;
  openLegRisks: PositionLossTelemetry[];
  recentVerifications: RecoveryActionVerification[];
  updatedAt: number;
}

export interface EngineSnapshot {
  strategyId: string;
  workerId: string;
  mode: TradingMode;
  liveTradingUnlocked: boolean;
  autonomousRunning: boolean;
  newEntriesPaused: boolean;
  state: EngineState;
  activeDirection: ActiveDirectionMode;
  directionLockStatus: DirectionLockStatus;
  directionLockBasketId: string | null;
  directionLockReason: string | null;
  basketClosureStatus: string;
  emergencyReason: string | null;
  lastExecutionEvent: string | null;
  account: AccountSnapshot;
  instrument: InstrumentSpec;
  tick: MarketTick | null;
  candles: Record<Timeframe, Candle[]>;
  indicators: Record<Timeframe, TimeframeIndicators | null>;
  latestSignal: TradeSignal | null;
  lotSizing: LotSizingBreakdown | null;
  openPositions: PositionRecord[];
  recentClosedPositions: PositionRecord[];
  activeBasket: BasketRecord | null;
  recentBaskets: BasketRecord[];
  executionCounters: ExecutionCounters;
  performance: PerformanceMetrics;
  riskConfig: RiskConfig;
  stateTransitions: StateTransitionEntry[];
  auditLogs: AuditLogEntry[];
  exnessDiagnostics: ExnessDiagnosticReport | null;
  verificationTests: VerificationTestResult[];
  capitalGrowth: CapitalGrowthTarget;
  executionConfirmationCount: string;
  neverIdleStatus: NeverIdleEngineStatus;
  marketStructure: MultiTimeframeIntelligence | null;
  trendAcceptance: TrendAcceptanceState | null;
  volatilityStatus: VolatilityStatus;
  marketFeatures: MarketFeaturesSnapshot | null;
  decisionEngineOutput: DecisionEngineOutput | null;
  executionGateResult: ExecutionGateResult | null;
  signalHistory: SignalHistoryRecord[];
  executionMetrics: ExecutionMetricsSummary;
  marketFeedStatus: {
    connected: boolean;
    source: string;
    reconnectCount: number;
    lastTickAgeMs: number;
    lastUpdatedAt: number | null;
    resolvedSymbol: string;
    bidAskCandlesSupported: boolean;
    staleWarning: string | null;
  };
  recoveryStatus?: RecoveryStatus;
  notifications?: NotificationEntry[];
  offlineStats?: OfflineAutonomyStats;
  lossIntelligence?: IntelligentLossMonitorState;
}


