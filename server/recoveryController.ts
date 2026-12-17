import { appendAuditLog, getKv, getRecentRecoveryTransitions, logRecoveryTransition, setKv } from './db.ts';
import type {
  RecoveryCheckpoint,
  RecoveryState,
  RecoveryStatus,
  RecoveryTransitionEntry,
  TradingMode,
  VolatilityStatus,
} from './types.ts';

export interface MarketSessionAssessment {
  open: boolean;
  reason: string | null;
  nextOpenAt: number | null;
}

export interface RecoveryCallbacks {
  getMode: () => TradingMode;
  isOperatorEmergencyStopped: () => boolean;
  getOpenPositionsCount: () => number;
  getActiveBasketId: () => string | null;
  isFeedConnected: () => boolean;
  getFeedAgeMs: () => number;
  isBrokerConnected: () => boolean;
  isBrokerRateLimited: () => boolean;
  getBrokerRateLimitCooldownUntil: () => number;
  getBrokerRestLimitPerMin: () => number | null;
  isBrokerMarketClosed: () => { closed: boolean; reason: string | null };
  getVolatilityStatus: () => VolatilityStatus;
  reconnectBroker: () => Promise<boolean>;
  refreshMarketData: () => Promise<void>;
  synchronizeBrokerAndPositions: () => Promise<{ ok: boolean; openCount: number; error?: string }>;
  restoreMonitoringAndResume: (reason: string) => Promise<void>;
  onStatusChanged: () => void;
  onTransition?: (prevState: RecoveryState, nextState: RecoveryState, reason: string) => void;
}

const CHECKPOINT_KEY = 'recovery_checkpoint';

export function computeExponentialBackoffWithJitter(
  attempt: number,
  baseMs = 2_000,
  maxMs = 120_000
): number {
  const safeAttempt = Math.max(0, Math.min(10, attempt));
  const raw = Math.min(maxMs, baseMs * Math.pow(2, safeAttempt));
  const jitterRange = Math.round(raw * 0.2);
  const jitter = jitterRange > 0 ? Math.round((Math.random() - 0.5) * 2 * jitterRange) : 0;
  return Math.max(500, Math.min(maxMs, raw + jitter));
}

export function assessXauusdMarketSession(
  nowMs = Date.now(),
  feedAgeMs = 0,
  brokerClosedHint?: { closed: boolean; reason: string | null },
  options?: { isLiveExnessFeed?: boolean }
): MarketSessionAssessment {
  if (brokerClosedHint?.closed) {
    return {
      open: false,
      reason: brokerClosedHint.reason || 'Broker reported XAUUSD market session closed',
      nextOpenAt: computeNextMarketOpenUtc(nowMs),
    };
  }

  const d = new Date(nowMs);
  const day = d.getUTCDay(); // 0=Sun..5=Fri..6=Sat
  const utcMins = d.getUTCHours() * 60 + d.getUTCMinutes();

  // Standard XAUUSD weekend closure: Friday 21:55 UTC through Sunday 22:05 UTC
  const isFridayAfterClose = day === 5 && utcMins >= 21 * 60 + 55;
  const isSaturday = day === 6;
  const isSundayBeforeOpen = day === 0 && utcMins < 22 * 60 + 5;

  if (isFridayAfterClose || isSaturday || isSundayBeforeOpen) {
    return {
      open: false,
      reason: 'XAUUSD weekend market closure window (Fri 21:55 UTC – Sun 22:05 UTC)',
      nextOpenAt: computeNextSundayOpenUtc(nowMs),
    };
  }

  // Daily Exness XAUUSD rollover maintenance break (21:59 UTC – 23:01 UTC Mon–Thu)
  // Only declare closure when connected to live Exness feed & ticks paused >20s to avoid false closures on 24/7 fallback feeds
  const inDailyRollover = utcMins >= 21 * 60 + 59 && utcMins <= 23 * 60 + 1;
  if (inDailyRollover && options?.isLiveExnessFeed && feedAgeMs > 20_000) {
    const nextOpen = new Date(nowMs);
    nextOpen.setUTCHours(23, 2, 0, 0);
    return {
      open: false,
      reason: 'XAUUSD daily rollover break (21:59 – 23:01 UTC)',
      nextOpenAt: nextOpen.getTime(),
    };
  }

  return { open: true, reason: null, nextOpenAt: null };
}

