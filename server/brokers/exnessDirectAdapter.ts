import { EventEmitter } from 'node:events';
import {
  ExnessApiError,
  ExnessClient,
  type ExnessEventsClient,
  type ExnessTicksClient,
} from 'exness-sdk';
import { appendAuditLog, getKv, setKv } from '../db.ts';
import type {
  AccountSnapshot,
  Candle,
  InstrumentSpec,
  MarketTick,
  PositionRecord,
  Timeframe,
} from '../types.ts';
import type {
  BrokerPositionState,
  ClosePositionConfirmation,
  IBrokerAdapter,
  OrderExecutionConfirmation,
  OrderExecutionRequest,
} from './brokerAdapter.ts';
import {
  extractEd25519Seed,
  normalizeBaseUrl,
  parseRestRateLimitPerMin,
} from './exnessInspector.ts';

/**
 * Direct Exness Public Trader API Adapter (Non-MT5 proprietary REST + WebSocket API).
 * Implements:
 * - Ed25519 signed headers (EXN-API-KEY / EXN-DATA / EXN-SIGN)
 * - Automatic server clock offset synchronization
 * - Trading access-point discovery (/v1/trading/access-point)
 * - Account details, balance/equity/margin snapshots (/v1/trading/accounts/:id/snapshot)
 * - XAUUSD instrument condition discovery & price digit normalization
 * - Rate-limit discovery (/v1/configuration/accounts/:id/limits)
 * - Low-latency WebSocket ticks (/ws/ticks) & trading events (/ws/events)
 * - Operation confirmation polling + snapshot reconciliation (never assuming Ack == Open)
 */
export class ExnessPublicApiAdapter extends EventEmitter implements IBrokerAdapter {
  readonly name = 'Exness Public Trader API (Direct)';
  readonly isLiveAccount = true;

  private readonly accountId: string;
  private readonly discoveryBaseUrl: string;
  private readonly apiKey: string;
  private readonly privateSeed: Uint8Array;

  private tradingClient: ExnessClient | null = null;
  private accessPointUrl: string | null = null;
  private ticksClient: ExnessTicksClient | null = null;
  private eventsClient: ExnessEventsClient | null = null;

  private cachedAccount: AccountSnapshot | null = null;
  private cachedInstrument: InstrumentSpec | null = null;
  private cachedPositions: BrokerPositionState[] = [];
  private resolvedSymbol = 'XAUUSD';
  private bidAskCandlesSupported = false;
  private pointDigits = 3;
  private executionMode: 'market' | 'instant' = 'market';
  private restRateLimitPerMin = 900;
  private connected = false;
  private cooldownUntilMs = 0;
  private lastSnapshotSyncAt = 0;
  private lastAccountDetailsSyncAt = 0;
  private lastLimitsSyncAt = 0;
  private lastInstrumentSyncAt = 0;
  private rateLimitStrikes = 0;
  private marketClosed = false;
  private marketClosedReason: string | null = null;
  private lastApiError: string | null = null;
  private cachedAcctDetails: unknown = null;
  private refreshPromise: Promise<void> | null = null;
  private claimedPositionIds = new Set<string>();

  private pendingTransactions = new Map<
    string,
    { status: string; positionId?: string; dealPrice?: number; profit?: number; commission?: number; error?: string }
  >();

  constructor(accountId: string, apiUrl: string, apiToken: string, apiSecretHex: string) {
    super();
    this.accountId = accountId.trim();
    this.discoveryBaseUrl = normalizeBaseUrl(apiUrl);
    this.apiKey = apiToken.trim();
    this.privateSeed = extractEd25519Seed(apiSecretHex);
  }

  private parseRetryAfterMs(err: unknown): number | null {
    if (!err || typeof err !== 'object') return null;
    const anyErr = err as {
      retryAfter?: number | string;
      retry_after?: number | string;
      headers?: Record<string, string | undefined>;
      response?: { headers?: Record<string, string | undefined> };
      message?: string;
      error_message?: string;
    };
    const rawHeader =
      anyErr.retryAfter ??
      anyErr.retry_after ??
      anyErr.headers?.['retry-after'] ??
      anyErr.headers?.['Retry-After'] ??
      anyErr.response?.headers?.['retry-after'] ??
      anyErr.response?.headers?.['Retry-After'];
    if (rawHeader !== undefined && rawHeader !== null) {
      const asNum = Number(rawHeader);
      if (Number.isFinite(asNum) && asNum > 0) {
        return Math.round(asNum * 1000);
      }
      const parsedDate = Date.parse(String(rawHeader));
      if (Number.isFinite(parsedDate) && parsedDate > Date.now()) {
        return parsedDate - Date.now();
      }
    }
    const text = `${anyErr.error_message || ''} ${anyErr.message || ''}`;
    const match = text.match(/retry[- ]after[:\s]+(\d+)\s*(?:s|sec|seconds)?/i);
    if (match && Number(match[1]) > 0) {
      return Number(match[1]) * 1000;
    }
    return null;
  }

  private computeRateLimitCooldownMs(err: unknown): number {
    const retryAfterMs = this.parseRetryAfterMs(err);
    if (retryAfterMs !== null && retryAfterMs > 0) {
      return Math.min(600_000, retryAfterMs + 750);
    }
    this.rateLimitStrikes = Math.min(this.rateLimitStrikes + 1, 6);
    const baseMs = Math.min(300_000, 15_000 * Math.pow(2, this.rateLimitStrikes - 1));
    const jitter = Math.round((Math.random() - 0.3) * 0.25 * baseMs);
    return Math.max(8_000, Math.min(300_000, baseMs + jitter));
  }

