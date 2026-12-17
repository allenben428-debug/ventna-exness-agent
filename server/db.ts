import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AuditLogEntry,
  BasketRecord,
  Candle,
  EngineState,
  NotificationEntry,
  PositionRecord,
  RecoveryActionVerification,
  RecoveryState,
  RecoveryTransitionEntry,
  RecoveryVerificationOutcome,
  LossRecoveryActionType,
  MarketLossClassification,
  RiskConfig,
  StateTransitionEntry,
  Timeframe,
  TrendState,
  VerificationTestResult,
} from './types.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const DB_PATH = path.join(DATA_DIR, 'aurumdesk.db');

function openHealthyDb(): DatabaseSync {
  const tryOpen = (): DatabaseSync => {
    const conn = new DatabaseSync(DB_PATH);
    const check = conn.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined;
    if (check?.integrity_check !== 'ok') {
      conn.close();
      throw new Error(`SQLite integrity check failed: ${check?.integrity_check ?? 'unknown'}`);
    }
    return conn;
  };

  try {
    return tryOpen();
  } catch {
    for (const suffix of ['', '-shm', '-wal']) {
      const f = `${DB_PATH}${suffix}`;
      if (fs.existsSync(f)) {
        try {
          fs.unlinkSync(f);
        } catch {
          // ignore unlink error
        }
      }
    }
    return new DatabaseSync(DB_PATH);
  }
}