function computeNextSundayOpenUtc(nowMs: number): number {
  const d = new Date(nowMs);
  const day = d.getUTCDay();
  const daysUntilSun = (7 - day) % 7;
  const target = new Date(nowMs);
  target.setUTCDate(d.getUTCDate() + daysUntilSun);
  target.setUTCHours(22, 5, 0, 0);
  if (target.getTime() <= nowMs) {
    target.setUTCDate(target.getUTCDate() + 7);
  }
  return target.getTime();
}

function computeNextMarketOpenUtc(nowMs: number): number {
  const d = new Date(nowMs);
  const utcMins = d.getUTCHours() * 60 + d.getUTCMinutes();
  const day = d.getUTCDay();
  if (day === 5 || day === 6 || (day === 0 && utcMins < 22 * 60 + 5)) {
    return computeNextSundayOpenUtc(nowMs);
  }
  if (utcMins >= 21 * 60 + 55 && utcMins <= 23 * 60 + 5) {
    const next = new Date(nowMs);
    next.setUTCHours(23, 2, 0, 0);
    return next.getTime();
  }
  return nowMs + 60_000;
}

export class AutonomousRecoveryController {
  private state: RecoveryState = 'RUNNING';
  private previousState: RecoveryState | null = null;
  private reason = 'Autonomous engine operational';
  private desiredAutonomousRunning = false;
  private cleanShutdownRecovered = false;
  private marketOpen = true;
  private marketCloseReason: string | null = null;
  private nextMarketOpenAt: number | null = null;

  private rateLimited = false;
  private rateLimitCooldownUntil: number | null = null;
  private newsRestricted = false;
  private newsRestrictionReason: string | null = null;
  private newsExpiresAt: number | null = null;
  private connectionLost = false;

  private lastHealthyAt = Date.now();
  private lastRecoveryAt: number | null = null;
  private nextRetryAt: number | null = null;
  private retryCount = 0;
  private consecutiveFailures = 0;
  private totalRecoveries = 0;
  private backoffDelayMs = 2_000;
  private lastError: string | null = null;

  private timer: NodeJS.Timeout | null = null;
  private recoveringBusy = false;
  private recoveryStartedAt = 0;
  private pausedForEvaluation = false;

  // Test injection overrides (strictly unused unless explicitly activated by verification tests)
  private marketOverride: { closed: boolean; reason: string | null; nextOpenAt: number | null } | null = null;
  private networkOverride: { down: boolean; reason: string | null } | null = null;
  private rateLimitOverrideUntil = 0;

  constructor(private readonly callbacks: RecoveryCallbacks) {
    const saved = getKv<RecoveryCheckpoint | null>(CHECKPOINT_KEY, null);
    if (saved) {
      this.desiredAutonomousRunning = Boolean(saved.desiredAutonomousRunning);
      this.cleanShutdownRecovered = saved.cleanShutdown === false;
      this.lastHealthyAt = saved.lastHealthyAt || Date.now();
      this.lastRecoveryAt = saved.lastRecoveryAt ?? null;
      this.totalRecoveries = saved.totalRecoveries || 0;
      this.lastError = saved.lastError ?? null;
      if (this.cleanShutdownRecovered) {
        this.state = 'RECOVERING';
        this.reason = 'Recovered from unclean shutdown/restart — synchronizing state';
      }
    }
  }