  private classifyAndRecordError(err: unknown, context: string): void {
    const msg =
      err instanceof ExnessApiError
        ? `Exness ${err.httpStatus} (${err.code}): ${err.error_message || err.message}`
        : err instanceof Error
        ? err.message
        : String(err);
    this.lastApiError = `${context}: ${msg}`;

    if (err instanceof ExnessApiError) {
      const code = Number(err.code);
      if (err.httpStatus === 429 || code === 3015 || code === 1) {
        const waitMs = this.computeRateLimitCooldownMs(err);
        this.cooldownUntilMs = Math.max(this.cooldownUntilMs, Date.now() + waitMs);
        appendAuditLog(
          'WARN',
          'EXNESS_RATE_LIMIT',
          `HTTP ${err.httpStatus} / code ${code} in ${context} — backing off ${Math.ceil(waitMs / 1000)}s`,
          msg
        );
        this.emit('rate_limit', {
          cooldownUntilMs: this.cooldownUntilMs,
          waitMs,
          httpStatus: err.httpStatus,
          code,
          message: msg,
        });
        return;
      }

      if (
        code === 4001 ||
        code === 4002 ||
        code === 4003 ||
        code === 4004 ||
        /market.*clos|session.*clos|no.*quote|trade.*disabled/i.test(msg)
      ) {
        this.marketClosed = true;
        this.marketClosedReason = msg;
        this.emit('market_closed', { reason: msg, code });
        return;
      }

      if (err.httpStatus === 401 || err.httpStatus === 403 || code === 1000 || code === 1001 || code === 1002) {
        this.connected = false;
        this.emit('connection_lost', { reason: `Session/auth error: ${msg}`, authExpired: true });
        return;
      }
    }

    if (/ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|fetch failed|socket|network|timeout|502|503|504/i.test(msg)) {
      this.connected = false;
      this.emit('connection_lost', { reason: msg, authExpired: false });
    }
  }

  isRateLimited(): boolean {
    if (this.cooldownUntilMs > 0 && Date.now() >= this.cooldownUntilMs) {
      this.cooldownUntilMs = 0;
      this.rateLimitStrikes = 0;
      appendAuditLog(
        'INFO',
        'EXNESS_LIMIT_REFRESH',
        'Exness API rate-limit cooldown expired — ready to refresh limits and reconnect'
      );
    }
    return Date.now() < this.cooldownUntilMs;
  }

  getCooldownUntilMs(): number {
    return this.isRateLimited() ? this.cooldownUntilMs : 0;
  }

  getCooldownRemainingSec(): number {
    return Math.max(0, Math.ceil((this.cooldownUntilMs - Date.now()) / 1000));
  }

  getRestRateLimitPerMin(): number {
    return this.restRateLimitPerMin;
  }

  getMarketClosedState(): { closed: boolean; reason: string | null } {
    return { closed: this.marketClosed, reason: this.marketClosedReason };
  }

  async autoRefreshLimitsAndConnection(force = false): Promise<boolean> {
    if (this.isRateLimited()) {
      return false;
    }
    const now = Date.now();
    if (!force && this.connected && this.tradingClient && now - this.lastLimitsSyncAt < 60_000) {
      return true;
    }
    try {
      if (!this.connected || !this.tradingClient) {
        return await this.connect();
      }
      await this.syncLimits(true);
      await this.refreshSnapshot(true);
      if (now - this.lastInstrumentSyncAt > 120_000) {
        await this.getInstrumentSpec(this.resolvedSymbol).catch(() => {});
      }
      this.marketClosed = false;
      this.marketClosedReason = null;
      this.rateLimitStrikes = 0;
      this.connected = true;
      return true;
    } catch (err) {
      this.classifyAndRecordError(err, 'autoRefreshLimitsAndConnection');
      return false;
    }
  }

  isConnectionHealthy(): boolean {
    return this.connected && !this.isRateLimited() && this.tradingClient !== null;
  }

  getAccessPoint(): string | null {
    return this.accessPointUrl;
  }

  getResolvedSymbol(): string {
    return this.resolvedSymbol;
  }

  isBidAskCandlesSupported(): boolean {
    return this.bidAskCandlesSupported;
  }

  getCachedInstrumentSpec(): InstrumentSpec | null {
    return this.cachedInstrument ? { ...this.cachedInstrument } : null;
  }

  private normalizePrice(value: number): string {
    return Number(value).toFixed(this.pointDigits);
  }

  private getVolumeDecimals(step = this.cachedInstrument?.volumeStep || 0.01): number {
    if (!Number.isFinite(step) || step <= 0 || step >= 1) return 2;
    const str = step.toFixed(6).replace(/0+$/, '');
    const dot = str.indexOf('.');
    return dot >= 0 ? Math.max(2, Math.min(4, str.length - dot - 1)) : 2;
  }

  private formatVolume(volume: number, step = this.cachedInstrument?.volumeStep || 0.01): string {
    const decimals = this.getVolumeDecimals(step);
    return Number(volume).toFixed(decimals);
  }

