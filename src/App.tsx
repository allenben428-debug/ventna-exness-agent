import React, { useCallback, useEffect, useRef, useState } from 'react';
import { BasketPanel } from './components/BasketPanel.tsx';
import { CandlestickChart } from './components/CandlestickChart.tsx';
import { LossIntelligencePanel } from './components/LossIntelligencePanel.tsx';
import { MarketIntelligencePanel } from './components/MarketIntelligencePanel.tsx';
import { MarketStructurePanel } from './components/MarketStructurePanel.tsx';
import { OfflineNotificationsPanel } from './components/OfflineNotificationsPanel.tsx';
import { RecoveryStatusPanel } from './components/RecoveryStatusPanel.tsx';
import { RiskConfigPanel } from './components/RiskConfigPanel.tsx';
import { VerificationPanel } from './components/VerificationPanel.tsx';
import {
  getLastSeenNotificationAt,
  readCachedSnapshot,
  resilientFetch,
  setLastSeenNotificationAt,
  writeCachedSnapshot,
  wsStreamUrl,
} from './lib/api.ts';
import type {
  EngineSnapshot,
  NotificationEntry,
  ReconnectSyncPayload,
  RiskConfig,
  Timeframe,
  TradingMode,
} from './types.ts';

type NavTab = 'overview' | 'positions' | 'strategy' | 'verification' | 'deployment';

function formatDuration(entryTimestamp: number): string {
  const sec = Math.max(0, Math.floor((Date.now() - entryTimestamp) / 1000));
  const hrs = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const rem = sec % 60;
  if (hrs > 0) return `${hrs}h ${String(mins).padStart(2, '0')}m`;
  if (mins > 0) return `${mins}m ${String(rem).padStart(2, '0')}s`;
  return `${rem}s`;
}

