import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { appendAuditLog, getCandles, saveCandles } from './db.ts';
import type { Candle, MarketTick, Timeframe } from './types.ts';

const TIMEFRAME_MS: Record<Timeframe, number> = {
  M1: 60_000,
  M3: 180_000,
  M5: 300_000,
  M10: 600_000,
  M15: 900_000,
  H1: 3_600_000,
  H4: 14_400_000,
};

export class MarketDataEngine extends EventEmitter {
  private ws: WebSocket | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pollFallbackTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private stopped = false;

  private latestTick: MarketTick | null = null;
  private recentTicks: MarketTick[] = [];
  private candles: Record<Timeframe, Candle[]> = {
    M1: [],
    M3: [],
    M5: [],
    M10: [],
    M15: [],
    H1: [],
    H4: [],
  };

  private connected = false;
  private externalExnessFeedActive = false;
  private sourceName = 'Kraken WS v2 (PAXG/USD Live Gold)';
  private resolvedSymbol = 'XAUUSD';
  private bidAskCandlesSupported = false;

  constructor() {
    super();
    for (const tf of ['M1', 'M3', 'M5', 'M10', 'M15', 'H1', 'H4'] as Timeframe[]) {
      this.candles[tf] = getCandles(tf, 180);
    }
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.bootstrapHistoricalCandles();
    this.connectWebSocket();
    this.pollFallbackTimer = setInterval(() => {
      if (this.stopped || this.externalExnessFeedActive) return;
      const age = this.latestTick ? Date.now() - this.latestTick.timestamp : Infinity;
      if (age > 8_000) {
        this.fetchRestTickerFallback().catch(() => {});
      }
    }, 5_000);
  }