  async connect(): Promise<boolean> {
    if (this.isRateLimited()) {
      throw new Error(`Exness API cooldown active (${this.getCooldownRemainingSec()}s remaining)`);
    }

    const discoveryClient = new ExnessClient({
      baseUrl: this.discoveryBaseUrl,
      auth: {
        type: 'signed',
        apiKey: this.apiKey,
        privateKey: this.privateSeed,
      },
      clockOffsetMs: getKv<number>('exness_clock_offset_ms', 0),
    });

    try {
      const ap = await discoveryClient.configuration.getTradingAccessPoint(this.accountId as never);
      const clockOffsetMs = discoveryClient.getClockOffsetMs();
      setKv('exness_clock_offset_ms', clockOffsetMs);
      this.accessPointUrl = ap.access_point.startsWith('http')
        ? ap.access_point
        : `https://${ap.access_point}`;

      this.tradingClient = new ExnessClient({
        baseUrl: this.accessPointUrl,
        auth: {
          type: 'signed',
          apiKey: this.apiKey,
          privateKey: this.privateSeed,
        },
        clockOffsetMs,
      });

      // 1. Dynamically discover the exact XAUUSD instrument identifier on this Exness account
      try {
        const listRes = await this.tradingClient.configuration.getAvailableInstrumentList(
          this.accountId as never
        );
        const instruments = listRes.instruments || [];
        const exactMatch = instruments.find((s) => String(s).toUpperCase() === 'XAUUSD');
        const prefixMatch = instruments.find((s) => String(s).toUpperCase().startsWith('XAUUSD'));
        const goldMatch = instruments.find((s) => String(s).toUpperCase().includes('XAUUSD'));
        this.resolvedSymbol = String(exactMatch || prefixMatch || goldMatch || 'XAUUSD');
      } catch {
        this.resolvedSymbol = 'XAUUSD';
      }

      await this.getInstrumentSpec(this.resolvedSymbol);
      await this.syncLimits();
      await this.refreshSnapshot();
      await this.startWebSockets();

      this.connected = true;
      this.marketClosed = false;
      this.marketClosedReason = null;
      this.rateLimitStrikes = 0;
      this.cooldownUntilMs = 0;
      appendAuditLog(
        'INFO',
        'EXNESS_API',
        `Connected to Exness Direct API (${this.accessPointUrl}) for account ${this.accountId} (${this.resolvedSymbol})`,
        `ClockOffset=${clockOffsetMs}ms, RestLimit=${this.restRateLimitPerMin}/min, Digits=${this.pointDigits}`
      );
      return true;
    } catch (err) {
      this.connected = false;
      this.classifyAndRecordError(err, 'connect');
      throw err;
    }
  }

  disconnect(): void {
    this.ticksClient?.disconnect();
    this.eventsClient?.disconnect();
    this.ticksClient = null;
    this.eventsClient = null;
    this.connected = false;
  }

  private async syncLimits(force = false): Promise<void> {
    if (!this.tradingClient || this.isRateLimited()) return;
    if (!force && Date.now() - this.lastLimitsSyncAt < 60_000) return;
    try {
      const limits = await this.tradingClient.configuration.getLimits(this.accountId as never);
      const parsed = parseRestRateLimitPerMin(limits.limits?.rest?.global_account_rate);
      if (parsed.perMin !== null) {
        this.restRateLimitPerMin = parsed.perMin;
      }
      this.lastLimitsSyncAt = Date.now();
    } catch (err) {
      this.classifyAndRecordError(err, 'syncLimits');
    }
  }

  private async startWebSockets(): Promise<void> {
    if (!this.tradingClient) return;

    this.ticksClient?.disconnect();
    this.eventsClient?.disconnect();

    const ticks = this.tradingClient.createTicksClient(this.accountId as never);
    const events = this.tradingClient.createEventsClient(this.accountId as never);

    ticks.on('tick', (rawTick) => {
      this.marketClosed = false;
      this.marketClosedReason = null;
      const bid = Number(rawTick.bid);
      const ask = Number(rawTick.ask);
      const ts = rawTick.timestamp ? Date.parse(rawTick.timestamp) : Date.now();
      const latency = Number.isFinite(ts) ? Math.max(1, Math.min(2000, Date.now() - ts)) : 10;
      this.emit('tick', {
        instrument: rawTick.instrument,
        bid,
        ask,
        latencyMs: latency,
      });
    });

    ticks.on('error', (err) => {
      const code = Number((err as { code?: number | string })?.code);
      if (code === 3000) {
        appendAuditLog('INFO', 'EXNESS_WS_TICKS', 'Switched Exness ticks subscription to streams mode');
        return;
      }
      appendAuditLog('WARN', 'EXNESS_WS_TICKS', `Ticks WS message error: ${JSON.stringify(err)}`);
    });

    events.on('trading_state_snapshot', (evt) => {
      this.applyTradingSnapshot(evt.payload);
    });

    events.on('account_state_event', (evt) => {
      if (this.cachedAccount && evt.payload?.account_state) {
        const s = evt.payload.account_state;
        const bal = Number(s.balance);
        const eq = Number(s.equity);
        const used = Number(s.used_margin);
        this.cachedAccount.balance = bal;
        this.cachedAccount.equity = eq;
        this.cachedAccount.usedMargin = used;
        this.cachedAccount.freeMargin = Number(Math.max(0, eq - used).toFixed(2));
        this.cachedAccount.marginLevel = used > 0 ? Number(((eq / used) * 100).toFixed(2)) : 0;
        this.cachedAccount.lastSyncedAt = Date.now();
      }
    });

    events.on('transaction_event', (evt) => {
      const opId = evt.operation_id || evt.client_request_id || '';
      if (opId) {
        const deal = evt.payload?.deals?.[0];
        this.pendingTransactions.set(String(opId), {
          status: evt.status || 'success',
          positionId: deal?.position_id || evt.payload?.positions?.[0]?.position_id,
          dealPrice: deal?.price ? Number(deal.price) : undefined,
          profit: deal?.profit?.amount ? Number(deal.profit.amount) : undefined,
          commission: deal?.commission ? Number(deal.commission) : undefined,
          error: evt.error_message,
        });
      }
      if (evt.payload?.positions) {
        // Trigger coalesced snapshot refresh when positions mutate
        this.refreshSnapshot(false).catch(() => {});
      }
    });

    events.on('reconnected', () => {
      appendAuditLog('INFO', 'EXNESS_WS_EVENTS', 'Events WebSocket reconnected — reconciling snapshot');
      this.refreshSnapshot().catch(() => {});
    });

    events.on('instrument_event', (evt) => {
      const cond = evt.payload;
      if (!cond || (cond.instrument !== this.resolvedSymbol && !String(cond.instrument || '').toUpperCase().startsWith('XAUUSD'))) {
        return;
      }
      const spec = this.parseInstrumentCondition(cond, cond.instrument || this.resolvedSymbol);
      this.cachedInstrument = spec;
      this.lastInstrumentSyncAt = Date.now();
      this.emit('instrument_updated', spec);
    });

    events.on('error', (err) => {
      appendAuditLog('WARN', 'EXNESS_WS_EVENTS', `Events WS message error: ${JSON.stringify(err)}`);
    });

    await ticks.connect();
    ticks.subscribe('sub-xauusd-ticks', [this.resolvedSymbol as never]);

    await events.connect();
    events.subscribeTransactions('sub-tx');
    events.subscribeAccountState('sub-acct');

    this.ticksClient = ticks;
    this.eventsClient = events;
  }