  start(): void {
    if (this.timer) clearInterval(this.timer);
    this.markRuntimeActive();
    this.timer = setInterval(() => {
      void this.tick().catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.enterErrorRecovery(`Recovery loop exception: ${msg}`);
      });
    }, 1_000);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  markCleanShutdown(): void {
    this.persistCheckpoint(true);
  }

  markRuntimeActive(): void {
    this.persistCheckpoint(false);
  }

  setDesiredAutonomousRunning(desired: boolean, _reason?: string): void {
    this.desiredAutonomousRunning = desired;
    this.persistCheckpoint(false);
    if (desired && this.state === 'ERROR_RECOVERY') {
      this.retryCount = 0;
      this.nextRetryAt = Date.now();
    }
    this.callbacks.onStatusChanged();
  }

  isDesiredAutonomousRunning(): boolean {
    return this.desiredAutonomousRunning;
  }

  setPausedForEvaluation(paused: boolean): void {
    this.pausedForEvaluation = paused;
  }

  // Deterministic override helpers for Verification Acceptance Suite (Tests 29-38)
  setTestOverrides(overrides: {
    marketClosed?: { closed: boolean; reason?: string; nextOpenAt?: number } | null;
    networkDown?: { down: boolean; reason?: string } | null;
    rateLimitCooldownUntilMs?: number;
  }): void {
    if (overrides.marketClosed !== undefined) {
      this.marketOverride = overrides.marketClosed
        ? {
            closed: overrides.marketClosed.closed,
            reason: overrides.marketClosed.reason ?? 'Simulated market closure',
            nextOpenAt: overrides.marketClosed.nextOpenAt ?? Date.now() + 60_000,
          }
        : null;
    }
    if (overrides.networkDown !== undefined) {
      this.networkOverride = overrides.networkDown
        ? {
            down: overrides.networkDown.down,
            reason: overrides.networkDown.reason ?? 'Simulated internet disconnect',
          }
        : null;
    }
    if (overrides.rateLimitCooldownUntilMs !== undefined) {
      this.rateLimitOverrideUntil = overrides.rateLimitCooldownUntilMs;
    }
  }

  resetRetriesAndRecoverNow(triggerReason = 'Manual/scheduled recovery sync requested'): Promise<boolean> {
    this.nextRetryAt = Date.now();
    return this.executeRecoveryPipeline(triggerReason);
  }

  private transition(next: RecoveryState, reason: string): void {
    if (this.state === next && this.reason === reason) return;
    const prev = this.state;
    this.previousState = prev;
    this.state = next;
    this.reason = reason;
    if (prev !== next) {
      logRecoveryTransition(prev, next, reason);
      appendAuditLog('INFO', 'RECOVERY_FSM', `${prev} -> ${next}`, reason);
      this.callbacks.onTransition?.(prev, next, reason);
    }
    this.persistCheckpoint(false);
    this.callbacks.onStatusChanged();
  }

  private persistCheckpoint(cleanShutdown: boolean): void {
    const checkpoint: RecoveryCheckpoint = {
      desiredAutonomousRunning: this.desiredAutonomousRunning,
      lastMode: this.callbacks.getMode(),
      recoveryState: this.state,
      cleanShutdown,
      lastHealthyAt: this.lastHealthyAt,
      lastRecoveryAt: this.lastRecoveryAt,
      cooldownUntil: this.rateLimitCooldownUntil ?? this.nextMarketOpenAt ?? this.newsExpiresAt ?? null,
      nextRetryAt: this.nextRetryAt,
      retryCount: this.retryCount,
      consecutiveFailures: this.consecutiveFailures,
      totalRecoveries: this.totalRecoveries,
      openPositionsCount: this.callbacks.getOpenPositionsCount(),
      activeBasketId: this.callbacks.getActiveBasketId(),
      lastError: this.lastError,
      updatedAt: Date.now(),
    };
    setKv(CHECKPOINT_KEY, checkpoint);
  }

  reportRateLimit(cooldownUntilMs: number, message: string): void {
    const now = Date.now();
    this.rateLimited = true;
    this.rateLimitCooldownUntil = Math.max(this.rateLimitCooldownUntil ?? 0, cooldownUntilMs);
    this.nextRetryAt = this.rateLimitCooldownUntil;
    this.lastError = message;
    this.backoffDelayMs = Math.max(1_000, this.rateLimitCooldownUntil - now);

    if (this.state !== 'API_RATE_LIMITED' && this.state !== 'WAITING_FOR_API_RECOVERY') {
      this.transition('API_RATE_LIMITED', `Rate limit detected: ${message}`);
      this.transition(
        'WAITING_FOR_API_RECOVERY',
        `Respecting API cooldown until ${new Date(this.rateLimitCooldownUntil).toISOString().slice(11, 19)} UTC (0 REST calls during wait)`
      );
    }
  }

  reportConnectionLost(message: string): void {
    const now = Date.now();
    if (this.rateLimited && this.rateLimitCooldownUntil && now < this.rateLimitCooldownUntil) {
      return;
    }
    this.connectionLost = true;
    this.lastError = message;
    if (
      this.state !== 'CONNECTION_LOST' &&
      this.state !== 'RECONNECTING' &&
      this.state !== 'MARKET_CLOSED' &&
      this.state !== 'WAITING_FOR_MARKET_OPEN'
    ) {
      this.backoffDelayMs = computeExponentialBackoffWithJitter(this.retryCount, 2_000, 60_000);
      this.nextRetryAt = now + this.backoffDelayMs;
      this.transition('CONNECTION_LOST', message);
    }
  }

  private enterErrorRecovery(message: string): void {
    const now = Date.now();
    this.consecutiveFailures += 1;
    this.retryCount += 1;
    this.lastError = message;
    this.backoffDelayMs = computeExponentialBackoffWithJitter(this.retryCount, 3_000, 90_000);
    this.nextRetryAt = now + this.backoffDelayMs;
    this.transition(
      'ERROR_RECOVERY',
      `${message} — retry #${this.retryCount} in ${Math.ceil(this.backoffDelayMs / 1000)}s`
    );
  }

  shouldAllowNewEntries(): boolean {
    if (this.pausedForEvaluation) return false;
    if (this.callbacks.isOperatorEmergencyStopped()) return false;
    if (!this.desiredAutonomousRunning) return false;
    return this.state === 'RUNNING' && this.marketOpen && !this.rateLimited && !this.newsRestricted && !this.connectionLost;
  }

  isRecovering(): boolean {
    return this.state !== 'RUNNING';
  }

  async tick(): Promise<void> {
    if (this.pausedForEvaluation) return;

    const now = Date.now();

    // Deadlock / hang watchdog on recovery pipeline (35s timeout)
    if (this.recoveringBusy && now - this.recoveryStartedAt > 35_000) {
      this.recoveringBusy = false;
      this.enterErrorRecovery('Recovery pipeline exceeded 35s timeout watchdog');
      return;
    }

    if (this.callbacks.isOperatorEmergencyStopped()) {
      return;
    }

    // 1. Evaluate Market Closure & Reopening
    const mode = this.callbacks.getMode();
    const feedAge = this.callbacks.getFeedAgeMs();
    const brokerClosed = this.callbacks.isBrokerMarketClosed();
    const session = this.marketOverride
      ? {
          open: !this.marketOverride.closed,
          reason: this.marketOverride.reason,
          nextOpenAt: this.marketOverride.nextOpenAt,
        }
      : assessXauusdMarketSession(now, feedAge, brokerClosed, {
          isLiveExnessFeed: mode === 'EXNESS_API',
        });

    if (!session.open) {
      this.marketOpen = false;
      this.marketCloseReason = session.reason;
      this.nextMarketOpenAt = session.nextOpenAt;
      if (this.state !== 'MARKET_CLOSED' && this.state !== 'WAITING_FOR_MARKET_OPEN') {
        this.transition('MARKET_CLOSED', session.reason || 'XAUUSD market session closed');
        this.transition(
          'WAITING_FOR_MARKET_OPEN',
          `Waiting for market reopen${session.nextOpenAt ? ` (est. ${new Date(session.nextOpenAt).toISOString().slice(11, 19)} UTC)` : ''} — existing positions protected`
        );
      }
      return;
    }

    // Market just reopened from closure state -> auto-refresh, reconnect, sync & resume!
    if (!this.marketOpen && session.open) {
      this.marketOpen = true;
      this.marketCloseReason = null;
      this.nextMarketOpenAt = null;
      if (this.state === 'MARKET_CLOSED' || this.state === 'WAITING_FOR_MARKET_OPEN') {
        await this.executeRecoveryPipeline('Market session reopened — refreshing data, syncing account & resuming');
        return;
      }
    }
    this.marketOpen = true;
    this.marketCloseReason = null;
    this.nextMarketOpenAt = null;

    // 2. Evaluate API Rate-Limit Cooldown & Recovery (HTTP 429 / Code 3015)
    const adapterCooldown = this.callbacks.getBrokerRateLimitCooldownUntil();
    const effectiveCooldown = Math.max(adapterCooldown, this.rateLimitOverrideUntil);
    const isRateLimited =
      this.callbacks.isBrokerRateLimited() ||
      (effectiveCooldown > 0 && now < effectiveCooldown);

    if (isRateLimited) {
      const targetUntil = effectiveCooldown > now ? effectiveCooldown : now + 10_000;
      if (!this.rateLimited || Math.abs((this.rateLimitCooldownUntil ?? 0) - targetUntil) > 1000) {
        this.reportRateLimit(
          targetUntil,
          `Exness API rate-limit active (${Math.ceil((targetUntil - now) / 1000)}s remaining)`
        );
      } else {
        this.rateLimitCooldownUntil = targetUntil;
      }
      return;
    }

    if (this.rateLimited && !isRateLimited) {
      this.rateLimited = false;
      this.rateLimitCooldownUntil = null;
      this.rateLimitOverrideUntil = 0;
      await this.executeRecoveryPipeline('Exness API rate-limit expired — refreshing limits & resuming');
      return;
    }

    // 3. Evaluate Connectivity / Network Health
    const networkForcedDown = Boolean(this.networkOverride?.down);
    const feedConnected = !networkForcedDown && this.callbacks.isFeedConnected();
    const brokerHealthy = !networkForcedDown && this.callbacks.isBrokerConnected();
    const hasConnectivityIssue = !feedConnected || !brokerHealthy;

    if (hasConnectivityIssue) {
      this.connectionLost = true;
      const errMsg =
        this.networkOverride?.reason ||
        (!brokerHealthy ? 'Broker API/WebSocket disconnected' : 'Market data stream interrupted');

      if (
        this.state !== 'CONNECTION_LOST' &&
        this.state !== 'RECONNECTING' &&
        this.state !== 'ERROR_RECOVERY'
      ) {
        this.transition('CONNECTION_LOST', errMsg);
        this.backoffDelayMs = computeExponentialBackoffWithJitter(this.retryCount, 2_000, 60_000);
        this.nextRetryAt = now; // Try immediate first reconnect, then exponential backoff + jitter
      }

      if (!this.recoveringBusy && (this.nextRetryAt === null || now >= this.nextRetryAt)) {
        await this.attemptConnectionRecovery(errMsg);
      }
      return;
    }

    // Connectivity restored cleanly if we were previously in CONNECTION_LOST / RECONNECTING / ERROR_RECOVERY
    if (
      this.connectionLost ||
      this.state === 'CONNECTION_LOST' ||
      this.state === 'RECONNECTING' ||
      this.state === 'ERROR_RECOVERY' ||
      this.state === 'RECOVERING'
    ) {
      this.connectionLost = false;
      await this.executeRecoveryPipeline('Connectivity restored — synchronizing positions & resuming');
      return;
    }

    // 4. Evaluate High-Impact News & Abnormal Volatility Restrictions
    const vol = this.callbacks.getVolatilityStatus();
    if (vol.inAbnormalVolatility) {
      this.newsRestricted = true;
      this.newsRestrictionReason = vol.reason || 'High-impact news / abnormal volatility active';
      this.newsExpiresAt = vol.cooldownUntil ?? (vol.cooldownRemainingSec > 0 ? now + vol.cooldownRemainingSec * 1000 : null);
      if (this.state !== 'NEWS_RESTRICTED' && this.state !== 'WAITING_FOR_NEWS_EXPIRATION') {
        this.transition('NEWS_RESTRICTED', this.newsRestrictionReason);
        this.transition(
          'WAITING_FOR_NEWS_EXPIRATION',
          `Waiting for news/volatility restriction window to expire (${vol.cooldownRemainingSec}s rem)`
        );
      }
      return;
    }

    if (this.newsRestricted && !vol.inAbnormalVolatility) {
      this.newsRestricted = false;
      this.newsRestrictionReason = null;
      this.newsExpiresAt = null;
      await this.executeRecoveryPipeline('High-impact news/volatility window expired — reassessing market & resuming');
      return;
    }

    // 5. Healthy steady state
    if (this.state !== 'RUNNING') {
      await this.executeRecoveryPipeline('Completing recovery verification before RUNNING');
      return;
    }

    this.lastHealthyAt = now;
    if (now % 10_000 < 1_000) {
      this.persistCheckpoint(false);
    }
  }

  private async attemptConnectionRecovery(reason: string): Promise<void> {
    if (this.recoveringBusy) return;
    this.recoveringBusy = true;
    this.recoveryStartedAt = Date.now();
    try {
      this.retryCount += 1;
      this.transition(
        'RECONNECTING',
        `Reconnect attempt #${this.retryCount}: ${reason}`
      );
      const reconnected = await this.callbacks.reconnectBroker();
      if (!reconnected || this.networkOverride?.down) {
        this.consecutiveFailures += 1;
        this.backoffDelayMs = computeExponentialBackoffWithJitter(this.retryCount, 2_000, 60_000);
        this.nextRetryAt = Date.now() + this.backoffDelayMs;
        this.transition(
          'ERROR_RECOVERY',
          `Reconnect attempt #${this.retryCount} pending — next retry in ${Math.ceil(this.backoffDelayMs / 1000)}s`
        );
        return;
      }

      this.connectionLost = false;
      this.retryCount = 0;
      this.consecutiveFailures = 0;
      await this.runSyncRecoverResumeStages('Reconnection succeeded — synchronizing & resuming');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (this.callbacks.isBrokerRateLimited()) {
        const until = this.callbacks.getBrokerRateLimitCooldownUntil() || Date.now() + 30_000;
        this.reportRateLimit(until, msg);
      } else {
        this.enterErrorRecovery(`Reconnect failed: ${msg}`);
      }
    } finally {
      this.recoveringBusy = false;
    }
  }

  async executeRecoveryPipeline(triggerReason: string): Promise<boolean> {
    if (this.recoveringBusy) return false;
    this.recoveringBusy = true;
    this.recoveryStartedAt = Date.now();
    try {
      this.transition('RECONNECTING', triggerReason);
      if (!this.callbacks.isBrokerConnected() || this.state === 'RECONNECTING') {
        const ok = await this.callbacks.reconnectBroker();
        if (!ok || this.networkOverride?.down) {
          this.connectionLost = true;
          this.enterErrorRecovery('Broker reconnection not ready during recovery pipeline');
          return false;
        }
      }
      await this.runSyncRecoverResumeStages(triggerReason);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (this.callbacks.isBrokerRateLimited()) {
        const until = this.callbacks.getBrokerRateLimitCooldownUntil() || Date.now() + 30_000;
        this.reportRateLimit(until, msg);
      } else {
        this.enterErrorRecovery(`Recovery pipeline failed: ${msg}`);
      }
      return false;
    } finally {
      this.recoveringBusy = false;
    }
  }

  private async runSyncRecoverResumeStages(triggerReason: string): Promise<void> {
    this.transition('SYNCHRONIZING', 'Refreshing market data, account equity & broker open positions');
    await this.callbacks.refreshMarketData();
    const sync = await this.callbacks.synchronizeBrokerAndPositions();
    if (!sync.ok) {
      this.enterErrorRecovery(sync.error || 'Broker & position synchronization failed');
      return;
    }

    // Re-check volatility & market status after fresh data
    const vol = this.callbacks.getVolatilityStatus();
    if (vol.inAbnormalVolatility) {
      this.newsRestricted = true;
      this.newsRestrictionReason = vol.reason;
      this.newsExpiresAt = vol.cooldownUntil ?? Date.now() + Math.max(5, vol.cooldownRemainingSec) * 1000;
      this.transition('NEWS_RESTRICTED', vol.reason || 'Volatility still elevated after refresh');
      this.transition('WAITING_FOR_NEWS_EXPIRATION', 'Waiting for news/volatility normalization');
      return;
    }

    this.transition(
      'RECOVERING',
      `Verified ${sync.openCount} protected open position(s) & idempotent basket state`
    );

    this.transition(
      'RESUMING',
      this.desiredAutonomousRunning
        ? 'Restoring active trade monitoring and autonomous execution'
        : 'Synchronized open positions — awaiting operator start'
    );
    await this.callbacks.restoreMonitoringAndResume(triggerReason);

    this.lastRecoveryAt = Date.now();
    this.lastHealthyAt = Date.now();
    this.nextRetryAt = null;
    this.retryCount = 0;
    this.consecutiveFailures = 0;
    this.totalRecoveries += 1;
    this.lastError = null;
    this.cleanShutdownRecovered = false;

    this.transition('RUNNING', `Recovery complete (${triggerReason})`);
  }

  getStatus(): RecoveryStatus {
    const now = Date.now();
    const rateLimitRetryAfterSec =
      this.rateLimitCooldownUntil && this.rateLimitCooldownUntil > now
        ? Math.ceil((this.rateLimitCooldownUntil - now) / 1000)
        : 0;

    return {
      state: this.state,
      previousState: this.previousState,
      reason: this.reason,
      desiredAutonomousRunning: this.desiredAutonomousRunning,
      cleanShutdownRecovered: this.cleanShutdownRecovered,
      marketOpen: this.marketOpen,
      marketCloseReason: this.marketCloseReason,
      nextMarketOpenAt: this.nextMarketOpenAt,
      rateLimited: this.rateLimited,
      rateLimitCooldownUntil: this.rateLimitCooldownUntil,
      rateLimitRetryAfterSec,
      restRateLimitPerMin: this.callbacks.getBrokerRestLimitPerMin(),
      newsRestricted: this.newsRestricted,
      newsRestrictionReason: this.newsRestrictionReason,
      newsExpiresAt: this.newsExpiresAt,
      connectionLost: this.connectionLost,
      lastHealthyAt: this.lastHealthyAt,
      lastRecoveryAt: this.lastRecoveryAt,
      nextRetryAt: this.nextRetryAt,
      retryCount: this.retryCount,
      consecutiveFailures: this.consecutiveFailures,
      totalRecoveries: this.totalRecoveries,
      backoffDelayMs: this.backoffDelayMs,
      watchdogHealthy: Boolean(this.timer),
      offlineAutonomousReady: Boolean(this.timer) && !this.pausedForEvaluation,
      openPositionsProtectedCount: this.callbacks.getOpenPositionsCount(),
      lastError: this.lastError,
      transitions: getRecentRecoveryTransitions(25),
      updatedAt: now,
    };
  }
}