  stop(): void {
    this.stopped = true;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.pollFallbackTimer) clearInterval(this.pollFallbackTimer);
    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws.close();
      this.ws = null;
    }
    this.connected = false;
  }

  setExternalExnessFeed(active: boolean, sourceLabel?: string, isConnected = true): void {
    this.externalExnessFeedActive = active;
    if (active) {
      this.connected = isConnected;
      this.sourceName = sourceLabel || `Exness Public API WebSocket (${this.resolvedSymbol})`;
    } else {
      this.sourceName = 'Kraken WS v2 (PAXG/USD Live Gold)';
    }
  }

  isExternalExnessFeedActive(): boolean {
    return this.externalExnessFeedActive;
  }

  async forceReconnect(): Promise<void> {
    if (this.stopped) {
      this.stopped = false;
    }
    await this.bootstrapHistoricalCandles();
    if (!this.externalExnessFeedActive) {
      if (this.ws) {
        try {
          this.ws.removeAllListeners();
          this.ws.terminate();
        } catch {
          // ignore
        }
        this.ws = null;
      }
      this.connectWebSocket();
    }
  }

  setInstrumentMeta(resolvedSymbol: string, bidAskCandlesSupported: boolean): void {
    if (resolvedSymbol) this.resolvedSymbol = resolvedSymbol;
    this.bidAskCandlesSupported = bidAskCandlesSupported;
  }

  seedExternalCandles(tf: Timeframe, bars: Candle[]): void {
    if (bars.length === 0) return;
    const dedup = new Map<number, Candle>();
    for (const c of bars) {
      if (c.time > 0 && c.close > 0) {
        dedup.set(c.time, { ...c, timeframe: tf });
      }
    }
    const sorted = Array.from(dedup.values()).sort((a, b) => a.time - b.time).slice(-180);
    this.candles[tf] = sorted;
    saveCandles(sorted);

    // Resample M3 and M10 directly from authoritative M1 candles if not yet hydrated
    if (tf === 'M1' && sorted.length >= 15) {
      if (this.candles.M3.length < 30) {
        this.candles.M3 = this.resampleFromM1(sorted, 3, 'M3');
        if (this.candles.M3.length > 0) saveCandles(this.candles.M3);
      }
      if (this.candles.M10.length < 25) {
        this.candles.M10 = this.resampleFromM1(sorted, 10, 'M10');
        if (this.candles.M10.length > 0) saveCandles(this.candles.M10);
      }
    }
  }

  private resampleFromM1(m1: Candle[], minutes: number, tf: Timeframe): Candle[] {
    const bucketMs = minutes * 60_000;
    const buckets = new Map<number, Candle>();
    for (const bar of m1) {
      const bucketTime = Math.floor(bar.time / bucketMs) * bucketMs;
      const existing = buckets.get(bucketTime);
      if (!existing) {
        buckets.set(bucketTime, {
          timeframe: tf,
          time: bucketTime,
          open: bar.open,
          high: bar.high,
          low: bar.low,
          close: bar.close,
          volume: bar.volume,
          askOpen: bar.askOpen,
          askHigh: bar.askHigh,
          askLow: bar.askLow,
          askClose: bar.askClose,
        });
      } else {
        existing.high = Math.max(existing.high, bar.high);
        existing.low = Math.min(existing.low, bar.low);
        existing.close = bar.close;
        existing.volume += bar.volume;
        if (bar.askHigh !== undefined) {
          existing.askHigh = Math.max(existing.askHigh ?? bar.askHigh, bar.askHigh);
        }
        if (bar.askLow !== undefined) {
          existing.askLow = Math.min(existing.askLow ?? bar.askLow, bar.askLow);
        }
        if (bar.askClose !== undefined) {
          existing.askClose = bar.askClose;
        }
      }
    }
    return Array.from(buckets.values()).sort((a, b) => a.time - b.time).slice(-180);
  }

  async simulateReconnectTest(): Promise<{
    reconnected: boolean;
    attemptsBeforeSuccess: number;
    latencyMs: number;
  }> {
    const start = Date.now();
    if (this.ws) {
      this.ws.terminate();
    }
    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (this.connected && Date.now() - start > 100) {
          clearInterval(check);
          resolve();
        }
      }, 150);
      setTimeout(() => {
        clearInterval(check);
        resolve();
      }, 6000);
    });
    return {
      reconnected: this.connected,
      attemptsBeforeSuccess: this.reconnectAttempts,
      latencyMs: Date.now() - start,
    };
  }

  getLatestTick(): MarketTick | null {
    if (!this.latestTick) return null;
    const stale = Date.now() - this.latestTick.timestamp > 12_000;
    return { ...this.latestTick, stale };
  }

  getRecentTicks(limit = 40): MarketTick[] {
    return this.recentTicks.slice(-limit);
  }

  getCandles(tf: Timeframe): Candle[] {
    return this.candles[tf];
  }

  getAllCandles(): Record<Timeframe, Candle[]> {
    return {
      M1: this.candles.M1.slice(-150),
      M3: this.candles.M3.slice(-150),
      M5: this.candles.M5.slice(-150),
      M10: this.candles.M10.slice(-150),
      M15: this.candles.M15.slice(-150),
      H1: this.candles.H1.slice(-150),
      H4: this.candles.H4.slice(-150),
    };
  }

  getStatus() {
    const lastTickAgeMs = this.latestTick ? Date.now() - this.latestTick.timestamp : -1;
    const isStale = !this.connected || lastTickAgeMs > 12_000 || lastTickAgeMs < 0;
    const staleWarning = !this.connected
      ? `Disconnected from ${this.sourceName} — reconnecting automatically (no synthetic prices substituted)`
      : lastTickAgeMs > 12_000
      ? `Market feed stale (${Math.round(lastTickAgeMs / 1000)}s since last live tick)`
      : lastTickAgeMs < 0
      ? 'Awaiting initial live market tick'
      : null;

    return {
      connected: this.connected && !isStale,
      source: this.sourceName,
      reconnectCount: this.reconnectAttempts,
      lastTickAgeMs,
      lastUpdatedAt: this.latestTick?.timestamp ?? null,
      resolvedSymbol: this.resolvedSymbol,
      bidAskCandlesSupported: this.bidAskCandlesSupported,
      staleWarning,
    };
  }

  private async bootstrapHistoricalCandles(): Promise<void> {
    try {
      const fetchKrakenOhlc = async (interval: number, tf: Timeframe) => {
        const res = await fetch(
          `https://api.kraken.com/0/public/OHLC?pair=PAXGUSD&interval=${interval}`
        );
        if (!res.ok) return;
        const json = (await res.json()) as {
          result?: { PAXGUSD?: Array<[number, string, string, string, string, string, string, number]> };
        };
        const rows = json.result?.PAXGUSD;
        if (!Array.isArray(rows) || rows.length === 0) return;

        const parsed: Candle[] = rows.slice(-180).map((r) => ({
          timeframe: tf,
          time: Number(r[0]) * 1000,
          open: Number(r[1]),
          high: Number(r[2]),
          low: Number(r[3]),
          close: Number(r[4]),
          volume: Number(r[6]),
        }));
        this.candles[tf] = parsed;
        saveCandles(parsed);
      };

      await Promise.all([
        fetchKrakenOhlc(1, 'M1'),
        fetchKrakenOhlc(5, 'M5'),
        fetchKrakenOhlc(15, 'M15'),
      ]);

      if (this.candles.M1.length >= 15) {
        this.candles.M3 = this.resampleFromM1(this.candles.M1, 3, 'M3');
        if (this.candles.M3.length > 0) saveCandles(this.candles.M3);
        this.candles.M10 = this.resampleFromM1(this.candles.M1, 10, 'M10');
        if (this.candles.M10.length > 0) saveCandles(this.candles.M10);
      }

      await this.fetchRestTickerFallback();
      appendAuditLog(
        'INFO',
        'MARKET_DATA',
        `Bootstrapped M1 (${this.candles.M1.length}), M3 (${this.candles.M3.length}), M5 (${this.candles.M5.length}), M10 (${this.candles.M10.length}), M15 (${this.candles.M15.length}) candles`
      );
    } catch (err) {
      appendAuditLog(
        'WARN',
        'MARKET_DATA',
        'Historical candle bootstrap warning',
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  private async fetchRestTickerFallback(): Promise<void> {
    const start = Date.now();
    const res = await fetch('https://api.kraken.com/0/public/Ticker?pair=PAXGUSD');
    if (!res.ok) return;
    const json = (await res.json()) as {
      result?: { PAXGUSD?: { a: [string]; b: [string] } };
    };
    const pair = json.result?.PAXGUSD;
    if (!pair) return;
    const ask = Number(pair.a[0]);
    const bid = Number(pair.b[0]);
    if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask <= 0) return;
    this.ingestTick(bid, ask, 'Kraken PAXG/USD REST', Date.now() - start);
  }

  private connectWebSocket(): void {
    if (this.stopped) return;
    const targetUrl = 'wss://ws.kraken.com/v2';

    try {
      const ws = new WebSocket(targetUrl);
      this.ws = ws;

      ws.on('open', () => {
        this.connected = true;
        if (!this.externalExnessFeedActive) {
          this.sourceName = 'Kraken WS v2 (PAXG/USD Live Gold)';
        }
        ws.send(
          JSON.stringify({
            method: 'subscribe',
            params: {
              channel: 'ticker',
              symbol: ['PAXG/USD'],
              event_trigger: 'bbo',
            },
          })
        );

        if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ method: 'ping' }));
          }
        }, 15_000);
      });

      ws.on('message', (raw) => {
        if (this.externalExnessFeedActive) return; // Prioritize direct Exness ticks when live WS connected
        const recvTs = Date.now();
        try {
          const msg = JSON.parse(raw.toString()) as {
            channel?: string;
            data?: Array<{ bid?: number; ask?: number; timestamp?: string }>;
          };
          if (msg.channel === 'ticker' && Array.isArray(msg.data) && msg.data.length > 0) {
            const item = msg.data[0];
            if (typeof item.bid === 'number' && typeof item.ask === 'number') {
              const latency = item.timestamp
                ? Math.max(1, Math.min(2000, recvTs - Date.parse(item.timestamp)))
                : 12;
              this.ingestTick(item.bid, item.ask, 'Kraken WS v2 (PAXG/USD Live Gold)', latency);
            }
          }
        } catch {
          // ignore malformed frames
        }
      });

      ws.on('close', () => {
        if (!this.externalExnessFeedActive) {
          this.connected = false;
        }
        if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
        this.scheduleReconnect();
      });

      ws.on('error', (err) => {
        if (!this.externalExnessFeedActive) {
          this.connected = false;
        }
        appendAuditLog('WARN', 'MARKET_DATA', 'Fallback WebSocket stream error', err.message);
      });
    } catch (err) {
      this.connected = false;
      appendAuditLog(
        'ERROR',
        'MARKET_DATA',
        'WebSocket initialization failed',
        err instanceof Error ? err.message : String(err)
      );
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    this.reconnectAttempts += 1;
    const delayMs = Math.min(30_000, 1000 * Math.pow(2, Math.min(5, this.reconnectAttempts - 1)));
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.connectWebSocket();
    }, delayMs);
  }

  public ingestTick(bid: number, ask: number, source: string, latencyMs: number): void {
    if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask < bid) return;
    const now = Date.now();
    const bidFixed = Number(bid.toFixed(3));
    const askFixed = Number(ask.toFixed(3));
    const mid = Number(((bidFixed + askFixed) / 2).toFixed(3));
    const spread = Number((askFixed - bidFixed).toFixed(3));
    const spreadPoints = Math.round(spread * 1000);

    const tick: MarketTick = {
      symbol: this.resolvedSymbol || 'XAUUSD',
      bid: bidFixed,
      ask: askFixed,
      mid,
      spread,
      spreadPoints,
      timestamp: now,
      source,
      latencyMs,
      stale: false,
    };

    this.latestTick = tick;
    this.recentTicks.push(tick);
    if (this.recentTicks.length > 460) {
      this.recentTicks = this.recentTicks.slice(-380);
    }

    this.updateCandlesFromTick(mid, now);
    this.emit('tick', tick);
  }

  private updateCandlesFromTick(price: number, nowMs: number): void {
    (['M1', 'M3', 'M5', 'M10', 'M15', 'H1', 'H4'] as Timeframe[]).forEach((tf) => {
      const bucketMs = TIMEFRAME_MS[tf];
      const barTime = Math.floor(nowMs / bucketMs) * bucketMs;
      const arr = this.candles[tf];
      const last = arr[arr.length - 1];

      if (!last || last.time < barTime) {
        if (last) {
          saveCandles([last]);
        }
        const newBar: Candle = {
          timeframe: tf,
          time: barTime,
          open: price,
          high: price,
          low: price,
          close: price,
          volume: 1,
        };
        arr.push(newBar);
        if (arr.length > 250) {
          this.candles[tf] = arr.slice(-200);
        }
      } else if (last.time === barTime) {
        last.high = Math.max(last.high, price);
        last.low = Math.min(last.low, price);
        last.close = price;
        last.volume += 1;
      }
    });
  }
}