  async fetchHistoricalCandles(timeframe: Timeframe, count = 150): Promise<Candle[]> {
    if (!this.tradingClient || this.isRateLimited()) return [];
    const now = new Date();
    const lookbackMin =
      timeframe === 'M1'
        ? 240
        : timeframe === 'M3'
        ? 600
        : timeframe === 'M5'
        ? 1000
        : timeframe === 'M10'
        ? 2000
        : timeframe === 'M15'
        ? 3000
        : timeframe === 'H1'
        ? 7200
        : 28800;
    const from = new Date(now.getTime() - lookbackMin * 60_000).toISOString();

    let res;
    try {
      res = await this.tradingClient.marketData.getCandleHistory(this.accountId as never, {
        instrument: this.resolvedSymbol as never,
        timeframe,
        from,
        count,
        price_type: 'both',
      });
    } catch {
      res = await this.tradingClient.marketData.getCandleHistory(this.accountId as never, {
        instrument: this.resolvedSymbol as never,
        timeframe,
        from,
        count,
        price_type: 'bid',
      });
    }

    const parseTime = (raw: string | number): number => {
      if (typeof raw === 'number') return raw < 1e12 ? raw * 1000 : raw;
      const ms = Date.parse(raw);
      return Number.isFinite(ms) ? ms : 0;
    };

    const parsed = (res.candles || [])
      .map((c) => {
        const time = parseTime(c.time as string | number);
        if ('open' in c) {
          return {
            timeframe,
            time,
            open: Number(c.open),
            high: Number(c.high),
            low: Number(c.low),
            close: Number(c.close),
            volume: Number(c.volume || 0),
          };
        }
        const askOpen = c.ask?.open ? Number(c.ask.open) : undefined;
        const askHigh = c.ask?.high ? Number(c.ask.high) : undefined;
        const askLow = c.ask?.low ? Number(c.ask.low) : undefined;
        const askClose = c.ask?.close ? Number(c.ask.close) : undefined;
        if (askClose !== undefined) {
          this.bidAskCandlesSupported = true;
        }
        return {
          timeframe,
          time,
          open: Number(c.bid?.open ?? 0),
          high: Number(c.bid?.high ?? 0),
          low: Number(c.bid?.low ?? 0),
          close: Number(c.bid?.close ?? 0),
          volume: Number(c.volume || 0),
          askOpen,
          askHigh,
          askLow,
          askClose,
        };
      })
      .filter((c) => c.time > 0 && c.close > 0)
      .sort((a, b) => a.time - b.time);
    return parsed;
  }

  private applyTradingSnapshot(snap: {
    account_state: { balance: string; equity: string; used_margin: string };
    orders?: Array<{
      position_id?: string;
      order_type?: string;
      stop_loss_price?: string | null;
      take_profit_price?: string | null;
    }>;
    positions?: Array<{
      position_id: string;
      direction: 'buy' | 'sell';
      instrument: string;
      volume: string;
      state: string;
      open_price?: string;
      commission?: string;
      swap?: string;
    }>;
  }): void {
    const bal = Number(snap.account_state.balance);
    const eq = Number(snap.account_state.equity);
    const used = Number(snap.account_state.used_margin);

    if (this.cachedAccount) {
      this.cachedAccount.balance = bal;
      this.cachedAccount.equity = eq;
      this.cachedAccount.usedMargin = used;
      this.cachedAccount.freeMargin = Number(Math.max(0, eq - used).toFixed(2));
      this.cachedAccount.marginLevel = used > 0 ? Number(((eq / used) * 100).toFixed(2)) : 0;
      this.cachedAccount.lastSyncedAt = Date.now();
    }

    const sltpByPos = new Map<string, { sl: number; tp: number }>();
    for (const o of snap.orders || []) {
      if (o.position_id) {
        sltpByPos.set(o.position_id, {
          sl: o.stop_loss_price ? Number(o.stop_loss_price) : 0,
          tp: o.take_profit_price ? Number(o.take_profit_price) : 0,
        });
      }
    }

    this.cachedPositions = (snap.positions || [])
      .filter((p) => p.state === 'open')
      .map((p) => {
        const sltp = sltpByPos.get(p.position_id);
        return {
          brokerOrderId: p.position_id,
          symbol: p.instrument,
          direction: p.direction === 'buy' ? 'BUY' : 'SELL',
          volume: Number(p.volume),
          entryPrice: Number(p.open_price || 0),
          currentPrice: Number(p.open_price || 0),
          stopLoss: sltp?.sl || 0,
          takeProfit: sltp?.tp || 0,
          profit: 0,
          swap: Number(p.swap || 0),
          commission: Math.abs(Number(p.commission || 0)),
          comment: '',
        };
      });
    this.lastSnapshotSyncAt = Date.now();
  }

