import type { EngineSnapshot, Timeframe } from '../types.ts';

const SNAPSHOT_CACHE_KEY = 'ventna_cached_snapshot_v1';
const LAST_SEEN_NOTIF_KEY = 'ventna_last_seen_notif_ts';

export function getLastSeenNotificationAt(): number {
  try {
    const raw = window.localStorage.getItem(LAST_SEEN_NOTIF_KEY);
    const parsed = raw ? Number(raw) : 0;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

export function setLastSeenNotificationAt(ts: number): void {
  try {
    if (Number.isFinite(ts) && ts > 0) {
      window.localStorage.setItem(LAST_SEEN_NOTIF_KEY, String(Math.round(ts)));
    }
  } catch {
    // ignore storage quota errors
  }
}

/**
 * Auto-configured same-origin REST & WebSocket URLs.
 * Zero dependency on VITE_API_BASE_URL or CORS_ORIGIN.
 */
export function apiUrl(path: string): string {
  return path.startsWith('/') ? path : `/${path}`;
}

export function wsStreamUrl(sinceMs?: number): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const query = sinceMs && Number.isFinite(sinceMs) && sinceMs > 0 ? `?since=${Math.round(sinceMs)}` : '';
  return `${proto}//${window.location.host}/ws/stream${query}`;
}

export interface ResilientFetchOptions {
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
}

export async function resilientFetch(
  path: string,
  init: RequestInit = {},
  options: ResilientFetchOptions = {}
): Promise<Response> {
  const timeoutMs = options.timeoutMs ?? 9000;
  const retries = options.retries ?? 2;
  const baseDelayMs = options.retryDelayMs ?? 600;
  const target = apiUrl(path);

  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(target, {
        ...init,
        signal: controller.signal,
        cache: 'no-store',
      });
      window.clearTimeout(timer);
      if ((res.status === 502 || res.status === 503 || res.status === 504) && attempt < retries) {
        await new Promise((r) => window.setTimeout(r, baseDelayMs * (attempt + 1)));
        continue;
      }
      return res;
    } catch (err) {
      window.clearTimeout(timer);
      lastError = err;
      if (attempt < retries) {
        await new Promise((r) => window.setTimeout(r, baseDelayMs * Math.pow(2, attempt)));
        continue;
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Network request failed');
}

export function readCachedSnapshot(): EngineSnapshot | null {
  try {
    const raw = window.localStorage.getItem(SNAPSHOT_CACHE_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as EngineSnapshot;
  } catch {
    return null;
  }
}

export function writeCachedSnapshot(snapshot: EngineSnapshot): void {
  try {
    const compactCandles = {
      M1: snapshot.candles.M1.slice(-40),
      M3: snapshot.candles.M3.slice(-30),
      M5: snapshot.candles.M5.slice(-30),
      M10: snapshot.candles.M10.slice(-20),
      M15: snapshot.candles.M15.slice(-20),
      H1: snapshot.candles.H1?.slice(-20) ?? [],
      H4: snapshot.candles.H4?.slice(-20) ?? [],
    } satisfies Record<Timeframe, EngineSnapshot['candles']['M1']>;

    const compact: EngineSnapshot = {
      ...snapshot,
      candles: compactCandles,
      auditLogs: snapshot.auditLogs.slice(0, 20),
      signalHistory: snapshot.signalHistory.slice(0, 12),
    };
    window.localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify(compact));
  } catch {
    // ignore storage quota errors
  }
}