const db = openHealthyDb();

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = FULL;

  CREATE TABLE IF NOT EXISTS kv_store (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS worker_locks (
    strategy_id TEXT PRIMARY KEY,
    worker_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS positions (
    execution_id TEXT PRIMARY KEY,
    strategy_id TEXT NOT NULL,
    basket_id TEXT NOT NULL,
    broker_order_id TEXT NOT NULL,
    broker_deal_id TEXT NOT NULL,
    symbol TEXT NOT NULL,
    direction TEXT NOT NULL,
    volume REAL NOT NULL,
    entry_price REAL NOT NULL,
    current_price REAL NOT NULL,
    stop_loss REAL NOT NULL,
    take_profit REAL NOT NULL,
    floating_profit REAL NOT NULL,
    swap REAL NOT NULL,
    commission REAL NOT NULL,
    estimated_exit_cost REAL NOT NULL,
    net_profit REAL NOT NULL,
    entry_timestamp INTEGER NOT NULL,
    status TEXT NOT NULL,
    setup_type TEXT NOT NULL,
    close_reason TEXT,
    closed_at INTEGER,
    realized_profit REAL
  );

  CREATE INDEX IF NOT EXISTS idx_positions_status ON positions(status);
  CREATE INDEX IF NOT EXISTS idx_positions_basket ON positions(basket_id);

  CREATE TABLE IF NOT EXISTS baskets (
    basket_id TEXT PRIMARY KEY,
    strategy_id TEXT NOT NULL,
    status TEXT NOT NULL,
    opened_at INTEGER NOT NULL,
    closed_at INTEGER,
    position_count INTEGER NOT NULL,
    buy_count INTEGER NOT NULL,
    sell_count INTEGER NOT NULL,
    floating_profit REAL NOT NULL,
    total_swap REAL NOT NULL,
    total_commission REAL NOT NULL,
    estimated_exit_costs REAL NOT NULL,
    net_profit REAL NOT NULL,
    peak_profit REAL NOT NULL,
    trailing_active INTEGER NOT NULL,
    trailing_stop_level REAL,
    realized_profit REAL,
    closure_reason TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_baskets_status ON baskets(status);

  CREATE TABLE IF NOT EXISTS candles (
    timeframe TEXT NOT NULL,
    time INTEGER NOT NULL,
    open REAL NOT NULL,
    high REAL NOT NULL,
    low REAL NOT NULL,
    close REAL NOT NULL,
    volume REAL NOT NULL,
    PRIMARY KEY (timeframe, time)
  );

  CREATE TABLE IF NOT EXISTS state_transitions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    from_state TEXT NOT NULL,
    to_state TEXT NOT NULL,
    reason TEXT NOT NULL,
    timestamp INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS recovery_transitions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    from_state TEXT NOT NULL,
    to_state TEXT NOT NULL,
    reason TEXT NOT NULL,
    timestamp INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp INTEGER NOT NULL,
    level TEXT NOT NULL,
    category TEXT NOT NULL,
    message TEXT NOT NULL,
    details TEXT
  );

  CREATE TABLE IF NOT EXISTS idempotency_keys (
    idem_key TEXT PRIMARY KEY,
    action TEXT NOT NULL,
    status TEXT NOT NULL,
    result_json TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS verification_tests (
    test_number INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    status TEXT NOT NULL,
    evidence TEXT NOT NULL,
    duration_ms INTEGER NOT NULL,
    executed_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category TEXT NOT NULL,
    severity TEXT NOT NULL,
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    details TEXT,
    profit_usd REAL,
    basket_id TEXT,
    offline_generated INTEGER NOT NULL DEFAULT 0,
    timestamp INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_notifications_ts ON notifications(timestamp);

  CREATE TABLE IF NOT EXISTS recovery_verifications (
    id TEXT PRIMARY KEY,
    action TEXT NOT NULL,
    classification TEXT NOT NULL,
    reason TEXT NOT NULL,
    trigger_net_profit REAL NOT NULL,
    trigger_equity REAL NOT NULL,
    trigger_lots REAL NOT NULL,
    post_net_profit REAL,
    post_equity REAL,
    post_lots REAL,
    outcome TEXT NOT NULL,
    verified_at INTEGER,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_recovery_verifications_ts ON recovery_verifications(created_at);
`);

for (const ddl of [
  `ALTER TABLE baskets ADD COLUMN direction TEXT`,
  `ALTER TABLE baskets ADD COLUMN effective_take_profit_usd REAL`,
  `ALTER TABLE baskets ADD COLUMN effective_stop_loss_usd REAL`,
  `ALTER TABLE baskets ADD COLUMN trade_adjustment_note TEXT`,
  `ALTER TABLE baskets ADD COLUMN breakeven_active INTEGER`,
  `ALTER TABLE baskets ADD COLUMN breakeven_floor_usd REAL`,
  `ALTER TABLE baskets ADD COLUMN profit_lock_step INTEGER`,
  `ALTER TABLE baskets ADD COLUMN profit_lock_step_label TEXT`,
  `ALTER TABLE baskets ADD COLUMN trend_state_at_entry TEXT`,
  `ALTER TABLE baskets ADD COLUMN structural_invalidation_price REAL`,
  `ALTER TABLE baskets ADD COLUMN trailing_atr_distance REAL`,
  `ALTER TABLE baskets ADD COLUMN hold_trend_active INTEGER`,
  `ALTER TABLE baskets ADD COLUMN last_management_action TEXT`,
  `ALTER TABLE baskets ADD COLUMN total_volume REAL`,
  `ALTER TABLE baskets ADD COLUMN minimum_profit_target_usd REAL`,
  `ALTER TABLE baskets ADD COLUMN closing_status TEXT`,
  `ALTER TABLE candles ADD COLUMN ask_open REAL`,
  `ALTER TABLE candles ADD COLUMN ask_high REAL`,
  `ALTER TABLE candles ADD COLUMN ask_low REAL`,
  `ALTER TABLE candles ADD COLUMN ask_close REAL`,
]) {
  try {
    db.exec(ddl);
  } catch {
    // column already exists
  }
}

export const DEFAULT_RISK_CONFIG: RiskConfig = {
  tradingFrequency: 'AGGRESSIVE',
  dynamicLotSizing: true,
  capitalAllocationPct: 20,
  riskPerTradePct: 1.5,
  maxRiskPerBasketPct: 3.0,
  maxAggregateRiskPct: 3.0,
  maxBasketExposureLots: 5.0,
  maxSimultaneousPositions: 5,
  maxDailyDrawdownPct: 5.0,
  maxSpreadPoints: 250, // 0.250 USD on 3-digit Exness XAUUSD quotes
  maxSlippagePoints: 25,
  maxMarginUtilizationPct: 95,
  mandatoryStopLoss: false, // Primary exit is centralized Basket Manager; emergency guard protects account
  useIndividualPositionSlTp: false,
  allowMixedDirectionBasket: false, // Strict Single-Direction Basket Trading enforced
  emergencyFeedStaleSec: 20,
  emergencyMarginFloorPct: 150,
  basketTakeProfitUsd: 10.0,
  basketMaxLossUsd: 8.0,
  basketTrailingActivationUsd: 7.0,
  basketTrailingDistanceUsd: 2.0,
  minProfitBeforeCloseUsd: 0.01,
  maxBasketDurationSec: 1800,
  enableBasketProfitClosing: true,
  enableBasketTrailing: true,
  enableBasketBreakeven: true,
  breakevenLockBufferUsd: 0.50,
  closeOnAnyProfit: false,
  dynamicBasketPlSl: true,
  studyCooldownSec: 1,
  baseLotSizeOverride: 0,
  minSignalConfidence: 54,
  commissionPerLotRoundTurn: 7.0,
  simultaneousOrdersCount: 5,
  referenceCapitalUsd: 10.0,
  referenceLotSize: 0.01,
  targetCapitalIncreasePct: 100.0,
  enableTrendHold: true,
  holdThroughNormalPullbacks: true,
  invalidationBufferAtr: 0.75,
  volatilityNewsGuard: true,
  maxSpreadExpansionMultiplier: 2.5,
  atrSurgeMultiplier: 2.0,
  neverCloseAtLoss: true,
  strictBasketProfitPer001LotUsd: 0.50,
  enforceStrictBasketProfitRule: true,
  closeAtStrictMinTarget: true,
  enforceDailyLimits: false,
};

export function getKv<T>(key: string, fallback: T): T {
  const row = db.prepare('SELECT value FROM kv_store WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  if (!row) return fallback;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return fallback;
  }
}

export function setKv(key: string, value: unknown): void {
  db.prepare(
    `INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(key, JSON.stringify(value), Date.now());
}

export function acquireWorkerLock(strategyId: string, workerId: string, ttlMs = 15000): boolean {
  const now = Date.now();
  const expiresAt = now + ttlMs;
  const existing = db
    .prepare('SELECT worker_id, expires_at FROM worker_locks WHERE strategy_id = ?')
    .get(strategyId) as { worker_id: string; expires_at: number } | undefined;

  if (!existing || existing.worker_id === workerId || existing.expires_at < now) {
    db.prepare(
      `INSERT INTO worker_locks (strategy_id, worker_id, expires_at, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(strategy_id) DO UPDATE SET worker_id = excluded.worker_id, expires_at = excluded.expires_at, updated_at = excluded.updated_at`
    ).run(strategyId, workerId, expiresAt, now);
    return true;
  }
  return false;
}

export function releaseWorkerLock(strategyId: string, workerId: string): void {
  db.prepare('DELETE FROM worker_locks WHERE strategy_id = ? AND worker_id = ?').run(
    strategyId,
    workerId
  );
}

export function registerIdempotencyKey(
  idemKey: string,
  action: string
): { acquired: boolean; existingResult?: unknown } {
  const row = db
    .prepare('SELECT status, result_json FROM idempotency_keys WHERE idem_key = ?')
    .get(idemKey) as { status: string; result_json: string | null } | undefined;
  if (row) {
    return {
      acquired: false,
      existingResult: row.result_json ? JSON.parse(row.result_json) : null,
    };
  }
  db.prepare(
    'INSERT INTO idempotency_keys (idem_key, action, status, created_at) VALUES (?, ?, ?, ?)'
  ).run(idemKey, action, 'IN_PROGRESS', Date.now());
  return { acquired: true };
}

export function completeIdempotencyKey(
  idemKey: string,
  status: 'COMPLETED' | 'FAILED',
  result: unknown
): void {
  db.prepare('UPDATE idempotency_keys SET status = ?, result_json = ? WHERE idem_key = ?').run(
    status,
    JSON.stringify(result),
    idemKey
  );
}

export function clearIdempotencyKey(idemKey: string): void {
  db.prepare('DELETE FROM idempotency_keys WHERE idem_key = ?').run(idemKey);
}

export function upsertPosition(pos: PositionRecord): void {
  db.prepare(
    `INSERT INTO positions (
      execution_id, strategy_id, basket_id, broker_order_id, broker_deal_id,
      symbol, direction, volume, entry_price, current_price, stop_loss, take_profit,
      floating_profit, swap, commission, estimated_exit_cost, net_profit,
      entry_timestamp, status, setup_type, close_reason, closed_at, realized_profit
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(execution_id) DO UPDATE SET
      broker_order_id = excluded.broker_order_id,
      broker_deal_id = excluded.broker_deal_id,
      current_price = excluded.current_price,
      stop_loss = excluded.stop_loss,
      take_profit = excluded.take_profit,
      floating_profit = excluded.floating_profit,
      swap = excluded.swap,
      commission = excluded.commission,
      estimated_exit_cost = excluded.estimated_exit_cost,
      net_profit = excluded.net_profit,
      status = excluded.status,
      close_reason = excluded.close_reason,
      closed_at = excluded.closed_at,
      realized_profit = excluded.realized_profit`
  ).run(
    pos.executionId,
    pos.strategyId,
    pos.basketId,
    pos.brokerOrderId,
    pos.brokerDealId,
    pos.symbol,
    pos.direction,
    pos.volume,
    pos.entryPrice,
    pos.currentPrice,
    pos.stopLoss,
    pos.takeProfit,
    pos.floatingProfit,
    pos.swap,
    pos.commission,
    pos.estimatedExitCost,
    pos.netProfit,
    pos.entryTimestamp,
    pos.status,
    pos.setupType,
    pos.closeReason ?? null,
    pos.closedAt ?? null,
    pos.realizedProfit ?? null
  );
}

function mapPositionRow(row: Record<string, unknown>): PositionRecord {
  return {
    executionId: String(row.execution_id),
    strategyId: String(row.strategy_id),
    basketId: String(row.basket_id),
    brokerOrderId: String(row.broker_order_id),
    brokerDealId: String(row.broker_deal_id),
    symbol: String(row.symbol),
    direction: row.direction as 'BUY' | 'SELL',
    volume: Number(row.volume),
    entryPrice: Number(row.entry_price),
    currentPrice: Number(row.current_price),
    stopLoss: Number(row.stop_loss),
    takeProfit: Number(row.take_profit),
    floatingProfit: Number(row.floating_profit),
    swap: Number(row.swap),
    commission: Number(row.commission),
    estimatedExitCost: Number(row.estimated_exit_cost),
    netProfit: Number(row.net_profit),
    entryTimestamp: Number(row.entry_timestamp),
    status: row.status as PositionRecord['status'],
    setupType: String(row.setup_type),
    closeReason: row.close_reason ? String(row.close_reason) : undefined,
    closedAt: row.closed_at ? Number(row.closed_at) : undefined,
    realizedProfit: row.realized_profit !== null && row.realized_profit !== undefined ? Number(row.realized_profit) : undefined,
  };
}

export function getOpenPositions(strategyId?: string): PositionRecord[] {
  const sql = strategyId
    ? `SELECT * FROM positions WHERE strategy_id = ? AND status IN ('PENDING','OPEN','MODIFYING','CLOSING') ORDER BY entry_timestamp DESC`
    : `SELECT * FROM positions WHERE status IN ('PENDING','OPEN','MODIFYING','CLOSING') ORDER BY entry_timestamp DESC`;
  const rows = (strategyId ? db.prepare(sql).all(strategyId) : db.prepare(sql).all()) as Record<
    string,
    unknown
  >[];
  return rows.map(mapPositionRow);
}

export function getClosedPositions(limit = 100): PositionRecord[] {
  const rows = db
    .prepare(
      `SELECT * FROM positions WHERE status = 'CLOSED' ORDER BY closed_at DESC LIMIT ?`
    )
    .all(limit) as Record<string, unknown>[];
  return rows.map(mapPositionRow);
}

export function getFailedPositionsCount(): number {
  const row = db
    .prepare(`SELECT COUNT(*) AS cnt FROM positions WHERE status = 'FAILED'`)
    .get() as { cnt: number };
  return Number(row.cnt || 0);
}

export function getClosedPositionsCount(): number {
  const row = db
    .prepare(`SELECT COUNT(*) AS cnt FROM positions WHERE status = 'CLOSED'`)
    .get() as { cnt: number };
  return Number(row.cnt || 0);
}

export function upsertBasket(basket: BasketRecord): void {
  const dir =
    basket.direction ??
    (basket.buyCount > 0 && basket.sellCount === 0
      ? 'BUY'
      : basket.sellCount > 0 && basket.buyCount === 0
      ? 'SELL'
      : 'FLAT');
  db.prepare(
    `INSERT INTO baskets (
      basket_id, strategy_id, direction, status, opened_at, closed_at, position_count,
      buy_count, sell_count, floating_profit, total_swap, total_commission,
      estimated_exit_costs, net_profit, peak_profit, trailing_active,
      trailing_stop_level, realized_profit, closure_reason,
      effective_take_profit_usd, effective_stop_loss_usd, trade_adjustment_note,
      breakeven_active, breakeven_floor_usd, profit_lock_step, profit_lock_step_label,
      trend_state_at_entry, structural_invalidation_price, trailing_atr_distance,
      hold_trend_active, last_management_action, total_volume, minimum_profit_target_usd, closing_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(basket_id) DO UPDATE SET
      direction = excluded.direction,
      status = excluded.status,
      closed_at = excluded.closed_at,
      position_count = excluded.position_count,
      buy_count = excluded.buy_count,
      sell_count = excluded.sell_count,
      floating_profit = excluded.floating_profit,
      total_swap = excluded.total_swap,
      total_commission = excluded.total_commission,
      estimated_exit_costs = excluded.estimated_exit_costs,
      net_profit = excluded.net_profit,
      peak_profit = excluded.peak_profit,
      trailing_active = excluded.trailing_active,
      trailing_stop_level = excluded.trailing_stop_level,
      realized_profit = excluded.realized_profit,
      closure_reason = excluded.closure_reason,
      effective_take_profit_usd = excluded.effective_take_profit_usd,
      effective_stop_loss_usd = excluded.effective_stop_loss_usd,
      trade_adjustment_note = excluded.trade_adjustment_note,
      breakeven_active = excluded.breakeven_active,
      breakeven_floor_usd = excluded.breakeven_floor_usd,
      profit_lock_step = excluded.profit_lock_step,
      profit_lock_step_label = excluded.profit_lock_step_label,
      trend_state_at_entry = excluded.trend_state_at_entry,
      structural_invalidation_price = excluded.structural_invalidation_price,
      trailing_atr_distance = excluded.trailing_atr_distance,
      hold_trend_active = excluded.hold_trend_active,
      last_management_action = excluded.last_management_action,
      total_volume = excluded.total_volume,
      minimum_profit_target_usd = excluded.minimum_profit_target_usd,
      closing_status = excluded.closing_status`
  ).run(
    basket.basketId,
    basket.strategyId,
    dir,
    basket.status,
    basket.openedAt,
    basket.closedAt ?? null,
    basket.positionCount,
    basket.buyCount,
    basket.sellCount,
    basket.floatingProfit,
    basket.totalSwap,
    basket.totalCommission,
    basket.estimatedExitCosts,
    basket.netProfit,
    basket.peakProfit,
    basket.trailingActive ? 1 : 0,
    basket.trailingStopLevel ?? null,
    basket.realizedProfit ?? null,
    basket.closureReason ?? null,
    basket.effectiveTakeProfitUsd ?? null,
    basket.effectiveStopLossUsd ?? null,
    basket.tradeAdjustmentNote ?? null,
    basket.breakevenActive ? 1 : 0,
    basket.breakevenFloorUsd ?? null,
    basket.profitLockStep ?? 0,
    basket.profitLockStepLabel ?? null,
    basket.trendStateAtEntry ?? null,
    basket.structuralInvalidationPrice ?? null,
    basket.trailingAtrDistance ?? null,
    basket.holdTrendActive ? 1 : 0,
    basket.lastManagementAction ?? null,
    basket.totalVolume ?? null,
    basket.minimumProfitTargetUsd ?? null,
    basket.closingStatus ?? null
  );
}

export function resetDailyEquityAnchor(equity: number): void {
  const today = new Date().toISOString().slice(0, 10);
  setKv('daily_equity_anchor', { date: today, equity: Number(equity.toFixed(2)) });
}

function mapBasketRow(row: Record<string, unknown>): BasketRecord {
  const buyCount = Number(row.buy_count);
  const sellCount = Number(row.sell_count);
  const rawDir = row.direction ? String(row.direction) : '';
  const direction =
    rawDir === 'BUY' || rawDir === 'SELL' || rawDir === 'FLAT'
      ? rawDir
      : buyCount > 0 && sellCount === 0
      ? 'BUY'
      : sellCount > 0 && buyCount === 0
      ? 'SELL'
      : 'FLAT';
  return {
    basketId: String(row.basket_id),
    strategyId: String(row.strategy_id),
    direction,
    status: row.status as BasketRecord['status'],
    openedAt: Number(row.opened_at),
    closedAt: row.closed_at ? Number(row.closed_at) : undefined,
    positionCount: Number(row.position_count),
    buyCount,
    sellCount,
    floatingProfit: Number(row.floating_profit),
    totalSwap: Number(row.total_swap),
    totalCommission: Number(row.total_commission),
    estimatedExitCosts: Number(row.estimated_exit_costs),
    netProfit: Number(row.net_profit),
    peakProfit: Number(row.peak_profit),
    trailingActive: Number(row.trailing_active) === 1,
    trailingStopLevel:
      row.trailing_stop_level !== null && row.trailing_stop_level !== undefined
        ? Number(row.trailing_stop_level)
        : null,
    realizedProfit:
      row.realized_profit !== null && row.realized_profit !== undefined
        ? Number(row.realized_profit)
        : null,
    closureReason: row.closure_reason ? String(row.closure_reason) : undefined,
    effectiveTakeProfitUsd:
      row.effective_take_profit_usd !== null && row.effective_take_profit_usd !== undefined
        ? Number(row.effective_take_profit_usd)
        : undefined,
    effectiveStopLossUsd:
      row.effective_stop_loss_usd !== null && row.effective_stop_loss_usd !== undefined
        ? Number(row.effective_stop_loss_usd)
        : undefined,
    tradeAdjustmentNote: row.trade_adjustment_note
      ? String(row.trade_adjustment_note)
      : undefined,
    breakevenActive: Number(row.breakeven_active || 0) === 1,
    breakevenFloorUsd:
      row.breakeven_floor_usd !== null && row.breakeven_floor_usd !== undefined
        ? Number(row.breakeven_floor_usd)
        : null,
    profitLockStep:
      row.profit_lock_step !== null && row.profit_lock_step !== undefined
        ? Number(row.profit_lock_step)
        : 0,
    profitLockStepLabel: row.profit_lock_step_label
      ? String(row.profit_lock_step_label)
      : undefined,
    trendStateAtEntry: row.trend_state_at_entry ? (row.trend_state_at_entry as TrendState) : undefined,
    structuralInvalidationPrice:
      row.structural_invalidation_price !== null && row.structural_invalidation_price !== undefined
        ? Number(row.structural_invalidation_price)
        : null,
    trailingAtrDistance:
      row.trailing_atr_distance !== null && row.trailing_atr_distance !== undefined
        ? Number(row.trailing_atr_distance)
        : null,
    holdTrendActive: Number(row.hold_trend_active || 0) === 1,
    lastManagementAction: row.last_management_action ? String(row.last_management_action) : undefined,
    totalVolume:
      row.total_volume !== null && row.total_volume !== undefined
        ? Number(row.total_volume)
        : undefined,
    minimumProfitTargetUsd:
      row.minimum_profit_target_usd !== null && row.minimum_profit_target_usd !== undefined
        ? Number(row.minimum_profit_target_usd)
        : undefined,
    closingStatus: row.closing_status ? String(row.closing_status) : undefined,
  };
}

export function getActiveBasket(strategyId: string): BasketRecord | null {
  const row = db
    .prepare(
      `SELECT * FROM baskets WHERE strategy_id = ? AND status IN ('OPEN','CLOSING','VERIFYING','RECOVERY_REQUIRED') ORDER BY opened_at DESC LIMIT 1`
    )
    .get(strategyId) as Record<string, unknown> | undefined;
  return row ? mapBasketRow(row) : null;
}

export function getRecentBaskets(limit = 20): BasketRecord[] {
  const rows = db
    .prepare(`SELECT * FROM baskets ORDER BY opened_at DESC LIMIT ?`)
    .all(limit) as Record<string, unknown>[];
  return rows.map(mapBasketRow);
}

export function saveCandles(candles: Candle[]): void {
  if (candles.length === 0) return;
  const stmt = db.prepare(
    `INSERT INTO candles (timeframe, time, open, high, low, close, volume, ask_open, ask_high, ask_low, ask_close)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(timeframe, time) DO UPDATE SET
       open = excluded.open,
       high = excluded.high,
       low = excluded.low,
       close = excluded.close,
       volume = excluded.volume,
       ask_open = COALESCE(excluded.ask_open, candles.ask_open),
       ask_high = COALESCE(excluded.ask_high, candles.ask_high),
       ask_low = COALESCE(excluded.ask_low, candles.ask_low),
       ask_close = COALESCE(excluded.ask_close, candles.ask_close)`
  );
  db.exec('BEGIN');
  try {
    for (const c of candles) {
      stmt.run(
        c.timeframe,
        c.time,
        c.open,
        c.high,
        c.low,
        c.close,
        c.volume,
        c.askOpen ?? null,
        c.askHigh ?? null,
        c.askLow ?? null,
        c.askClose ?? null
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function getCandles(timeframe: Timeframe, limit = 180): Candle[] {
  const rows = db
    .prepare(
      `SELECT timeframe, time, open, high, low, close, volume, ask_open, ask_high, ask_low, ask_close FROM candles
       WHERE timeframe = ? ORDER BY time DESC LIMIT ?`
    )
    .all(timeframe, limit) as Record<string, unknown>[];
  return rows
    .reverse()
    .map((r) => ({
      timeframe: r.timeframe as Timeframe,
      time: Number(r.time),
      open: Number(r.open),
      high: Number(r.high),
      low: Number(r.low),
      close: Number(r.close),
      volume: Number(r.volume),
      askOpen: r.ask_open !== null && r.ask_open !== undefined ? Number(r.ask_open) : undefined,
      askHigh: r.ask_high !== null && r.ask_high !== undefined ? Number(r.ask_high) : undefined,
      askLow: r.ask_low !== null && r.ask_low !== undefined ? Number(r.ask_low) : undefined,
      askClose: r.ask_close !== null && r.ask_close !== undefined ? Number(r.ask_close) : undefined,
    }));
}

export function clearCandles(): void {
  db.exec(`DELETE FROM candles`);
}

export function logStateTransition(fromState: EngineState, toState: EngineState, reason: string): void {
  db.prepare(
    `INSERT INTO state_transitions (from_state, to_state, reason, timestamp) VALUES (?, ?, ?, ?)`
  ).run(fromState, toState, reason, Date.now());
}

export function getRecentStateTransitions(limit = 40): StateTransitionEntry[] {
  const rows = db
    .prepare(`SELECT * FROM state_transitions ORDER BY id DESC LIMIT ?`)
    .all(limit) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: Number(r.id),
    fromState: r.from_state as EngineState,
    toState: r.to_state as EngineState,
    reason: String(r.reason),
    timestamp: Number(r.timestamp),
  }));
}

export function logRecoveryTransition(
  fromState: RecoveryState,
  toState: RecoveryState,
  reason: string
): void {
  db.prepare(
    `INSERT INTO recovery_transitions (from_state, to_state, reason, timestamp) VALUES (?, ?, ?, ?)`
  ).run(fromState, toState, reason, Date.now());
}

export function getRecentRecoveryTransitions(limit = 30): RecoveryTransitionEntry[] {
  const rows = db
    .prepare(`SELECT * FROM recovery_transitions ORDER BY id DESC LIMIT ?`)
    .all(limit) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: Number(r.id),
    fromState: r.from_state as RecoveryState,
    toState: r.to_state as RecoveryState,
    reason: String(r.reason),
    timestamp: Number(r.timestamp),
  }));
}

export function appendAuditLog(
  level: AuditLogEntry['level'],
  category: string,
  message: string,
  details?: string
): void {
  db.prepare(
    `INSERT INTO audit_logs (timestamp, level, category, message, details) VALUES (?, ?, ?, ?, ?)`
  ).run(Date.now(), level, category, message, details ?? null);
}

export function getRecentAuditLogs(limit = 80): AuditLogEntry[] {
  const rows = db
    .prepare(`SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?`)
    .all(limit) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: Number(r.id),
    timestamp: Number(r.timestamp),
    level: r.level as AuditLogEntry['level'],
    category: String(r.category),
    message: String(r.message),
    details: r.details ? String(r.details) : undefined,
  }));
}