  private async refreshSnapshot(force = true): Promise<void> {
    if (!this.tradingClient) return;
    if (!force && Date.now() - this.lastSnapshotSyncAt < 800) {
      return;
    }
    if (this.refreshPromise) {
      return this.refreshPromise;
    }
    this.refreshPromise = (async () => {
      try {
        if (!this.tradingClient) return;
        const needDetails =
          !this.cachedAcctDetails || Date.now() - this.lastAccountDetailsSyncAt > 300_000;
        const [acctDetails, snap] = await Promise.all([
          needDetails
            ? this.tradingClient.configuration.getAccountDetails(this.accountId as never)
            : Promise.resolve(this.cachedAcctDetails as Awaited<ReturnType<ExnessClient['configuration']['getAccountDetails']>>),
          this.tradingClient.trading.getTradingStateSnapshot(this.accountId as never),
        ]);
        if (needDetails) {
          this.cachedAcctDetails = acctDetails;
          this.lastAccountDetailsSyncAt = Date.now();
        }

        const rawAcct = acctDetails as unknown as {
          account_id?: string;
          account_name?: string;
          account_type?: string;
          stream_id?: string;
          is_demo?: boolean;
          currency?: string;
          leverage?: string | number;
          execution_mode?: string;
          settings?: { currency?: string; leverage?: string | number; execution_mode?: string };
        };
        const rawSnapAcct = snap.account_state as unknown as {
          balance: string;
          equity: string;
          used_margin: string;
          leverage?: string | number;
        };

        const execMode = rawAcct.settings?.execution_mode || rawAcct.execution_mode || 'market';
        this.executionMode = execMode === 'instant' ? 'instant' : 'market';

        const bal = Number(snap.account_state.balance);
        const eq = Number(snap.account_state.equity);
        const used = Number(snap.account_state.used_margin);
        const currency = rawAcct.settings?.currency || rawAcct.currency || 'USD';
        const leverage = Number(
          rawAcct.settings?.leverage || rawAcct.leverage || rawSnapAcct.leverage || 2000
        );
        const isDemo =
          typeof rawAcct.is_demo === 'boolean'
            ? rawAcct.is_demo
            : (rawAcct.account_name || '').toLowerCase().includes('demo') ||
              (rawAcct.account_name || '').toLowerCase().includes('trial') ||
              (rawAcct.stream_id || '').toLowerCase().includes('trial');

        this.cachedAccount = {
          accountId: String((acctDetails as { account_id?: string }).account_id || this.accountId),
          broker: 'Exness',
          server: this.accessPointUrl || this.discoveryBaseUrl,
          adapterName: this.name,
          currency,
          balance: bal,
          equity: eq,
          freeMargin: Number(Math.max(0, eq - used).toFixed(2)),
          usedMargin: used,
          marginLevel: used > 0 ? Number(((eq / used) * 100).toFixed(2)) : 0,
          leverage,
          isDemo,
          connected: true,
          lastSyncedAt: Date.now(),
        };

        this.applyTradingSnapshot(snap);
        this.rateLimitStrikes = 0;
        this.connected = true;
      } catch (err) {
        this.classifyAndRecordError(err, 'refreshSnapshot');
        throw err;
      } finally {
        this.refreshPromise = null;
      }
    })();
    return this.refreshPromise;
  }

  async getAccountInfo(): Promise<AccountSnapshot> {
    if (!this.cachedAccount) {
      await this.refreshSnapshot();
    }
    return this.cachedAccount
      ? { ...this.cachedAccount }
      : {
        accountId: this.accountId,
        broker: 'Exness',
        server: this.accessPointUrl || this.discoveryBaseUrl,
        adapterName: this.name,
        currency: 'USD',
        balance: 0,
        equity: 0,
        freeMargin: 0,
        usedMargin: 0,
        marginLevel: 0,
        leverage: 2000,
        isDemo: false,
        connected: this.connected,
        lastSyncedAt: Date.now(),
      };
  }

