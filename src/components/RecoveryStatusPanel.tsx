import React from 'react';
import type { RecoveryState, RecoveryStatus } from '../types.ts';

interface Props {
  recovery: RecoveryStatus | null | undefined;
  canControl: boolean;
  onTriggerRecover: () => Promise<void>;
  compact?: boolean;
}

const RECOVERY_STATES: RecoveryState[] = [
  'RUNNING',
  'MARKET_CLOSED',
  'WAITING_FOR_MARKET_OPEN',
  'API_RATE_LIMITED',
  'WAITING_FOR_API_RECOVERY',
  'NEWS_RESTRICTED',
  'WAITING_FOR_NEWS_EXPIRATION',
  'CONNECTION_LOST',
  'RECONNECTING',
  'SYNCHRONIZING',
  'RECOVERING',
  'RESUMING',
  'ERROR_RECOVERY',
];

function formatCountdown(targetMs: number | null | undefined): string {
  if (!targetMs) return '—';
  const diffSec = Math.max(0, Math.ceil((targetMs - Date.now()) / 1000));
  if (diffSec === 0) return 'Ready';
  const hrs = Math.floor(diffSec / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  const secs = diffSec % 60;
  if (hrs > 0) return `${hrs}h ${String(mins).padStart(2, '0')}m`;
  if (mins > 0) return `${mins}m ${String(secs).padStart(2, '0')}s`;
  return `${secs}s`;
}

export const RecoveryStatusPanel: React.FC<Props> = ({
  recovery,
  canControl,
  onTriggerRecover,
  compact = false,
}) => {
  const [busy, setBusy] = React.useState(false);

  if (!recovery) return null;

  const isRunning = recovery.state === 'RUNNING';
  const isWaiting =
    recovery.state === 'WAITING_FOR_MARKET_OPEN' ||
    recovery.state === 'MARKET_CLOSED' ||
    recovery.state === 'WAITING_FOR_API_RECOVERY' ||
    recovery.state === 'API_RATE_LIMITED' ||
    recovery.state === 'WAITING_FOR_NEWS_EXPIRATION' ||
    recovery.state === 'NEWS_RESTRICTED';

  const stateColor = isRunning
    ? 'text-emerald-400'
    : isWaiting
    ? 'text-amber-400'
    : recovery.state === 'CONNECTION_LOST' || recovery.state === 'ERROR_RECOVERY'
    ? 'text-rose-400'
    : 'text-sky-400';

  const handleRecoverClick = async () => {
    setBusy(true);
    try {
      await onTriggerRecover();
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="bg-[#111827] border border-slate-800 rounded-lg p-5 flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-4 pb-3 border-b border-slate-800">
        <div>
          <h2 className="text-base font-semibold text-slate-100">
            Autonomous Auto-Restart, Auto-Refresh &amp; Recovery Engine
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">{recovery.reason}</p>
        </div>

        <div className="flex items-center gap-3 text-xs font-mono">
          <span className={`font-semibold ${stateColor}`}>{recovery.state}</span>
          {canControl && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleRecoverClick()}
              className="px-3 py-1.5 rounded border border-slate-700 text-slate-200 hover:bg-slate-800 disabled:opacity-40 whitespace-nowrap shrink-0 font-sans"
            >
              {busy ? 'Syncing...' : 'Sync & Refresh Now'}
            </button>
          )}
        </div>
      </div>

      {/* Key Operational Recovery Telemetry Grid */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4 text-xs">
        <div>
          <div className="text-slate-400">Market Session</div>
          <div className={`mt-1 font-mono font-semibold ${recovery.marketOpen ? 'text-emerald-400' : 'text-amber-400'}`}>
            {recovery.marketOpen ? 'OPEN' : 'CLOSED'}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500 font-mono truncate">
            {recovery.marketOpen ? 'Active Quotes' : `Open in ${formatCountdown(recovery.nextMarketOpenAt)}`}
          </div>
        </div>

        <div>
          <div className="text-slate-400">API Rate Limit</div>
          <div className={`mt-1 font-mono font-semibold ${recovery.rateLimited ? 'text-amber-400' : 'text-emerald-400'}`}>
            {recovery.rateLimited ? `429 (${recovery.rateLimitRetryAfterSec}s)` : 'CLEAR'}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500 font-mono">
            Cap {recovery.restRateLimitPerMin ?? 'Auto'}/min
          </div>
        </div>

        <div>
          <div className="text-slate-400">News &amp; Volatility</div>
          <div className={`mt-1 font-mono font-semibold ${recovery.newsRestricted ? 'text-amber-400' : 'text-emerald-400'}`}>
            {recovery.newsRestricted ? 'RESTRICTED' : 'NORMAL'}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500 font-mono">
            {recovery.newsRestricted ? `Clear in ${formatCountdown(recovery.newsExpiresAt)}` : 'Unrestricted'}
          </div>
        </div>

        <div>
          <div className="text-slate-400">Offline Backend</div>
          <div className={`mt-1 font-mono font-semibold ${recovery.offlineAutonomousReady ? 'text-emerald-400' : 'text-amber-400'}`}>
            {recovery.offlineAutonomousReady ? 'INDEPENDENT' : 'PAUSED'}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500 font-mono">
            Watchdog {recovery.watchdogHealthy ? 'ON' : 'OFF'} · SQLite WAL
          </div>
        </div>

        <div>
          <div className="text-slate-400">Protected Open Legs</div>
          <div className="mt-1 font-mono font-semibold text-slate-100 tabular-nums">
            {recovery.openPositionsProtectedCount} Open
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500 font-mono">
            Never closed on reconnect
          </div>
        </div>

        <div>
          <div className="text-slate-400">Auto-Recoveries</div>
          <div className="mt-1 font-mono font-semibold text-slate-100 tabular-nums">
            {recovery.totalRecoveries} Total
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500 font-mono">
            Retries {recovery.retryCount} · {recovery.cleanShutdownRecovered ? 'Crash Recovered' : 'Stable'}
          </div>
        </div>
      </div>

      {/* 13-State Recovery Matrix */}
      <div className="pt-2 border-t border-slate-800/80">
        <div className="text-[11px] text-slate-400 mb-2">13-State Recovery Lifecycle</div>
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-1.5 text-[10px] font-mono">
          {RECOVERY_STATES.map((st) => {
            const active = recovery.state === st;
            return (
              <div
                key={st}
                className={`px-2 py-1 rounded border truncate ${
                  active
                    ? 'bg-amber-500/15 border-amber-500/60 text-amber-300 font-semibold'
                    : 'bg-[#090D16] border-slate-800/80 text-slate-500'
                }`}
                title={st}
              >
                {st}
              </div>
            );
          })}
        </div>
      </div>

      {!compact && recovery.transitions.length > 0 && (
        <div className="pt-2 border-t border-slate-800/80">
          <div className="text-[11px] text-slate-400 mb-2">Recent Recovery Transitions</div>
          <div className="max-h-36 overflow-y-auto divide-y divide-slate-800/60 text-[11px] font-mono">
            {recovery.transitions.slice(0, 8).map((t, i) => (
              <div key={t.id ?? i} className="py-1.5 flex flex-wrap items-center justify-between gap-2">
                <span className="text-slate-200">
                  {t.fromState} → <strong className="text-amber-400">{t.toState}</strong>
                </span>
                <span className="text-slate-400 font-sans truncate max-w-[60%]">{t.reason}</span>
                <span className="text-slate-500 tabular-nums">
                  {new Date(t.timestamp).toISOString().slice(11, 19)} UTC
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
};