const DEFAULT_RISK_FALLBACK: RiskConfig = {
  tradingFrequency: 'AGGRESSIVE',
  dynamicLotSizing: true,
  capitalAllocationPct: 20,
  riskPerTradePct: 1.5,
  maxRiskPerBasketPct: 3.0,
  maxAggregateRiskPct: 3.0,
  maxBasketExposureLots: 5.0,
  maxSimultaneousPositions: 5,
  maxDailyDrawdownPct: 0,
  maxSpreadPoints: 250,
  maxSlippagePoints: 25,
  maxMarginUtilizationPct: 95,
  mandatoryStopLoss: false,
  useIndividualPositionSlTp: false,
  allowMixedDirectionBasket: false,
  emergencyFeedStaleSec: 20,
  emergencyMarginFloorPct: 150,
  basketTakeProfitUsd: 10,
  basketMaxLossUsd: 8,
  basketTrailingActivationUsd: 7,
  basketTrailingDistanceUsd: 2,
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
  commissionPerLotRoundTurn: 7,
  simultaneousOrdersCount: 5,
  referenceCapitalUsd: 10,
  referenceLotSize: 0.01,
  targetCapitalIncreasePct: 0,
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

export default function App() {
  const [tab, setTab] = useState<NavTab>('overview');
  const [timeframe, setTimeframe] = useState<Timeframe>('M1');
  const [snapshot, setSnapshot] = useState<EngineSnapshot | null>(() => readCachedSnapshot());
  const [usingCachedData, setUsingCachedData] = useState<boolean>(() => Boolean(readCachedSnapshot()));
  const [wsConnected, setWsConnected] = useState(false);
  const [httpFallbackActive, setHttpFallbackActive] = useState(false);
  const [browserOnline, setBrowserOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );

  // Operator Auth (free passcode-only access, token kept in memory)
  const [token, setToken] = useState<string | null>(null);
  const [passcodeInput, setPasscodeInput] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [showAuthBar, setShowAuthBar] = useState(false);

  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingConfirmAction, setPendingConfirmAction] = useState<'emergency-stop' | 'close-all' | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [initialLoading, setInitialLoading] = useState(() => !readCachedSnapshot());
  const [runningTests, setRunningTests] = useState(false);
  const [probingExness, setProbingExness] = useState(false);
  const [reconnectSync, setReconnectSync] = useState<ReconnectSyncPayload | null>(null);
  const [liveNotifications, setLiveNotifications] = useState<NotificationEntry[]>(
    () => readCachedSnapshot()?.notifications ?? []
  );

  const wsRef = useRef<WebSocket | null>(null);
  const lastLiveFrameAtRef = useRef<number>(0);

  const applyLiveSnapshot = useCallback((next: EngineSnapshot) => {
    lastLiveFrameAtRef.current = Date.now();
    setSnapshot(next);
    if (Array.isArray(next.notifications) && next.notifications.length > 0) {
      setLiveNotifications((prev) => {
        const merged = new Map<string, NotificationEntry>();
        for (const n of next.notifications!) {
          merged.set(`${n.id ?? ''}-${n.timestamp}-${n.title}`, n);
        }
        for (const n of prev) {
          const k = `${n.id ?? ''}-${n.timestamp}-${n.title}`;
          if (!merged.has(k)) merged.set(k, n);
        }
        return Array.from(merged.values())
          .sort((a, b) => b.timestamp - a.timestamp)
          .slice(0, 50);
      });
    }
    setUsingCachedData(false);
    setInitialLoading(false);
    writeCachedSnapshot(next);
  }, []);

  const acknowledgeCatchUp = useCallback(async () => {
    const now = Date.now();
    setLastSeenNotificationAt(now);
    setReconnectSync(null);
    try {
      await resilientFetch(
        '/api/notifications/ack',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ seenAt: now }),
        },
        { timeoutMs: 5000, retries: 0 }
      );
    } catch {
      // watermark already persisted locally
    }
  }, []);

  const fetchAuthStatus = useCallback(async (currentToken: string | null) => {
    try {
      const res = await resilientFetch(
        '/api/auth/status',
        { headers: currentToken ? { Authorization: `Bearer ${currentToken}` } : {} },
        { timeoutMs: 6000, retries: 1 }
      );
      if (!res.ok) return;
      const data = (await res.json()) as { authenticated: boolean };
      if (!data.authenticated && currentToken) {
        setToken(null);
      }
    } catch {
      // tolerate poor network blips silently
    }
  }, []);

  const fetchSnapshotOnce = useCallback(
    async (lite = false) => {
      try {
        const res = await resilientFetch(
          lite ? '/api/snapshot?lite=1' : '/api/snapshot',
          {},
          { timeoutMs: lite ? 6500 : 9000, retries: 2 }
        );
        if (!res.ok) return false;
        const data = (await res.json()) as EngineSnapshot;
        if (data) {
          applyLiveSnapshot(data);
          return true;
        }
      } catch {
        // stay resilient with last cached snapshot
      } finally {
        setInitialLoading(false);
      }
      return false;
    },
    [applyLiveSnapshot]
  );

  useEffect(() => {
    void fetchAuthStatus(null);
    void fetchSnapshotOnce(false);
  }, [fetchAuthStatus, fetchSnapshotOnce]);

  // Adaptive WebSocket + exponential backoff + automatic HTTP lite polling fallback for poor internet
  useEffect(() => {
    let closed = false;
    let retryTimer: number | undefined;
    let attempt = 0;

    const connect = () => {
      if (closed) return;
      try {
        wsRef.current?.close();
      } catch {
        // ignore close error
      }

      const ws = new WebSocket(wsStreamUrl(getLastSeenNotificationAt()));
      wsRef.current = ws;

      ws.onopen = () => {
        attempt = 0;
        setWsConnected(true);
        setHttpFallbackActive(false);
        lastLiveFrameAtRef.current = Date.now();
      };

      ws.onmessage = (evt) => {
        try {
          const msg = JSON.parse(evt.data as string) as
            | { type: 'snapshot'; data: EngineSnapshot }
            | { type: 'reconnect_sync'; data: ReconnectSyncPayload }
            | { type: 'notification'; data: NotificationEntry };

          if (msg.type === 'snapshot' && msg.data) {
            applyLiveSnapshot(msg.data);
          } else if (msg.type === 'reconnect_sync' && msg.data) {
            if (
              msg.data.missedNotifications.length > 0 ||
              msg.data.offlineDurationMs >= 10_000
            ) {
              setReconnectSync(msg.data);
            }
            if (msg.data.missedNotifications.length > 0) {
              setLiveNotifications((prev) => {
                const merged = new Map<string, NotificationEntry>();
                for (const n of msg.data.missedNotifications) {
                  merged.set(`${n.id ?? ''}-${n.timestamp}-${n.title}`, n);
                }
                for (const n of prev) {
                  const k = `${n.id ?? ''}-${n.timestamp}-${n.title}`;
                  if (!merged.has(k)) merged.set(k, n);
                }
                return Array.from(merged.values())
                  .sort((a, b) => b.timestamp - a.timestamp)
                  .slice(0, 50);
              });
            }
          } else if (msg.type === 'notification' && msg.data) {
            setLiveNotifications((prev) => {
              const key = `${msg.data.id ?? ''}-${msg.data.timestamp}-${msg.data.title}`;
              if (prev.some((n) => `${n.id ?? ''}-${n.timestamp}-${n.title}` === key)) {
                return prev;
              }
              return [msg.data, ...prev].slice(0, 50);
            });
            setLastSeenNotificationAt(msg.data.timestamp);
          }
        } catch {
          // ignore malformed frames
        }
      };

      ws.onclose = () => {
        setWsConnected(false);
        if (!closed) {
          const delayMs = Math.min(15_000, 1000 * Math.pow(2, attempt)) + Math.round(Math.random() * 400);
          attempt = Math.min(attempt + 1, 5);
          retryTimer = window.setTimeout(connect, delayMs);
        }
      };

      ws.onerror = () => {
        setWsConnected(false);
      };
    };

    connect();

    // Watchdog & HTTP polling fallback whenever WS is disconnected or stalled on slow networks
    const pollTimer = window.setInterval(() => {
      if (closed) return;
      const ageMs = Date.now() - lastLiveFrameAtRef.current;
      const wsOpen = wsRef.current?.readyState === WebSocket.OPEN;

      if (wsOpen && ageMs > 22_000) {
        // Stale half-open socket on mobile network — recycle cleanly
        try {
          wsRef.current?.close();
        } catch {
          // ignore
        }
      }

      if (!wsOpen || ageMs > 6_000) {
        setHttpFallbackActive(true);
        void fetchSnapshotOnce(true);
      } else {
        setHttpFallbackActive(false);
      }
    }, 3_500);

    const handleOnline = () => {
      setBrowserOnline(true);
      attempt = 0;
      void fetchSnapshotOnce(false);
      if (wsRef.current?.readyState !== WebSocket.OPEN) {
        connect();
      }
    };

    const handleOffline = () => {
      setBrowserOnline(false);
      setWsConnected(false);
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void fetchSnapshotOnce(true);
        if (wsRef.current?.readyState !== WebSocket.OPEN) {
          attempt = 0;
          connect();
        }
      }
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      clearInterval(pollTimer);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      document.removeEventListener('visibilitychange', handleVisibility);
      wsRef.current?.close();
    };
  }, [applyLiveSnapshot, fetchSnapshotOnce]);

  const authorizedPost = useCallback(
    async <T,>(url: string, body?: unknown): Promise<T> => {
      setActionError(null);
      const res = await resilientFetch(
        url,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        },
        { timeoutMs: 12_000, retries: 1 }
      );
      const json = (await res.json().catch(() => ({}))) as { error?: string } & T;
      if (!res.ok) {
        if (res.status === 401) {
          setToken(null);
          setShowAuthBar(true);
        }
        const msg = json.error || `Request failed (${res.status})`;
        setActionError(msg);
        throw new Error(msg);
      }
      return json;
    },
    [token]
  );

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    try {
      const res = await resilientFetch(
        '/api/auth/login',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ passcode: passcodeInput }),
        },
        { timeoutMs: 8000, retries: 2 }
      );
      const data = (await res.json()) as { ok?: boolean; token?: string; error?: string };
      if (!res.ok || !data.token) {
        setAuthError(data.error || 'Invalid passcode');
        return;
      }
      setToken(data.token);
      setPasscodeInput('');
      setShowAuthBar(false);
    } catch {
      setAuthError('Network timeout — check connection and retry');
    }
  };

  const canControl = Boolean(token);

  const handlePrimaryToggle = async () => {
    if (!canControl) {
      setShowAuthBar(true);
      return;
    }
    if (snapshot?.autonomousRunning && !snapshot.newEntriesPaused) {
      await authorizedPost('/api/engine/pause');
    } else {
      await authorizedPost('/api/engine/start');
    }
  };

  const handleConfirmedCriticalAction = async () => {
    if (!pendingConfirmAction) return;
    setConfirmBusy(true);
    try {
      if (pendingConfirmAction === 'emergency-stop') {
        await authorizedPost('/api/engine/emergency-stop');
      } else {
        await authorizedPost('/api/positions/close-all');
      }
      setPendingConfirmAction(null);
    } finally {
      setConfirmBusy(false);
    }
  };

  const acct = snapshot?.account;
  const tick = snapshot?.tick;
  const ind = snapshot?.indicators[timeframe] ?? null;
  const sig = snapshot?.latestSignal;
  const counters = snapshot?.executionCounters;
  const perf = snapshot?.performance;
  const priceDigits = Math.max(3, snapshot?.instrument?.digits ?? 3);

  return (
    <div className="min-h-screen bg-[#090D16] text-slate-100 flex flex-col">
      {/* Three-Zone Top Bar Contract */}
      <header className="border-b border-slate-800 bg-[#090D16]/95 sticky top-0 z-30 backdrop-blur-sm">
        <div className="max-w-[1440px] mx-auto px-6 py-3.5 flex items-center justify-between gap-8">
          {/* Zone 1: Single text element wordmark */}
          <a
            href="#overview"
            onClick={(e) => {
              e.preventDefault();
              setTab('overview');
            }}
            className="text-base sm:text-lg font-bold tracking-tight text-slate-100 whitespace-nowrap shrink-0"
          >
            VENTNA <span className="text-amber-400">EXNESS</span>
          </a>

          {/* Zone 2: 5 concise single-line text nav links */}
          <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-slate-400">
            {(
              [
                ['overview', 'Overview'],
                ['positions', 'Positions & Basket'],
                ['strategy', 'Strategy & Risk'],
                ['verification', 'Verification'],
                ['deployment', 'Deployment & Logs'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setTab(id)}
                className={`whitespace-nowrap shrink-0 transition-colors pb-0.5 border-b-2 ${
                  tab === id
                    ? 'text-slate-100 border-amber-500'
                    : 'border-transparent hover:text-slate-200'
                }`}
              >
                {label}
              </button>
            ))}
          </nav>

          {/* Zone 3: Primary CTA buttons */}
          <div className="shrink-0 flex items-center gap-2">
            {canControl && (
              <button
                type="button"
                onClick={() => authorizedPost('/api/engine/start-over')}
                className="px-3.5 py-2 text-xs font-bold rounded-md bg-emerald-500 text-slate-950 hover:bg-emerald-400 transition-colors whitespace-nowrap shrink-0 shadow-sm shadow-emerald-500/20"
                title="Reset daily baseline anchor to current equity, clear any pause, and start trading immediately"
              >
                Start Over Trading
              </button>
            )}
            <button
              type="button"
              onClick={handlePrimaryToggle}
              className="px-3.5 py-2 text-xs font-semibold rounded-md bg-amber-500 text-slate-950 hover:bg-amber-400 transition-colors whitespace-nowrap shrink-0"
            >
              {!canControl
                ? 'Unlock Controls'
                : snapshot?.autonomousRunning && !snapshot.newEntriesPaused
                ? 'Pause Entries'
                : 'Start Engine'}
            </button>
          </div>
        </div>
      </header>

      {/* Secondary Operational Toolbar (below header) */}
      <div className="border-b border-slate-800/80 bg-[#0E1422]">
        <div className="max-w-[1440px] mx-auto px-6 py-2.5 flex flex-wrap items-center justify-between gap-4 text-xs">
          <div className="flex flex-wrap items-center gap-3 text-slate-400">
            <span className="inline-flex items-center gap-1.5 text-slate-200 font-medium">
              <span
                className={`w-2 h-2 rounded-full ${
                  !browserOnline
                    ? 'bg-rose-500'
                    : wsConnected && snapshot?.marketFeedStatus.connected
                    ? 'bg-emerald-500'
                    : httpFallbackActive
                    ? 'bg-sky-400'
                    : 'bg-amber-500'
                }`}
              />
              {!browserOnline
                ? usingCachedData
                  ? 'Offline · Cached View'
                  : 'Offline · Reconnecting'
                : wsConnected && snapshot?.marketFeedStatus.connected
                ? 'Live Stream Connected'
                : httpFallbackActive
                ? 'HTTP Fallback (Low-Bandwidth Sync)'
                : usingCachedData
                ? 'Cached · Connecting Stream'
                : 'Connecting Stream'}
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-mono text-amber-400">
              Mode: {snapshot?.mode === 'EXNESS_API' ? 'EXNESS REAL API' : 'SANDBOX (Awaiting Exness Secrets)'}
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-mono text-slate-200">
              Freq: {snapshot?.riskConfig.tradingFrequency ?? 'AGGRESSIVE'}
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-mono">
              State: <strong className="text-slate-200">{snapshot?.state ?? 'INITIALIZING'}</strong>
            </span>
            {snapshot?.recoveryStatus && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono">
                  Recovery:{' '}
                  <strong
                    className={
                      snapshot.recoveryStatus.state === 'RUNNING'
                        ? 'text-emerald-400'
                        : 'text-amber-400'
                    }
                  >
                    {snapshot.recoveryStatus.state}
                  </strong>
                </span>
              </>
            )}
            <span aria-hidden="true">·</span>
            <span className="font-mono">
              Dir:{' '}
              <strong
                className={
                  snapshot?.activeDirection === 'BUY'
                    ? 'text-emerald-400'
                    : snapshot?.activeDirection === 'SELL'
                    ? 'text-rose-400'
                    : 'text-slate-200'
                }
              >
                {snapshot?.activeDirection ?? 'FLAT'}
              </strong>{' '}
              ({snapshot?.directionLockStatus ?? 'UNLOCKED'})
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-mono">
              Account: {acct?.accountId ?? '11001308369'} ({acct?.isDemo ? 'DEMO' : 'LIVE'})
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {canControl ? (
              <>
                <button
                  type="button"
                  onClick={() => authorizedPost('/api/engine/resume')}
                  className="px-3 py-1.5 rounded border border-slate-700 text-slate-200 hover:bg-slate-800 whitespace-nowrap shrink-0"
                >
                  Resume
                </button>
                <button
                  type="button"
                  onClick={() => authorizedPost('/api/engine/stop')}
                  className="px-3 py-1.5 rounded border border-amber-500/50 text-amber-300 hover:bg-amber-500/15 whitespace-nowrap shrink-0"
                >
                  Stop Engine
                </button>
                <button
                  type="button"
                  onClick={() => setPendingConfirmAction('close-all')}
                  className="px-3 py-1.5 rounded border border-slate-700 text-slate-200 hover:bg-slate-800 whitespace-nowrap shrink-0"
                >
                  Close All Strategy
                </button>
                <button
                  type="button"
                  onClick={() => setPendingConfirmAction('emergency-stop')}
                  className="px-3 py-1.5 rounded border border-rose-500/60 bg-rose-500/15 text-rose-300 hover:bg-rose-500/25 font-semibold whitespace-nowrap shrink-0"
                >
                  Emergency Stop
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => setShowAuthBar((v) => !v)}
                className="px-3 py-1.5 rounded border border-slate-700 text-slate-300 hover:bg-slate-800 whitespace-nowrap shrink-0"
              >
                Passcode Sign In
              </button>
            )}
          </div>
        </div>

        {/* Inline Operator Passcode Bar (No Google Sign-In Required) */}
        {showAuthBar && !canControl && (
          <div className="max-w-[1440px] mx-auto px-6 py-3 border-t border-slate-800 bg-[#111827]">
            <form onSubmit={handleAuthSubmit} className="flex flex-wrap items-center gap-3 text-xs">
              <span className="text-slate-300 font-medium">
                Enter operator passcode to unlock controls:
              </span>
              <input
                type="password"
                inputMode="numeric"
                autoComplete="one-time-code"
                value={passcodeInput}
                onChange={(e) => setPasscodeInput(e.target.value)}
                placeholder="Enter passcode"
                className="px-3 py-1.5 rounded bg-[#090D16] border border-slate-700 text-slate-100 focus:outline-none focus:border-amber-500 min-w-[200px]"
              />
              <button
                type="submit"
                className="px-3.5 py-1.5 rounded bg-amber-500 text-slate-950 font-semibold hover:bg-amber-400"
              >
                Unlock Controls
              </button>
              <button
                type="button"
                onClick={() => setShowAuthBar(false)}
                className="px-2.5 py-1.5 text-slate-400 hover:text-slate-200"
              >
                Cancel
              </button>
              {authError && <span className="text-rose-400">{authError}</span>}
            </form>
          </div>
        )}

        {actionError && (
          <div className="max-w-[1440px] mx-auto px-6 py-2 border-t border-rose-500/30 bg-rose-500/10 text-xs text-rose-300 flex flex-wrap gap-3">
            <span>{actionError}</span>
          </div>
        )}

        {snapshot?.marketFeedStatus.staleWarning && (
          <div className="max-w-[1440px] mx-auto px-6 py-2 border-t border-amber-500/40 bg-amber-500/10 text-xs text-amber-300 font-medium">
            Market Data Notice: {snapshot.marketFeedStatus.staleWarning}
          </div>
        )}

        {snapshot?.emergencyReason && (
          <div className="max-w-[1440px] mx-auto px-6 py-2 border-t border-rose-500/40 bg-rose-500/15 text-xs text-rose-200 font-medium">
            Emergency Risk Control Active: {snapshot.emergencyReason}
          </div>
        )}

        {reconnectSync && (reconnectSync.missedNotifications.length > 0 || reconnectSync.offlineDurationMs >= 10_000) && (
          <div className="max-w-[1440px] mx-auto px-6 py-2.5 border-t border-amber-500/40 bg-amber-500/10 text-xs flex flex-wrap items-center justify-between gap-3">
            <div className="text-amber-200">
              <span className="font-semibold">24/7 Backend Reconnect Catch-Up:</span>{' '}
              {reconnectSync.missedNotifications.length} autonomous event(s) logged while offline · Live Engine{' '}
              <span className="font-mono text-amber-300">{reconnectSync.liveStatus.state}</span> · Open{' '}
              <span className="font-mono text-amber-300">{reconnectSync.liveStatus.openPositionsCount}</span> · Equity{' '}
              <span className="font-mono text-amber-300">${reconnectSync.liveStatus.equity.toFixed(2)}</span>
            </div>
            <button
              type="button"
              onClick={() => void acknowledgeCatchUp()}
              className="px-2.5 py-1 rounded bg-amber-500 text-slate-950 font-semibold hover:bg-amber-400 whitespace-nowrap shrink-0"
            >
              Dismiss
            </button>
          </div>
        )}
      </div>

      {/* Mobile Tab Selector */}
      <div className="md:hidden border-b border-slate-800 px-4 py-2 flex gap-2 overflow-x-auto text-xs">
        {(
          [
            ['overview', 'Overview'],
            ['positions', 'Positions & Basket'],
            ['strategy', 'Strategy & Risk'],
            ['verification', 'Verification'],
            ['deployment', 'Logs & Deploy'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            className={`px-3 py-1.5 rounded whitespace-nowrap shrink-0 ${
              tab === id ? 'bg-amber-500 text-slate-950 font-semibold' : 'bg-slate-800 text-slate-300'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Main Content */}
      <main className="max-w-[1440px] w-full mx-auto px-6 py-6 flex flex-col gap-6 flex-1">
        {/* Top KPI Strip: Account + Market + Execution */}
        <section className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-6 gap-4">
          <div className="bg-[#111827] border border-slate-800 rounded-lg p-4">
            <div className="text-xs text-slate-400">Account Balance</div>
            <div className="mt-1 text-xl font-semibold font-mono tabular-nums text-slate-100">
              ${acct ? acct.balance.toLocaleString('en-US', { minimumFractionDigits: 2 }) : '—'}
            </div>
            <div className="mt-1 text-[11px] text-slate-400 font-mono tabular-nums">
              Equity ${acct ? acct.equity.toFixed(2) : '—'}
            </div>
          </div>

          <div className="bg-[#111827] border border-slate-800 rounded-lg p-4">
            <div className="text-xs text-slate-400">Margin State</div>
            <div className="mt-1 text-xl font-semibold font-mono tabular-nums text-slate-100">
              ${acct ? acct.freeMargin.toFixed(2) : '—'}
            </div>
            <div className="mt-1 text-[11px] text-slate-400 font-mono tabular-nums">
              Used ${acct ? acct.usedMargin.toFixed(2) : '0.00'} · Lvl {acct && acct.marginLevel > 0 ? `${acct.marginLevel.toFixed(0)}%` : '∞'}
            </div>
          </div>

          <div className="bg-[#111827] border border-slate-800 rounded-lg p-4">
            <div className="text-xs text-slate-400">
              {snapshot?.marketFeedStatus.resolvedSymbol || 'XAUUSD'} Bid / Ask ({priceDigits}d)
            </div>
            <div className="mt-1 text-xl font-semibold font-mono tabular-nums text-amber-400">
              {tick ? tick.bid.toFixed(priceDigits) : initialLoading ? 'Loading…' : '—'}
            </div>
            <div className="mt-1 text-[11px] text-slate-400 font-mono tabular-nums">
              Ask {tick ? tick.ask.toFixed(priceDigits) : '—'} · Spread {tick ? `${tick.spreadPoints} pts` : '—'}
            </div>
          </div>

          <div className="bg-[#111827] border border-slate-800 rounded-lg p-4">
            <div className="text-xs text-slate-400">Signal & Dynamic Lot</div>
            <div
              className={`mt-1 text-xl font-semibold font-mono tabular-nums ${
                sig?.direction === 'BUY'
                  ? 'text-emerald-400'
                  : sig?.direction === 'SELL'
                  ? 'text-rose-400'
                  : 'text-slate-200'
              }`}
            >
              {sig ? `${sig.direction} (${sig.confidence}/100)` : 'HOLD'}
            </div>
            <div className="mt-1 text-[11px] text-slate-400 font-mono tabular-nums truncate">
              Next Lot{' '}
              {snapshot?.lotSizing
                ? `${snapshot.lotSizing.effectiveOrdersCount ?? snapshot.lotSizing.simultaneousOrdersCount}×${snapshot.lotSizing.finalLotSize.toFixed(snapshot.lotSizing.finalLotSize > 0 && snapshot.lotSizing.finalLotSize < 0.01 ? 3 : 2)}`
                : '—'}{' '}
              · B:{sig?.buyConfidence ?? 0} S:{sig?.sellConfidence ?? 0}
            </div>
          </div>

          <div className="bg-[#111827] border border-slate-800 rounded-lg p-4">
            <div className="text-xs text-slate-400">Open Positions</div>
            <div className="mt-1 text-xl font-semibold font-mono tabular-nums text-slate-100">
              {counters?.totalOpenPositions ?? 0} / {snapshot?.riskConfig.maxSimultaneousPositions ?? 5}
            </div>
            <div className="mt-1 text-[11px] text-slate-400 font-mono tabular-nums">
              BUY {counters?.activeBuyPositions ?? 0} · SELL {counters?.activeSellPositions ?? 0} · Exp {snapshot?.lotSizing?.currentBasketExposureLots.toFixed(2) ?? '0.00'}L
            </div>
          </div>

          <div className="bg-[#111827] border border-slate-800 rounded-lg p-4">
            <div className="text-xs text-slate-400">Realized Session P/L</div>
            <div
              className={`mt-1 text-xl font-semibold font-mono tabular-nums ${
                (perf?.dailyProfit ?? 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'
              }`}
            >
              {(perf?.dailyProfit ?? 0) >= 0 ? '+' : '-'}$
              {Math.abs(perf?.dailyProfit ?? 0).toFixed(2)}
            </div>
            <div className="mt-1 text-[11px] text-slate-400 font-mono tabular-nums">
              No Daily Caps · Closed {counters?.successfullyClosedPositions ?? 0}
            </div>
          </div>
        </section>

        {tab === 'overview' && (
          <>
            <div className="grid grid-cols-1 xl:grid-cols-3 gap-6">
              <div className="xl:col-span-2">
                <CandlestickChart
                  timeframe={timeframe}
                  onTimeframeChange={setTimeframe}
                  candles={snapshot?.candles[timeframe] ?? []}
                  indicators={ind}
                  allIndicators={snapshot?.indicators}
                  structure={snapshot?.marketStructure?.perTimeframe?.[timeframe] ?? null}
                  openPositions={snapshot?.openPositions ?? []}
                  currentBid={tick?.bid}
                  currentAsk={tick?.ask}
                  spreadPoints={tick?.spreadPoints}
                  digits={priceDigits}
                  resolvedSymbol={snapshot?.marketFeedStatus.resolvedSymbol}
                  bidAskCandlesSupported={snapshot?.marketFeedStatus.bidAskCandlesSupported}
                  feedConnected={snapshot?.marketFeedStatus.connected}
                  staleWarning={snapshot?.marketFeedStatus.staleWarning}
                  structuralInvalidationPrice={snapshot?.trendAcceptance?.structuralInvalidationLevel ?? null}
                />
              </div>

              {/* Capital-Responsive Sizing & Rule Evaluation */}
              <div className="flex flex-col gap-6">
                <section className="bg-[#111827] border border-slate-800 rounded-lg p-5">
                  <div className="flex items-center justify-between pb-3 border-b border-slate-800">
                    <h2 className="text-base font-semibold text-slate-100">
                      Capital-Adaptive Sizing ($1+)
                    </h2>
                    <span className="text-xs font-mono text-amber-400 tabular-nums">
                      {snapshot?.lotSizing
                        ? `${snapshot.lotSizing.effectiveOrdersCount ?? snapshot.lotSizing.simultaneousOrdersCount}× ${snapshot.lotSizing.finalLotSize.toFixed(snapshot.lotSizing.finalLotSize > 0 && snapshot.lotSizing.finalLotSize < 0.01 ? 3 : 2)} lot`
                        : '—'}
                    </span>
                  </div>
                  <div className="mt-3 grid grid-cols-2 gap-y-2.5 gap-x-4 text-xs font-mono tabular-nums">
                    <div>
                      <span className="text-slate-400 block font-sans">Balance-Based</span>
                      <span className="text-slate-100">{snapshot?.lotSizing?.capitalBasedSize.toFixed(2) ?? '0.00'} lot</span>
                    </div>
                    <div>
                      <span className="text-slate-400 block font-sans">Risk-Based</span>
                      <span className="text-slate-100">{snapshot?.lotSizing?.riskBasedSize.toFixed(2) ?? '0.00'} lot</span>
                    </div>
                    <div>
                      <span className="text-slate-400 block font-sans">Margin Limit</span>
                      <span className="text-slate-100">{snapshot?.lotSizing?.availableMarginLimit.toFixed(2) ?? '0.00'} lot</span>
                    </div>
                    <div>
                      <span className="text-slate-400 block font-sans">Broker/Exp Limit</span>
                      <span className="text-slate-100">{snapshot?.lotSizing?.brokerVolumeLimit.toFixed(2) ?? '0.00'} lot</span>
                    </div>
                    <div>
                      <span className="text-slate-400 block font-sans">Allocated Capital</span>
                      <span className="text-slate-200">${snapshot?.lotSizing?.allocatedCapitalUsd.toFixed(2) ?? '0.00'}</span>
                    </div>
                    <div>
                      <span className="text-slate-400 block font-sans">Proj. Margin Util</span>
                      <span className="text-slate-200">{snapshot?.lotSizing?.projectedMarginUtilPct.toFixed(1) ?? '0.0'}%</span>
                    </div>
                  </div>
                  {snapshot?.lastExecutionEvent && (
                    <div className="mt-3 pt-2.5 border-t border-slate-800 text-[11px] text-slate-400 font-mono truncate">
                      Last Event: <span className="text-slate-200">{snapshot.lastExecutionEvent}</span>
                    </div>
                  )}
                </section>

                <section className="bg-[#111827] border border-slate-800 rounded-lg p-5 flex-1">
                  <div className="flex items-center justify-between pb-3 border-b border-slate-800">
                    <h2 className="text-base font-semibold text-slate-100">
                      Always-Active Scanner
                    </h2>
                    <span className="text-[11px] font-mono text-slate-400 tabular-nums">
                      BUY {sig?.buyConfidence ?? 0} · SELL {sig?.sellConfidence ?? 0}
                    </span>
                  </div>
                  <div className="mt-3 text-xs flex flex-col gap-2">
                    <div className="text-slate-300 font-medium">{sig?.reason ?? 'Awaiting tick evaluation'}</div>
                    {sig?.rulesPassed.map((r, i) => (
                      <div key={i} className="text-emerald-400/90 font-mono text-[11px]">
                        + {r}
                      </div>
                    ))}
                    {sig?.rulesFailed.map((r, i) => (
                      <div key={i} className="text-slate-400 font-mono text-[11px]">
                        - {r}
                      </div>
                    ))}
                  </div>
                </section>
              </div>
            </div>

            <MarketIntelligencePanel
              features={snapshot?.marketFeatures ?? null}
              decision={snapshot?.decisionEngineOutput ?? null}
              gate={snapshot?.executionGateResult ?? null}
              signalHistory={snapshot?.signalHistory ?? []}
              metrics={snapshot?.executionMetrics ?? null}
              digits={priceDigits}
            />

            <MarketStructurePanel
              intelligence={snapshot?.marketStructure ?? null}
              tick={tick ?? null}
              feedStatus={snapshot?.marketFeedStatus}
              selectedTimeframe={timeframe}
              onSelectTimeframe={setTimeframe}
            />

            <BasketPanel
              activeBasket={snapshot?.activeBasket ?? null}
              recentBaskets={snapshot?.recentBaskets ?? []}
              riskConfig={snapshot?.riskConfig ?? DEFAULT_RISK_FALLBACK}
              engineState={snapshot?.state ?? 'INITIALIZING'}
              activeDirection={snapshot?.activeDirection ?? 'FLAT'}
              directionLockStatus={snapshot?.directionLockStatus ?? 'UNLOCKED'}
              directionLockBasketId={snapshot?.directionLockBasketId ?? null}
              directionLockReason={snapshot?.directionLockReason ?? null}
              basketClosureStatus={snapshot?.basketClosureStatus ?? 'IDLE'}
              buyCount={counters?.activeBuyPositions ?? 0}
              sellCount={counters?.activeSellPositions ?? 0}
              lastExecutionEvent={snapshot?.lastExecutionEvent}
              canControl={canControl}
              accountEquity={acct?.equity}
              accountBalance={acct?.balance}
              openPositionsTotalLots={snapshot?.lotSizing?.currentBasketExposureLots}
              lotSizing={snapshot?.lotSizing}
              executionConfirmationCount={snapshot?.executionConfirmationCount}
              capitalGrowth={snapshot?.capitalGrowth}
              neverIdleStatus={snapshot?.neverIdleStatus}
              onCloseAll={() => setPendingConfirmAction('close-all')}
            />

            <RecoveryStatusPanel
              recovery={snapshot?.recoveryStatus}
              canControl={canControl}
              compact
              onTriggerRecover={async () => {
                await authorizedPost('/api/recovery/recover');
              }}
            />

            <LossIntelligencePanel lossIntelligence={snapshot?.lossIntelligence} compact />

            <OfflineNotificationsPanel
              notifications={liveNotifications}
              offlineStats={snapshot?.offlineStats}
              reconnectSync={reconnectSync}
              onAcknowledgeCatchUp={() => void acknowledgeCatchUp()}
              compact
            />
          </>
        )}

        {tab === 'positions' && (
          <>
            <BasketPanel
              activeBasket={snapshot?.activeBasket ?? null}
              recentBaskets={snapshot?.recentBaskets ?? []}
              riskConfig={snapshot?.riskConfig ?? DEFAULT_RISK_FALLBACK}
              engineState={snapshot?.state ?? 'INITIALIZING'}
              activeDirection={snapshot?.activeDirection ?? 'FLAT'}
              directionLockStatus={snapshot?.directionLockStatus ?? 'UNLOCKED'}
              directionLockBasketId={snapshot?.directionLockBasketId ?? null}
              directionLockReason={snapshot?.directionLockReason ?? null}
              basketClosureStatus={snapshot?.basketClosureStatus ?? 'IDLE'}
              buyCount={counters?.activeBuyPositions ?? 0}
              sellCount={counters?.activeSellPositions ?? 0}
              lastExecutionEvent={snapshot?.lastExecutionEvent}
              canControl={canControl}
              accountEquity={acct?.equity}
              accountBalance={acct?.balance}
              openPositionsTotalLots={snapshot?.lotSizing?.currentBasketExposureLots}
              lotSizing={snapshot?.lotSizing}
              executionConfirmationCount={snapshot?.executionConfirmationCount}
              capitalGrowth={snapshot?.capitalGrowth}
              neverIdleStatus={snapshot?.neverIdleStatus}
              onCloseAll={() => setPendingConfirmAction('close-all')}
            />

            <LossIntelligencePanel lossIntelligence={snapshot?.lossIntelligence} />

            {/* Open Positions Table */}
            <section className="bg-[#111827] border border-slate-800 rounded-lg p-5">
              <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-slate-800">
                <h2 className="text-base font-semibold text-slate-100">
                  Active Strategy Positions ({snapshot?.openPositions.length ?? 0})
                </h2>
                <span className="text-xs text-slate-400 font-mono">
                  Strategy: {snapshot?.strategyId ?? '—'} · Instrument: {snapshot?.marketFeedStatus.resolvedSymbol ?? 'XAUUSD'}
                </span>
              </div>

              {initialLoading && !snapshot ? (
                <div className="py-8 text-center text-xs text-slate-400">
                  Connecting to VENTNA EXNESS AGENT backend...
                </div>
              ) : !snapshot?.openPositions.length ? (
                <div className="py-8 text-center text-xs text-slate-400">
                  No open XAUUSD positions. Start the autonomous engine to scan M1/M3/M5/M10/M15 setups.
                </div>
              ) : (
                <div className="mt-4 overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-slate-800 text-slate-400 whitespace-nowrap">
                        <th className="py-2 pr-3 font-medium">Position ID</th>
                        <th className="py-2 pr-3 font-medium">Instrument</th>
                        <th className="py-2 pr-3 font-medium">Direction</th>
                        <th className="py-2 pr-3 font-medium text-right">Lot Size</th>
                        <th className="py-2 pr-3 font-medium text-right">Entry</th>
                        <th className="py-2 pr-3 font-medium text-right">Current</th>
                        <th className="py-2 pr-3 font-medium text-right">SL / TP</th>
                        <th className="py-2 pr-3 font-medium text-right">Floating P/L</th>
                        <th className="py-2 pr-3 font-medium text-right">Net P/L</th>
                        <th className="py-2 pr-3 font-medium text-right">Duration</th>
                        <th className="py-2 pr-3 font-medium">Status</th>
                        <th className="py-2 font-medium text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/70 font-mono tabular-nums whitespace-nowrap">
                      {snapshot.openPositions.map((p) => (
                        <tr key={p.executionId} className="hover:bg-slate-800/30">
                          <td className="py-2.5 pr-3 text-slate-200">
                            <div>{p.executionId}</div>
                            {p.brokerOrderId && (
                              <div className="text-[10px] text-slate-500">EX: {p.brokerOrderId}</div>
                            )}
                          </td>
                          <td className="py-2.5 pr-3 text-slate-300">{p.symbol}</td>
                          <td
                            className={`py-2.5 pr-3 font-semibold ${
                              p.direction === 'BUY' ? 'text-emerald-400' : 'text-rose-400'
                            }`}
                          >
                            {p.direction}
                          </td>
                          <td className="py-2.5 pr-3 text-right text-slate-200">{p.volume.toFixed(2)}</td>
                          <td className="py-2.5 pr-3 text-right text-slate-300">{p.entryPrice.toFixed(priceDigits)}</td>
                          <td className="py-2.5 pr-3 text-right text-slate-200">{p.currentPrice.toFixed(priceDigits)}</td>
                          <td className="py-2.5 pr-3 text-right text-slate-400">
                            {p.stopLoss === 0 && p.takeProfit === 0
                              ? 'Basket-Managed'
                              : `${p.stopLoss.toFixed(priceDigits)} / ${p.takeProfit.toFixed(priceDigits)}`}
                          </td>
                          <td
                            className={`py-2.5 pr-3 text-right ${
                              p.floatingProfit >= 0 ? 'text-emerald-400/90' : 'text-rose-400/90'
                            }`}
                          >
                            {p.floatingProfit >= 0 ? '+' : '-'}${Math.abs(p.floatingProfit).toFixed(2)}
                          </td>
                          <td
                            className={`py-2.5 pr-3 text-right font-semibold ${
                              p.netProfit >= 0 ? 'text-emerald-400' : 'text-rose-400'
                            }`}
                          >
                            {p.netProfit >= 0 ? '+' : '-'}${Math.abs(p.netProfit).toFixed(2)}
                          </td>
                          <td className="py-2.5 pr-3 text-right text-slate-400">
                            {formatDuration(p.entryTimestamp)}
                          </td>
                          <td className="py-2.5 pr-3 text-slate-300">{p.status}</td>
                          <td className="py-2.5 text-right">
                            <button
                              type="button"
                              disabled={!canControl}
                              onClick={() => authorizedPost(`/api/positions/${p.executionId}/close`)}
                              className="px-2.5 py-1 rounded border border-slate-700 text-slate-200 hover:bg-slate-800 disabled:opacity-40"
                            >
                              Close
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {/* Recent Closed Positions */}
            <section className="bg-[#111827] border border-slate-800 rounded-lg p-5">
              <h2 className="text-base font-semibold text-slate-100 pb-3 border-b border-slate-800">
                Closed Execution History ({snapshot?.recentClosedPositions.length ?? 0})
              </h2>
              {!snapshot?.recentClosedPositions.length ? (
                <div className="py-6 text-center text-xs text-slate-400">
                  No closed executions recorded yet.
                </div>
              ) : (
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-slate-800 text-slate-400 whitespace-nowrap">
                        <th className="py-2 pr-3 font-medium">Execution ID</th>
                        <th className="py-2 pr-3 font-medium">Dir</th>
                        <th className="py-2 pr-3 font-medium text-right">Lots</th>
                        <th className="py-2 pr-3 font-medium text-right">Entry → Exit ({priceDigits}d)</th>
                        <th className="py-2 pr-3 font-medium text-right">Realized</th>
                        <th className="py-2 font-medium">Closure Reason</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/70 font-mono tabular-nums whitespace-nowrap">
                      {snapshot.recentClosedPositions.slice(0, 15).map((p) => (
                        <tr key={p.executionId}>
                          <td className="py-2 pr-3 text-slate-300">{p.executionId}</td>
                          <td className={p.direction === 'BUY' ? 'text-emerald-400' : 'text-rose-400'}>
                            {p.direction}
                          </td>
                          <td className="py-2 pr-3 text-right text-slate-300">{p.volume.toFixed(2)}</td>
                          <td className="py-2 pr-3 text-right text-slate-300">
                            {p.entryPrice.toFixed(priceDigits)} → {p.currentPrice.toFixed(priceDigits)}
                          </td>
                          <td
                            className={`py-2 pr-3 text-right font-semibold ${
                              (p.realizedProfit ?? 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'
                            }`}
                          >
                            {(p.realizedProfit ?? 0) >= 0 ? '+' : '-'}$
                            {Math.abs(p.realizedProfit ?? 0).toFixed(2)}
                          </td>
                          <td className="py-2 font-sans text-slate-400">{p.closeReason || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </>
        )}

        {tab === 'strategy' && snapshot && (
          <RiskConfigPanel
            riskConfig={snapshot.riskConfig}
            mode={snapshot.mode}
            liveTradingUnlocked={snapshot.liveTradingUnlocked}
            canControl={canControl}
            accountEquity={acct?.equity}
            lotSizing={snapshot?.lotSizing}
            onSaveConfig={async (patch) => {
              await authorizedPost('/api/settings', patch);
            }}
            onSwitchMode={async (m: TradingMode) => {
              await authorizedPost('/api/mode', { mode: m });
            }}
            onToggleLiveUnlock={async (unlocked: boolean) => {
              await authorizedPost('/api/live-unlock', { unlocked });
            }}
          />
        )}

        {tab === 'verification' && (
          <VerificationPanel
            diagnostics={snapshot?.exnessDiagnostics ?? null}
            tests={snapshot?.verificationTests ?? []}
            canControl={canControl}
            runningTests={runningTests}
            probingExness={probingExness}
            onRunTests={async () => {
              setRunningTests(true);
              try {
                await authorizedPost('/api/tests/run');
              } finally {
                setRunningTests(false);
              }
            }}
            onProbeExness={async () => {
              setProbingExness(true);
              try {
                await authorizedPost('/api/diagnostics/exness');
              } finally {
                setProbingExness(false);
              }
            }}
          />
        )}

        {tab === 'deployment' && (
          <div className="flex flex-col gap-6">
            <OfflineNotificationsPanel
              notifications={liveNotifications}
              offlineStats={snapshot?.offlineStats}
              reconnectSync={reconnectSync}
              onAcknowledgeCatchUp={() => void acknowledgeCatchUp()}
            />

            <RecoveryStatusPanel
              recovery={snapshot?.recoveryStatus}
              canControl={canControl}
              onTriggerRecover={async () => {
                await authorizedPost('/api/recovery/recover');
              }}
            />

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <section className="bg-[#111827] border border-slate-800 rounded-lg p-5">
                <h2 className="text-base font-semibold text-slate-100 pb-3 border-b border-slate-800">
                  VENTNA Autonomous Architecture &amp; Network Resilience
                </h2>
                <div className="mt-4 text-xs text-slate-300 flex flex-col gap-3 leading-relaxed">
                  <p>
                    The autonomous trading engine and 13-state Recovery Controller run inside a persistent Node.js backend worker with SQLite WAL persistence (<span className="font-mono text-amber-400">{snapshot?.workerId ?? 'worker-pending'}</span>) so XAUUSD analysis, position protection, and automatic recovery continue even when Chrome closes or your phone is offline.
                  </p>
                  <div className="p-3 rounded bg-[#090D16] border border-slate-800 font-mono text-[11px] text-slate-300">
                    <div>1. Auto-Configured Hosting &amp; Same-Origin Routing</div>
                    <div className="text-slate-400">   Zero VITE_API_BASE_URL or CORS_ORIGIN env setup needed</div>
                    <div className="mt-2">2. Passcode-Only Access (No Google Sign-In Required)</div>
                    <div className="text-slate-400">   Free passcode unlock + persistent SQLite session verification</div>
                    <div className="mt-2">3. Autonomous Auto-Restart &amp; 429 / Market / News Recovery</div>
                    <div className="text-slate-400">   Respects Retry-After, exponential backoff+jitter, weekend/rollover open detection</div>
                    <div className="mt-2">4. Direct Exness Public Trader API (No MT5)</div>
                    <div className="text-slate-400">   Ed25519 signed REST + /ws/ticks &amp; /ws/events (M1, M3, M5, M10, M15, H1, H4)</div>
                  </div>
                </div>
              </section>

              <section className="bg-[#111827] border border-slate-800 rounded-lg p-5">
                <h2 className="text-base font-semibold text-slate-100 pb-3 border-b border-slate-800">
                  State Transitions &amp; Audit Ledger
                </h2>
                <div className="mt-3 max-h-[380px] overflow-y-auto divide-y divide-slate-800/70 text-xs font-mono">
                  {(snapshot?.auditLogs ?? []).slice(0, 35).map((log, i) => (
                    <div key={log.id ?? i} className="py-2 flex flex-col gap-0.5">
                      <div className="flex items-center justify-between text-[11px]">
                        <span
                          className={
                            log.level === 'ERROR'
                              ? 'text-rose-400'
                              : log.level === 'EXECUTION'
                              ? 'text-emerald-400'
                              : log.level === 'WARN'
                              ? 'text-amber-400'
                              : 'text-sky-400'
                          }
                        >
                          {log.level} · {log.category}
                        </span>
                        <span className="text-slate-500">
                          {new Date(log.timestamp).toISOString().slice(11, 19)}
                        </span>
                      </div>
                      <div className="text-slate-200 font-sans">{log.message}</div>
                      {log.details && <div className="text-slate-400 text-[11px]">{log.details}</div>}
                    </div>
                  ))}
                </div>
              </section>
            </div>
          </div>
        )}
      </main>

      {/* In-App Confirmation Modal for Critical Execution Actions */}
      {pendingConfirmAction && (
        <div
          className="fixed inset-0 z-50 bg-black/70 backdrop-blur-xs flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="max-w-md w-full bg-[#111827] border border-slate-700 rounded-lg p-5 shadow-2xl">
            <h3 className="text-base font-semibold text-slate-100">
              {pendingConfirmAction === 'emergency-stop'
                ? 'Confirm Emergency Stop'
                : 'Confirm Close All Strategy Positions'}
            </h3>
            <p className="mt-2 text-xs text-slate-300 leading-relaxed">
              {pendingConfirmAction === 'emergency-stop'
                ? 'This halts the autonomous XAUUSD engine immediately, pauses new entries, and requests emergency closure according to your active safety rules.'
                : 'This evaluates and closes all eligible strategy-managed XAUUSD positions according to your active profit-protection rules.'}
            </p>
            <div className="mt-5 flex items-center justify-end gap-2.5 text-xs">
              <button
                type="button"
                disabled={confirmBusy}
                onClick={() => setPendingConfirmAction(null)}
                className="px-3.5 py-2 rounded border border-slate-700 text-slate-300 hover:bg-slate-800 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={confirmBusy}
                onClick={() => void handleConfirmedCriticalAction()}
                className={`px-3.5 py-2 rounded font-semibold disabled:opacity-50 ${
                  pendingConfirmAction === 'emergency-stop'
                    ? 'bg-rose-500 text-white hover:bg-rose-400'
                    : 'bg-amber-500 text-slate-950 hover:bg-amber-400'
                }`}
              >
                {confirmBusy ? 'Executing...' : 'Confirm Action'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