  private parseInstrumentCondition(
    cond: {
      instrument?: string;
      description?: string;
      point_digits?: number;
      contract_size?: string | null;
      volume_min?: string | null;
      volume_max?: string | null;
      volume_step?: string | null;
      margin_percent?: string | null;
      calc_mode?: string;
      trade_mode?: string;
      exec_mode?: string;
      swap_long?: string | null;
      swap_short?: string | null;
      commission_settings?: { commission_value?: { amount?: string } };
      stops_level?: number | string;
      stop_level?: number | string;
    },
    fallbackSymbol: string
  ): InstrumentSpec {
    const resolved = cond.instrument || fallbackSymbol;
    this.pointDigits = resolved.toUpperCase().includes('XAUUSD')
      ? Math.max(3, cond.point_digits ?? 3)
      : (cond.point_digits ?? 2);
    if (cond.exec_mode === 'instant' || cond.exec_mode === 'market') {
      this.executionMode = cond.exec_mode;
    }
    const rawStops = cond.stops_level ?? cond.stop_level;
    const stopsLevelPoints =
      rawStops !== undefined && rawStops !== null && Number.isFinite(Number(rawStops))
        ? Math.max(0, Math.round(Number(rawStops)))
        : 20;
    const rawMarginPct =
      cond.margin_percent !== undefined && cond.margin_percent !== null && Number(cond.margin_percent) > 0
        ? Number(cond.margin_percent)
        : 1;
    // Exness Public Trader API reports margin_percent as a multiplier ratio ("1" = 100% standard margin),
    // verified live against Demo 11001308369 ($3.68 used margin for 0.01L XAUUSD @ 3679.542, 1:1000).
    const marginPercent = rawMarginPct <= 10 ? rawMarginPct * 100 : rawMarginPct;
    return {
      symbol: resolved,
      description: cond.description || 'Gold vs US Dollar',
      digits: this.pointDigits,
      tickSize: Number(Math.pow(10, -this.pointDigits).toFixed(this.pointDigits)),
      contractSize: Number(cond.contract_size || 100),
      volumeMin: Number(cond.volume_min || 0.01),
      volumeMax: Number(cond.volume_max || 100),
      volumeStep: Number(cond.volume_step || 0.01),
      commissionPerLotRoundTurn: Number(cond.commission_settings?.commission_value?.amount || 0),
      swapLongPerLot: Number(cond.swap_long || 0),
      swapShortPerLot: Number(cond.swap_short || 0),
      stopsLevelPoints,
      marginPercent,
      calcMode: cond.calc_mode || 'cfd_leverage',
      tradeMode: cond.trade_mode || 'enabled',
      execMode: cond.exec_mode || this.executionMode,
    };
  }

  async getInstrumentSpec(symbol: string): Promise<InstrumentSpec> {
    if (!this.tradingClient) {
      throw new Error('Exness trading client not connected');
    }
    const targetSym = symbol === 'XAUUSD' ? this.resolvedSymbol : symbol;
    const cond = await this.tradingClient.configuration.getInstrumentCondition(
      this.accountId as never,
      targetSym as never
    );
    const spec = this.parseInstrumentCondition(
      cond as unknown as Parameters<ExnessPublicApiAdapter['parseInstrumentCondition']>[0],
      targetSym
    );
    this.cachedInstrument = spec;
    this.lastInstrumentSyncAt = Date.now();
    this.emit('instrument_updated', spec);
    return spec;
  }

  async getOpenPositions(forceRefresh = false): Promise<BrokerPositionState[]> {
    if (
      this.tradingClient &&
      !this.isRateLimited() &&
      ((forceRefresh && Date.now() - this.lastSnapshotSyncAt > 400) ||
        Date.now() - this.lastSnapshotSyncAt > 5_000)
    ) {
      try {
        await this.refreshSnapshot(forceRefresh);
      } catch {
        // return latest cached positions on transient rate limit
      }
    }
    return this.cachedPositions.map((p) => ({ ...p }));
  }

  private async waitForOperationConfirmation(
    operationId: string | undefined,
    timeoutMs = 8000
  ): Promise<{ confirmed: boolean; error?: string }> {
    if (!this.tradingClient || !operationId) return { confirmed: false, error: 'Missing operation_id' };
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const tx = this.pendingTransactions.get(operationId);
      if (tx) {
        if (tx.status === 'success') return { confirmed: true };
        return { confirmed: false, error: tx.error || `Transaction ${tx.status}` };
      }

      try {
        const op = await this.tradingClient.trading.getOperationStatus(
          this.accountId as never,
          operationId as never
        );
        if (op.status === 'confirmed') {
          // Give WebSocket transaction_event up to 60ms to deliver exact position_id before snapshot fallback
          if (!this.pendingTransactions.get(operationId)?.positionId) {
            await new Promise((r) => setTimeout(r, 60));
          }
          return { confirmed: true };
        }
        if (op.status === 'rejected' || op.status === 'failed') {
          return { confirmed: false, error: op.error_message || op.status };
        }
      } catch (err) {
        if (err instanceof ExnessApiError && (err.httpStatus === 429 || Number(err.code) === 3015)) {
          await new Promise((r) => setTimeout(r, 400));
          continue;
        }
      }
      await new Promise((r) => setTimeout(r, 60));
    }