export function saveVerificationResult(result: VerificationTestResult): void {
  db.prepare(
    `INSERT INTO verification_tests (test_number, name, status, evidence, duration_ms, executed_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(test_number) DO UPDATE SET
       name = excluded.name,
       status = excluded.status,
       evidence = excluded.evidence,
       duration_ms = excluded.duration_ms,
       executed_at = excluded.executed_at`
  ).run(
    result.testNumber,
    result.name,
    result.status,
    result.evidence,
    result.durationMs,
    result.executedAt
  );
}

export function getVerificationResults(): VerificationTestResult[] {
  const rows = db
    .prepare(`SELECT * FROM verification_tests ORDER BY test_number ASC`)
    .all() as Record<string, unknown>[];
  return rows.map((r) => ({
    testNumber: Number(r.test_number),
    name: String(r.name),
    status: r.status as VerificationTestResult['status'],
    evidence: String(r.evidence),
    durationMs: Number(r.duration_ms),
    executedAt: Number(r.executed_at),
  }));
}

function mapNotificationRow(r: Record<string, unknown>): NotificationEntry {
  return {
    id: Number(r.id),
    category: r.category as NotificationEntry['category'],
    severity: r.severity as NotificationEntry['severity'],
    title: String(r.title),
    message: String(r.message),
    details: r.details ? String(r.details) : undefined,
    profitUsd: r.profit_usd !== null && r.profit_usd !== undefined ? Number(r.profit_usd) : null,
    basketId: r.basket_id ? String(r.basket_id) : null,
    offlineGenerated: Number(r.offline_generated || 0) === 1,
    timestamp: Number(r.timestamp),
  };
}

