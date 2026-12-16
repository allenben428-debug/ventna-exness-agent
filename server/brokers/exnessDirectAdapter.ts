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

  isRateLimited(): boolean {
    if (this.cooldownUntilMs > 0 && Date.now() >= this.cooldownUntilMs) {
      this.cooldownUntilMs = 0;
      appendAuditLog('INFO', 'EXNESS_LIMIT_REFRESH', 'Exness API rate-limit cooldown expired — automatically refreshing limits and reconnecting');
    }
    return Date.now() < this.cooldownUntilMs;
  }

  getCooldownRemainingSec(): number {
    return Math.max(0, Math.ceil((this.cooldownUntilMs - Date.now()) / 1000));
  }

  async autoRefreshLimitsAndConnection(): Promise<boolean> {
    if (this.cooldownUntilMs > 0 && Date.now() >= this.cooldownUntilMs) {
      this.cooldownUntilMs = 0;
    }
    try {
      await this.syncLimits();
      if (!this.connected || !this.tradingClient) {
        return await this.connect();
      }
      await this.refreshSnapshot(true);
      return true;
    } catch (err) {
      if (err instanceof ExnessApiError && err.httpStatus === 429) {
        this.cooldownUntilMs = Date.now() + 120_000;
      }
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

  private normalizePrice(value: number): string {
    return Number(value).toFixed(this.pointDigits);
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
      appendAuditLog(
        'INFO',
        'EXNESS_API',
        `Connected to Exness Direct API (${this.accessPointUrl}) for account ${this.accountId} (${this.resolvedSymbol})`,
        `ClockOffset=${clockOffsetMs}ms, RestLimit=${this.restRateLimitPerMin}/min, Digits=${this.pointDigits}`
      );
      return true;
    } catch (err) {
      this.connected = false;
      if (err instanceof ExnessApiError && err.httpStatus === 429) {
        this.cooldownUntilMs = Date.now() + 270_000;
      }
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

  private async syncLimits(): Promise<void> {
    if (!this.tradingClient) return;
    try {
      const limits = await this.tradingClient.configuration.getLimits(this.accountId as never);
      const parsed = parseRestRateLimitPerMin(limits.limits?.rest?.global_account_rate);
      if (parsed.perMin !== null) {
        this.restRateLimitPerMin = parsed.perMin;
      }
    } catch {
      // keep safe default rate limit
    }
  }

  private async startWebSockets(): Promise<void> {
    if (!this.tradingClient) return;

    this.ticksClient?.disconnect();
    this.eventsClient?.disconnect();

    const ticks = this.tradingClient.createTicksClient(this.accountId as never);
    const events = this.tradingClient.createEventsClient(this.accountId as never);

    ticks.on('tick', (rawTick) => {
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
    if (!this.tradingClient) return [];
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
        : 3000;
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
      } catch (err) {
        if (err instanceof ExnessApiError && (err.httpStatus === 429 || Number(err.code) === 3015)) {
          this.cooldownUntilMs = Date.now() + 8_000;
        }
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
    return (
      this.cachedAccount || {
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
      }
    );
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
    const resolved = cond.instrument || targetSym;
    this.pointDigits = resolved.toUpperCase().includes('XAUUSD')
      ? Math.max(3, cond.point_digits ?? 3)
      : (cond.point_digits ?? 2);
    const spec: InstrumentSpec = {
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
      stopsLevelPoints: 20,
    };
    this.cachedInstrument = spec;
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
      volume: req.volume.toFixed(2),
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
      volume: pos.volume.toFixed(2),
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
