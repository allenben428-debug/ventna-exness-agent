import React from 'react';
import type { ExnessDiagnosticReport, VerificationTestResult } from '../types.ts';

interface Props {
  diagnostics: ExnessDiagnosticReport | null;
  tests: VerificationTestResult[];
  canControl: boolean;
  runningTests: boolean;
  probingExness: boolean;
  onRunTests: () => void;
  onProbeExness: () => void;
}

export const VerificationPanel: React.FC<Props> = ({
  diagnostics,
  tests,
  canControl,
  runningTests,
  probingExness,
  onRunTests,
  onProbeExness,
}) => {
  const passedCount = tests.filter((t) => t.status === 'PASSED').length;

  return (
    <div className="flex flex-col gap-6">
      {/* Exness Public Trader API Probe Report */}
      <section className="bg-[#111827] border border-slate-800 rounded-lg p-5">
        <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-slate-800">
          <div>
            <h2 className="text-base font-semibold text-slate-100">
              Exness Public Trader API Authentication & Access-Point Discovery
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Ed25519 signed discovery against EXNESS_API_URL (api.exness.com) with automatic server clock-offset sync
            </p>
          </div>
          <button
            type="button"
            onClick={onProbeExness}
            disabled={!canControl || probingExness}
            className="px-4 py-2 text-xs font-medium rounded-md border border-slate-700 text-slate-200 hover:bg-slate-800 disabled:opacity-40 transition-colors whitespace-nowrap shrink-0"
          >
            {probingExness ? 'Connecting Exness...' : 'Verify Exness API'}
          </button>
        </div>

        {diagnostics ? (
          <div className="mt-4 flex flex-col gap-4">
            <div className="p-3.5 rounded-md bg-[#090D16] border border-slate-800 text-xs text-slate-300 leading-relaxed">
              <div className="font-semibold text-amber-400 mb-1">
                {diagnostics.authenticated
                  ? `Authenticated (${diagnostics.accessPoint})`
                  : diagnostics.rateLimited
                  ? `Cloudflare Cooldown (${diagnostics.retryAfterSec ?? 260}s)`
                  : `Exness Check (${diagnostics.configuredApiUrl})`}
              </div>
              <p>{diagnostics.summary}</p>
              <div className="mt-2 flex flex-wrap gap-4 text-[11px] font-mono text-slate-400">
                <span>Account: {diagnostics.configuredAccountId}</span>
                <span>EXNESS_API_TOKEN: {diagnostics.hasApiToken ? 'Configured' : 'Unset'}</span>
                <span>EXNESS_API_SECRET: {diagnostics.hasApiSecret ? 'Configured (Ed25519)' : 'Unset'}</span>
                <span>Clock Offset: {diagnostics.clockOffsetMs}ms</span>
                <span>XAUUSD: {diagnostics.xauusdValidated ? 'Enabled' : 'Pending'}</span>
                <span>Rate Limit: {diagnostics.restRateLimitPerMin ?? '—'}/min</span>
              </div>
            </div>

            {diagnostics.checks.length > 0 && (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-800 text-slate-400">
                      <th className="py-2 pr-4 font-medium">Endpoint</th>
                      <th className="py-2 pr-4 font-medium">Status</th>
                      <th className="py-2 pr-4 font-medium text-right">Latency</th>
                      <th className="py-2 font-medium">Detail</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70 font-mono tabular-nums">
                    {diagnostics.checks.map((c) => (
                      <tr key={c.endpoint}>
                        <td className="py-2 pr-4 text-slate-200">{c.endpoint}</td>
                        <td
                          className={`py-2 pr-4 ${
                            c.supported ? 'text-emerald-400' : 'text-amber-400'
                          }`}
                        >
                          {c.statusCode ?? 'ERR'}
                        </td>
                        <td className="py-2 pr-4 text-right text-slate-300">{c.latencyMs}ms</td>
                        <td className="py-2 font-sans text-slate-400">{c.note}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        ) : (
          <div className="py-6 text-xs text-slate-400">
            Unlock operator controls and click "Verify Exness API" to run signed access-point discovery.
          </div>
        )}
      </section>

      {/* End-to-End & Microstructure Verification Suite */}
      <section className="bg-[#111827] border border-slate-800 rounded-lg p-5">
        <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-slate-800">
          <div>
            <h2 className="text-base font-semibold text-slate-100">
              End-to-End &amp; Recovery Verification Suite ({passedCount}/{tests.length || 46} Passed)
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Executes order, strict $0.50/0.01L basket profit, $1+ capital-adaptive sizing, permanent 24/7 aggressive operation, partial failure recovery, WebSocket reconnect, market close/reopen, HTTP 429 recovery, news expiration, crash recovery, offline autonomy, and intelligent loss-recovery checks
            </p>
          </div>
          <button
            type="button"
            onClick={onRunTests}
            disabled={!canControl || runningTests}
            className="px-4 py-2 text-xs font-semibold rounded-md bg-amber-500 text-slate-950 hover:bg-amber-400 disabled:opacity-40 transition-colors whitespace-nowrap shrink-0"
          >
            {runningTests ? 'Running Verification...' : `Run All ${tests.length || 44} Verification Tests`}
          </button>
        </div>

        {tests.length === 0 ? (
          <div className="py-8 text-center text-xs text-slate-400">
            Unlock operator controls and click "Run All 44 Verification Tests" to generate verified test evidence.
          </div>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400">
                  <th className="py-2 pr-3 font-medium">Test</th>
                  <th className="py-2 pr-4 font-medium">Check</th>
                  <th className="py-2 pr-4 font-medium">Outcome</th>
                  <th className="py-2 pr-4 font-medium text-right">Duration</th>
                  <th className="py-2 font-medium">Observed Evidence</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {tests.map((t) => (
                  <tr key={t.testNumber} className="hover:bg-slate-800/30">
                    <td className="py-2.5 pr-3 font-mono tabular-nums text-slate-400">
                      #{String(t.testNumber).padStart(2, '0')}
                    </td>
                    <td className="py-2.5 pr-4 font-medium text-slate-200 whitespace-nowrap">
                      {t.name}
                    </td>
                    <td className="py-2.5 pr-4 font-mono font-semibold whitespace-nowrap">
                      <span
                        className={
                          t.status === 'PASSED'
                            ? 'text-emerald-400'
                            : t.status === 'UNSUPPORTED'
                            ? 'text-amber-400'
                            : 'text-rose-400'
                        }
                      >
                        {t.status}
                      </span>
                    </td>
                    <td className="py-2.5 pr-4 text-right font-mono tabular-nums text-slate-400">
                      {t.durationMs}ms
                    </td>
                    <td className="py-2.5 text-slate-300 font-mono text-[11px]">{t.evidence}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
};