export function appendNotification(entry: Omit<NotificationEntry, 'id'>): NotificationEntry {
  const res = db
    .prepare(
      `INSERT INTO notifications (
        category, severity, title, message, details, profit_usd, basket_id, offline_generated, timestamp
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      entry.category,
      entry.severity,
      entry.title,
      entry.message,
      entry.details ?? null,
      entry.profitUsd ?? null,
      entry.basketId ?? null,
      entry.offlineGenerated ? 1 : 0,
      entry.timestamp
    );

  // Retain latest 500 notifications cleanly in SQLite
  db.exec(
    `DELETE FROM notifications WHERE id NOT IN (SELECT id FROM notifications ORDER BY id DESC LIMIT 500)`
  );

  return {
    ...entry,
    id: Number(res.lastInsertRowid),
  };
}

export function getNotificationsSince(sinceMs: number, limit = 50): NotificationEntry[] {
  const rows = db
    .prepare(
      `SELECT * FROM notifications WHERE timestamp > ? ORDER BY timestamp DESC, id DESC LIMIT ?`
    )
    .all(sinceMs, limit) as Record<string, unknown>[];
  return rows.map(mapNotificationRow);
}

export function getRecentNotifications(limit = 40): NotificationEntry[] {
  const rows = db
    .prepare(`SELECT * FROM notifications ORDER BY id DESC LIMIT ?`)
    .all(limit) as Record<string, unknown>[];
  return rows.map(mapNotificationRow);
}

export function clearSandboxTradingData(): void {
  db.exec(`
    DELETE FROM positions;
    DELETE FROM baskets;
    DELETE FROM idempotency_keys;
  `);
}

export function clearStrategyTradingData(strategyId: string): void {
  db.prepare(`DELETE FROM positions WHERE strategy_id = ?`).run(strategyId);
  db.prepare(`DELETE FROM baskets WHERE strategy_id = ?`).run(strategyId);
  db.prepare(
    `DELETE FROM idempotency_keys WHERE idem_key LIKE '%TEST%' OR idem_key LIKE '%BSK-T%' OR idem_key LIKE '%VER3%'`
  ).run();
}

export function cleanupVerificationNotifications(): void {
  db.prepare(
    `DELETE FROM notifications WHERE basket_id IN ('BSK-VER39', 'BSK-VER40') OR title = 'Offline Recovery Complete Test'`
  ).run();
}

export function upsertRecoveryVerification(rec: RecoveryActionVerification): void {
  db.prepare(
    `INSERT INTO recovery_verifications (
      id, action, classification, reason, trigger_net_profit, trigger_equity, trigger_lots,
      post_net_profit, post_equity, post_lots, outcome, verified_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      post_net_profit = excluded.post_net_profit,
      post_equity = excluded.post_equity,
      post_lots = excluded.post_lots,
      outcome = excluded.outcome,
      verified_at = excluded.verified_at`
  ).run(
    rec.id,
    rec.action,
    rec.classification,
    rec.reason,
    rec.triggerNetProfitUsd,
    rec.triggerEquityUsd,
    rec.triggerExposureLots,
    rec.postActionNetProfitUsd ?? null,
    rec.postActionEquityUsd ?? null,
    rec.postActionExposureLots ?? null,
    rec.outcome,
    rec.verifiedAt ?? null,
    rec.createdAt
  );
}

export function getRecentRecoveryVerifications(limit = 30): RecoveryActionVerification[] {
  const rows = db
    .prepare(`SELECT * FROM recovery_verifications ORDER BY created_at DESC LIMIT ?`)
    .all(limit) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: String(r.id),
    action: r.action as LossRecoveryActionType,
    classification: r.classification as MarketLossClassification,
    reason: String(r.reason),
    triggerNetProfitUsd: Number(r.trigger_net_profit),
    triggerEquityUsd: Number(r.trigger_equity),
    triggerExposureLots: Number(r.trigger_lots),
    postActionNetProfitUsd:
      r.post_net_profit !== null && r.post_net_profit !== undefined
        ? Number(r.post_net_profit)
        : null,
    postActionEquityUsd:
      r.post_equity !== null && r.post_equity !== undefined ? Number(r.post_equity) : null,
    postActionExposureLots:
      r.post_lots !== null && r.post_lots !== undefined ? Number(r.post_lots) : null,
    outcome: r.outcome as RecoveryVerificationOutcome,
    verifiedAt: r.verified_at !== null && r.verified_at !== undefined ? Number(r.verified_at) : null,
    createdAt: Number(r.created_at),
  }));
}

export function cleanupVerificationRecoveryRecords(): void {
  db.prepare(`DELETE FROM recovery_verifications WHERE id LIKE 'VER-%'`).run();
}