    return { confirmed: false, error: 'Timed out waiting for Exness operation confirmation' };
  }

  async executeMarketOrder(
    req: OrderExecutionRequest,
    currentTick: MarketTick
  ): Promise<OrderExecutionConfirmation> {
    if (!this.tradingClient) {
      throw new Error('Exness trading client not initialized');
    }
    if (this.isRateLimited()) {
      return {
        confirmed: false,
        executionId: req.executionId,
        brokerOrderId: '',
        brokerDealId: '',
        fillPrice: 0,
        commission: 0,
        timestamp: Date.now(),
        error: `Exness rate-limit cooldown active (${this.getCooldownRemainingSec()}s)`,
      };
    }

    const spec = this.cachedInstrument;
    if (spec) {
      if (
        spec.tradeMode === 'disabled' ||
        spec.tradeMode === 'trading_disabled' ||
        spec.tradeMode === 'close_only'
      ) {
        return {
          confirmed: false,
          executionId: req.executionId,
          brokerOrderId: '',
          brokerDealId: '',
          fillPrice: 0,
          commission: 0,
          timestamp: Date.now(),
          error: `Exness instrument ${spec.symbol} trade_mode=${spec.tradeMode} does not allow new orders`,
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
          error: `Invalid order volume ${req.volume} vs Exness spec (min=${spec.volumeMin}, max=${spec.volumeMax}, step=${spec.volumeStep})`,
        };
      }
      const refPrice = req.direction === 'BUY' ? currentTick.ask : currentTick.bid;
      const minStopDist = spec.stopsLevelPoints * spec.tickSize;
      if (req.stopLoss > 0) {
        const dist = req.direction === 'BUY' ? refPrice - req.stopLoss : req.stopLoss - refPrice;
        if (dist < minStopDist - 1e-9) {
          return {
            confirmed: false,
            executionId: req.executionId,
            brokerOrderId: '',
            brokerDealId: '',
            fillPrice: 0,
            commission: 0,
            timestamp: Date.now(),
            error: `StopLoss ${req.stopLoss} violates Exness stops_level (${spec.stopsLevelPoints} pts)`,
          };
        }
      }
      if (req.takeProfit > 0) {
        const dist = req.direction === 'BUY' ? req.takeProfit - refPrice : refPrice - req.takeProfit;
        if (dist < minStopDist - 1e-9) {
          return {
            confirmed: false,
            executionId: req.executionId,
            brokerOrderId: '',
            brokerDealId: '',
            fillPrice: 0,
            commission: 0,
            timestamp: Date.now(),
            error: `TakeProfit ${req.takeProfit} violates Exness stops_level (${spec.stopsLevelPoints} pts)`,
          };
        }
      }
      if (this.cachedAccount) {
        const leverage = Math.max(1, this.cachedAccount.leverage || 2000);
        const marginFactor = spec.marginPercent && spec.marginPercent > 0 ? spec.marginPercent / 100 : 1;
        const estReqMargin =
          ((req.volume * spec.contractSize * refPrice) / leverage) * marginFactor;
        if (this.cachedAccount.freeMargin + 1e-6 < estReqMargin) {
          return {
            confirmed: false,
            executionId: req.executionId,
            brokerOrderId: '',
            brokerDealId: '',
            fillPrice: 0,
            commission: 0,
            timestamp: Date.now(),
            error: `Insufficient Exness free margin ($${this.cachedAccount.freeMargin.toFixed(2)} < required $${estReqMargin.toFixed(2)})`,
          };
        }
      }
    }

    const preOrderIds = new Set(this.cachedPositions.map((p) => p.brokerOrderId));

    const symbolToTrade =
      req.symbol === 'XAUUSD' && this.resolvedSymbol ? this.resolvedSymbol : req.symbol;
    const payload: {
      instrument: never;
      side: 'buy' | 'sell';
      volume: string;
      price?: string;
      deviation?: never;
      stop_loss_price?: string;
      take_profit_price?: string;
      comment: string;
    } = {
      instrument: symbolToTrade as never,
      side: req.direction === 'BUY' ? 'buy' : 'sell',
      volume: this.formatVolume(req.volume),
      comment: req.executionId.slice(0, 31),
    };
    if (this.executionMode === 'instant') {
      payload.price = this.normalizePrice(
        req.direction === 'BUY' ? currentTick.ask : currentTick.bid
      );
      payload.deviation = (req.maxSlippagePoints * Math.pow(10, -this.pointDigits)).toFixed(
        this.pointDigits
      ) as never;
    }
    if (req.stopLoss > 0) {
      payload.stop_loss_price = this.normalizePrice(req.stopLoss);
    }
    if (req.takeProfit > 0) {
      payload.take_profit_price = this.normalizePrice(req.takeProfit);
    }

    let ack;
    try {
      ack = await this.tradingClient.trading.openPosition(
        this.accountId as never,
        payload,
        req.executionId as never
      );
    } catch (err) {
      this.classifyAndRecordError(err, 'executeMarketOrder');
      const msg =
        err instanceof ExnessApiError
          ? `Exness ${err.httpStatus} (${err.code ?? 'API_ERROR'}): ${err.message}`
          : err instanceof Error
          ? err.message
          : String(err);
      appendAuditLog('ERROR', 'EXNESS_OPEN', `openPosition failed for ${req.executionId}`, msg);
      return {
        confirmed: false,
        executionId: req.executionId,
        brokerOrderId: '',
        brokerDealId: '',
        fillPrice: 0,
        commission: 0,
        timestamp: Date.now(),
        error: msg,
      };
    }

    const conf = await this.waitForOperationConfirmation(ack.operation_id);
    if (!conf.confirmed) {
      return {
        confirmed: false,
        executionId: req.executionId,
        brokerOrderId: '',
        brokerDealId: ack.operation_id || '',
        fillPrice: 0,
        commission: 0,
        timestamp: Date.now(),
        error: conf.error || 'Operation not confirmed',
      };
    }

    let tx = ack.operation_id ? this.pendingTransactions.get(ack.operation_id) : undefined;
    if (tx?.positionId) {
      // Background coalesced snapshot refresh; WebSocket transaction_event already confirmed positionId
      this.refreshSnapshot(false).catch(() => {});
      const existing = this.cachedPositions.find((p) => p.brokerOrderId === tx?.positionId);
      const fillPrice =
        tx.dealPrice ||
        existing?.entryPrice ||
        (req.direction === 'BUY' ? currentTick.ask : currentTick.bid);
      const commission = tx.commission ? Math.abs(tx.commission) : existing?.commission || 0;
      this.claimedPositionIds.add(tx.positionId);
      return {
        confirmed: true,
        executionId: req.executionId,
        brokerOrderId: tx.positionId,
        brokerDealId: ack.operation_id || tx.positionId,
        fillPrice,
        commission,
        timestamp: Date.now(),
      };
    }

    await this.refreshSnapshot(false);
    tx = ack.operation_id ? this.pendingTransactions.get(ack.operation_id) : undefined;
    const matched =
      (tx?.positionId
        ? this.cachedPositions.find((p) => p.brokerOrderId === tx.positionId)
        : undefined) ||
      this.cachedPositions.find(
        (p) =>
          !preOrderIds.has(p.brokerOrderId) &&
          !this.claimedPositionIds.has(p.brokerOrderId) &&
          p.direction === req.direction &&
          Math.abs(p.volume - req.volume) < 0.001
      );

    if (!matched) {
      return {
        confirmed: false,
        executionId: req.executionId,
        brokerOrderId: '',
        brokerDealId: ack.operation_id || '',
        fillPrice: 0,
        commission: 0,
        timestamp: Date.now(),
        error: 'Operation confirmed but new position ID not found in reconciled snapshot',
      };
    }

    this.claimedPositionIds.add(matched.brokerOrderId);
    if (this.claimedPositionIds.size > 200) {
      const first = this.claimedPositionIds.values().next().value;
      if (first) this.claimedPositionIds.delete(first);
    }

    return {
      confirmed: true,
      executionId: req.executionId,
      brokerOrderId: matched.brokerOrderId,
      brokerDealId: ack.operation_id || matched.brokerOrderId,
      fillPrice: tx?.dealPrice || matched.entryPrice,
      commission: tx?.commission ? Math.abs(tx.commission) : matched.commission,
      timestamp: Date.now(),
    };
  }

  async modifyPosition(brokerOrderId: string, stopLoss: number, takeProfit: number): Promise<boolean> {
    if (!this.tradingClient) return false;
    const ack = await this.tradingClient.trading.placePendingOrder(
      this.accountId as never,
      {
        type: 'sltp',
        position_id: brokerOrderId as never,
        stop_loss_price: stopLoss > 0 ? this.normalizePrice(stopLoss) : undefined,
        take_profit_price: takeProfit > 0 ? this.normalizePrice(takeProfit) : undefined,
      },
      `SLTP-${brokerOrderId}-${Date.now()}` as never
    );
    const conf = await this.waitForOperationConfirmation(ack.operation_id);
    return conf.confirmed;
  }

  async closePosition(
    pos: PositionRecord,
    currentTick: MarketTick
  ): Promise<ClosePositionConfirmation> {
    if (!this.tradingClient) {
      throw new Error('Exness trading client not initialized');
    }

    const closeParams: { volume: string; price?: string } = {
      volume: this.formatVolume(pos.volume),
    };
    if (this.executionMode === 'instant') {
      closeParams.price = this.normalizePrice(
        pos.direction === 'BUY' ? currentTick.bid : currentTick.ask
      );
    }

    let ack;
    try {
      ack = await this.tradingClient.trading.closePosition(
        this.accountId as never,
        pos.brokerOrderId as never,
        closeParams,
        `CLOSE-${pos.executionId}-${Date.now()}` as never
      );
    } catch (err) {
      this.classifyAndRecordError(err, 'closePosition');
      const msg =
        err instanceof ExnessApiError
          ? `Exness ${err.httpStatus} (${err.code ?? 'API_ERROR'}): ${err.message}`
          : err instanceof Error
          ? err.message
          : String(err);
      appendAuditLog('ERROR', 'EXNESS_CLOSE', `closePosition failed for ${pos.brokerOrderId}`, msg);
      return {
        confirmed: false,
        executionId: pos.executionId,
        brokerOrderId: pos.brokerOrderId,
        closePrice: 0,
        realizedProfit: 0,
        swap: pos.swap,
        commission: pos.commission,
        timestamp: Date.now(),
        error: msg,
      };
    }

    const conf = await this.waitForOperationConfirmation(ack.operation_id);
    await this.refreshSnapshot();
    const stillOpen = this.cachedPositions.some((p) => p.brokerOrderId === pos.brokerOrderId);

    if (!conf.confirmed && stillOpen) {
      return {
        confirmed: false,
        executionId: pos.executionId,
        brokerOrderId: pos.brokerOrderId,
        closePrice: 0,
        realizedProfit: 0,
        swap: pos.swap,
        commission: pos.commission,
        timestamp: Date.now(),
        error: conf.error || 'Close operation not confirmed',
      };
    }

    if (stillOpen) {
      return {
        confirmed: false,
        executionId: pos.executionId,
        brokerOrderId: pos.brokerOrderId,
        closePrice: 0,
        realizedProfit: 0,
        swap: pos.swap,
        commission: pos.commission,
        timestamp: Date.now(),
        error: 'Position still open after close reconciliation',
      };
    }

    const tx = ack.operation_id ? this.pendingTransactions.get(ack.operation_id) : undefined;
    const rawClose = tx?.dealPrice || (pos.direction === 'BUY' ? currentTick.bid : currentTick.ask);
    return {
      confirmed: true,
      executionId: pos.executionId,
      brokerOrderId: pos.brokerOrderId,
      closePrice: Number(rawClose.toFixed(this.pointDigits)),
      realizedProfit: tx?.profit ?? pos.netProfit,
      swap: pos.swap,
      commission: tx?.commission ? Math.abs(tx.commission) : pos.commission,
      timestamp: Date.now(),
    };
  }
}
