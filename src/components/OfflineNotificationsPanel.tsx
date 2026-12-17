import React, { useMemo, useState } from 'react';
import type {
  NotificationEntry,
  OfflineAutonomyStats,
  ReconnectSyncPayload,
} from '../types.ts';

interface Props {
  notifications: NotificationEntry[];
  offlineStats?: OfflineAutonomyStats;
  reconnectSync: ReconnectSyncPayload | null;
  onAcknowledgeCatchUp: () => void;
  compact?: boolean;
}

type FilterKind = 'ALL' | 'TRADES' | 'RECOVERY' | 'MARKET';

function formatOfflineSpan(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (mins < 60) return `${mins}m ${remSec}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m`;
}

function formatUptime(sec: number): string {
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  if (mins < 60) return `${mins}m ${sec % 60}s`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

export const OfflineNotificationsPanel: React.FC<Props> = ({
  notifications,
  offlineStats,
  reconnectSync,
  onAcknowledgeCatchUp,
  compact = false,
}) => {
  const [filter, setFilter] = useState<FilterKind>('ALL');

  const filtered = useMemo(() => {
    return notifications.filter((n) => {
      if (filter === 'ALL') return true;
      if (filter === 'TRADES') {
        return n.category === 'TRADE_OPENED' || n.category === 'BASKET_CLOSED';
      }
      if (filter === 'RECOVERY') {
        return (
          n.category === 'RECOVERY' ||
          n.category === 'RATE_LIMIT' ||
          n.category === 'SYSTEM' ||
          n.category === 'EMERGENCY'
        );
      }
      return n.category === 'MARKET_SESSION' || n.category === 'NEWS_GUARD';
    });
  }, [notifications, filter]);

  const showCatchUp =
    reconnectSync &&
    (reconnectSync.missedNotifications.length > 0 || reconnectSync.offlineDurationMs >= 10_000);

  return (
    <section className="bg-[#111827] border border-slate-800 rounded-lg p-5 flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-4 pb-3 border-b border-slate-800">
        <div>
          <h2 className="text-base font-semibold text-slate-100">
            24/7 Offline Backend Operations &amp; Reconnect Notifications
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Persistent backend trades, manages baskets, and recovers autonomously even when Chrome or your phone is offline
          </p>
        </div>

        <div className="flex items-center gap-1 p-1 bg-[#090D16] border border-slate-800 rounded-md text-xs">
          {(
            [
              ['ALL', 'All Events'],
              ['TRADES', 'Trades'],
              ['RECOVERY', 'Recovery'],
              ['MARKET', 'Market & News'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setFilter(id)}
              className={`px-2.5 py-1 rounded transition-colors whitespace-nowrap shrink-0 ${
                filter === id
                  ? 'bg-amber-500 text-slate-950 font-semibold'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Reconnect Catch-Up Briefing (shown when user reconnects after offline activity) */}
      {showCatchUp && reconnectSync && (
        <div className="p-4 rounded-md bg-amber-500/10 border border-amber-500/40 flex flex-wrap items-center justify-between gap-4 text-xs">
          <div className="flex flex-col gap-1">
            <div className="font-semibold text-amber-300">
              Welcome Back · Reconnect Briefing ({reconnectSync.missedNotifications.length} Offline Event
              {reconnectSync.missedNotifications.length === 1 ? '' : 's'}
              {reconnectSync.offlineDurationMs > 0
                ? ` · Offline ${formatOfflineSpan(reconnectSync.offlineDurationMs)}`
                : ''}
              )
            </div>
            <div className="text-slate-300 font-mono tabular-nums text-[11px]">
              Live Engine: {reconnectSync.liveStatus.state} · Recovery:{' '}
              {reconnectSync.liveStatus.recoveryState} · Dir:{' '}
              {reconnectSync.liveStatus.activeDirection} ({reconnectSync.liveStatus.openPositionsCount}{' '}
              Open) · Balance ${reconnectSync.liveStatus.balance.toFixed(2)} · Equity $
              {reconnectSync.liveStatus.equity.toFixed(2)}
            </div>
          </div>
          <button
            type="button"
            onClick={onAcknowledgeCatchUp}
            className="px-3.5 py-1.5 rounded bg-amber-500 text-slate-950 font-semibold hover:bg-amber-400 whitespace-nowrap shrink-0"
          >
            Acknowledge Briefing
          </button>
        </div>
      )}

      {/* Offline Worker Telemetry Strip */}
      {offlineStats && (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4 text-xs pb-3 border-b border-slate-800/80">
          <div>
            <div className="text-slate-400">Backend Execution</div>
            <div className="mt-1 font-mono font-semibold text-emerald-400">24/7 HEADLESS</div>
            <div className="mt-0.5 text-[11px] text-slate-500 font-mono tabular-nums">
              Uptime {formatUptime(offlineStats.autonomousUptimeSec)}
            </div>
          </div>

          <div>
            <div className="text-slate-400">Dashboard Clients</div>
            <div className="mt-1 font-mono font-semibold text-slate-100 tabular-nums">
              {offlineStats.connectedDashboardClients} Connected
            </div>
            <div className="mt-0.5 text-[11px] text-slate-500 font-mono">
              Zero browser dependency
            </div>
          </div>

          <div>
            <div className="text-slate-400">Offline Baskets Opened</div>
            <div className="mt-1 font-mono font-semibold text-slate-100 tabular-nums">
              {offlineStats.tradesExecutedOffline}
            </div>
            <div className="mt-0.5 text-[11px] text-slate-500 font-mono">
              Executed with 0 UI clients
            </div>
          </div>

          <div>
            <div className="text-slate-400">Offline Baskets Closed</div>
            <div className="mt-1 font-mono font-semibold text-slate-100 tabular-nums">
              {offlineStats.basketsClosedOffline}
            </div>
            <div className="mt-0.5 text-[11px] text-slate-500 font-mono">
              Strict $0.50/0.01L enforced
            </div>
          </div>

          <div>
            <div className="text-slate-400">Offline Net Profit</div>
            <div
              className={`mt-1 font-mono font-semibold tabular-nums ${
                offlineStats.offlineNetProfitUsd >= 0 ? 'text-emerald-400' : 'text-rose-400'
              }`}
            >
              {offlineStats.offlineNetProfitUsd >= 0 ? '+' : '-'}$
              {Math.abs(offlineStats.offlineNetProfitUsd).toFixed(2)}
            </div>
            <div className="mt-0.5 text-[11px] text-slate-500 font-mono">
              Realized while browser closed
            </div>
          </div>

          <div>
            <div className="text-slate-400">Offline Auto-Recoveries</div>
            <div className="mt-1 font-mono font-semibold text-slate-100 tabular-nums">
              {offlineStats.recoveriesOffline}
            </div>
            <div className="mt-0.5 text-[11px] text-slate-500 font-mono">
              Autonomous fault recoveries
            </div>
          </div>
        </div>
      )}

      {/* Notification Feed */}
      {filtered.length === 0 ? (
        <div className="py-6 text-center text-xs text-slate-400">
          No autonomous backend notifications recorded in this category yet.
        </div>
      ) : (
        <div className={`${compact ? 'max-h-56' : 'max-h-80'} overflow-y-auto divide-y divide-slate-800/70`}>
          {filtered.slice(0, compact ? 15 : 40).map((item, idx) => (
            <div
              key={item.id ?? `${item.timestamp}-${idx}`}
              className="py-2.5 flex flex-wrap items-start justify-between gap-3 text-xs"
            >
              <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`font-mono text-[11px] font-semibold ${
                      item.severity === 'CRITICAL'
                        ? 'text-rose-400'
                        : item.severity === 'WARN'
                        ? 'text-amber-400'
                        : item.severity === 'SUCCESS'
                        ? 'text-emerald-400'
                        : 'text-sky-400'
                    }`}
                  >
                    {item.category}
                  </span>
                  <span aria-hidden="true" className="text-slate-600">
                    ·
                  </span>
                  <span className="font-semibold text-slate-100">{item.title}</span>
                  {item.offlineGenerated && (
                    <>
                      <span aria-hidden="true" className="text-slate-600">
                        ·
                      </span>
                      <span className="font-mono text-[11px] text-amber-400">
                        Recorded While Offline
                      </span>
                    </>
                  )}
                </div>
                <div className="text-slate-300">{item.message}</div>
                {item.details && (
                  <div className="text-[11px] text-slate-400 font-mono">{item.details}</div>
                )}
              </div>

              <div className="text-right shrink-0 font-mono tabular-nums text-[11px] text-slate-500">
                <div>{new Date(item.timestamp).toISOString().slice(11, 19)} UTC</div>
                {item.profitUsd !== null && item.profitUsd !== undefined && (
                  <div
                    className={
                      item.profitUsd >= 0 ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'
                    }
                  >
                    {item.profitUsd >= 0 ? '+' : '-'}${Math.abs(item.profitUsd).toFixed(2)}
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
};
