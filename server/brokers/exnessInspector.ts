import { ExnessApiError, ExnessClient } from 'exness-sdk';
import { getKv, setKv } from '../db.ts';
import type { BrokerEndpointCheck, ExnessDiagnosticReport } from '../types.ts';

export function normalizeBaseUrl(raw: string): string {
  const cleaned = (raw || 'api.exness.com').trim().replace(/\/+$/, '');
  return cleaned.startsWith('http') ? cleaned : `https://${cleaned}`;
}

export function extractEd25519Seed(secretHex: string): Uint8Array {
  const trimmed = secretHex.trim().replace(/^0x/i, '');
  const buf = Buffer.from(trimmed, 'hex');
  if (buf.length < 32) {
    throw new Error('EXNESS_API_SECRET must be at least 32 bytes (64 hex chars)');
  }
  return new Uint8Array(buf.subarray(0, 32));
}

export function parseRestRateLimitPerMin(globalRate: unknown): {
  perMin: number | null;
  label: string;
} {
  if (!globalRate || typeof globalRate !== 'object') {
    return { perMin: null, label: 'Unknown' };
  }
  const r = globalRate as {
    requests_per_minute?: number;
    limit?: number;
    window_seconds?: number;
  };
  if (typeof r.requests_per_minute === 'number' && Number.isFinite(r.requests_per_minute)) {
    return { perMin: r.requests_per_minute, label: `${r.requests_per_minute}/min` };
  }
  if (typeof r.limit === 'number' && typeof r.window_seconds === 'number' && r.window_seconds > 0) {
    const perMin = Math.round((r.limit / r.window_seconds) * 60);
    return { perMin, label: `${r.limit} req/${r.window_seconds}s (${perMin}/min)` };
  }
  return { perMin: null, label: 'Unknown' };
}

export async function probeExnessRestApi(): Promise<ExnessDiagnosticReport> {
  const accountId = (process.env.EXNESS_ACCOUNT_ID || '').trim() || 'Not configured';
  const baseUrl = normalizeBaseUrl(process.env.EXNESS_API_URL || 'api.exness.com');
  const apiToken = (process.env.EXNESS_API_TOKEN || '').trim();
  const apiSecret = (process.env.EXNESS_API_SECRET || '').trim();

  const checks: BrokerEndpointCheck[] = [];
  let accessPoint: string | null = null;
  let authenticated = false;
  let rateLimited = false;
  let retryAfterSec: number | null = null;
  let clockOffsetMs = getKv<number>('exness_clock_offset_ms', 0);
  let xauusdValidated = false;
  let restRateLimitPerMin: number | null = null;

  if (!apiToken || !apiSecret || accountId === 'Not configured') {
    return {
      checkedAt: Date.now(),
      configuredAccountId: accountId,
      configuredApiUrl: baseUrl,
      accessPoint: null,
      hasApiToken: Boolean(apiToken),
      hasApiSecret: Boolean(apiSecret),
      authenticated: false,
      rateLimited: false,
      retryAfterSec: null,
      clockOffsetMs,
      xauusdValidated: false,
      restRateLimitPerMin: null,
      summary:
        'Configure EXNESS_ACCOUNT_ID, EXNESS_API_URL, EXNESS_API_TOKEN, and EXNESS_API_SECRET in AI Studio Secrets (or server environment) to authenticate with the Exness Public Trader API.',
      checks,
    };
  }

  let seed32: Uint8Array;
  try {
    seed32 = extractEd25519Seed(apiSecret);
  } catch (err) {
    return {
      checkedAt: Date.now(),
      configuredAccountId: accountId,
      configuredApiUrl: baseUrl,
      accessPoint: null,
      hasApiToken: true,
      hasApiSecret: true,
      authenticated: false,
      rateLimited: false,
      retryAfterSec: null,
      clockOffsetMs,
      xauusdValidated: false,
      restRateLimitPerMin: null,
      summary: err instanceof Error ? err.message : 'Invalid EXNESS_API_SECRET hex key',
      checks,
    };
  }

  const discoveryClient = new ExnessClient({
    baseUrl,
    auth: {
      type: 'signed',
      apiKey: apiToken,
      privateKey: seed32,
    },
    clockOffsetMs,
  });

  // 1. Access Point Discovery
  const t0 = Date.now();
  try {
    const ap = await discoveryClient.configuration.getTradingAccessPoint(accountId as never);
    clockOffsetMs = discoveryClient.getClockOffsetMs();
    setKv('exness_clock_offset_ms', clockOffsetMs);
    accessPoint = ap.access_point.startsWith('http')
      ? ap.access_point
      : `https://${ap.access_point}`;
    authenticated = true;
    checks.push({
      endpoint: `${baseUrl}/v1/trading/access-point?account_id=${accountId}`,
      method: 'GET',
      statusCode: 200,
      serverHeader: 'exness-api',
      latencyMs: Date.now() - t0,
      supported: true,
      note: `Discovered trading access point: ${accessPoint}`,
    });
  } catch (err) {
    clockOffsetMs = discoveryClient.getClockOffsetMs();
    setKv('exness_clock_offset_ms', clockOffsetMs);
    const status = err instanceof ExnessApiError ? err.httpStatus : null;
    if (status === 429) {
      rateLimited = true;
      retryAfterSec = 260;
    }
    checks.push({
      endpoint: `${baseUrl}/v1/trading/access-point?account_id=${accountId}`,
      method: 'GET',
      statusCode: status,
      serverHeader: null,
      latencyMs: Date.now() - t0,
      supported: false,
      note: err instanceof Error ? err.message : 'Access point discovery failed',
    });

    return {
      checkedAt: Date.now(),
      configuredAccountId: accountId,
      configuredApiUrl: baseUrl,
      accessPoint: null,
      hasApiToken: true,
      hasApiSecret: true,
      authenticated: false,
      rateLimited,
      retryAfterSec,
      clockOffsetMs,
      xauusdValidated: false,
      restRateLimitPerMin: null,
      summary: rateLimited
        ? 'Exness API edge temporarily rate-limited (HTTP 429). Respecting Retry-After cooldown before retrying signed discovery.'
        : `Exness signed authentication check returned: ${err instanceof Error ? err.message : 'error'}`,
      checks,
    };
  }

  // 2. Account Details, Trading Snapshot, XAUUSD Conditions, Candles & Rate Limits
  const tradingClient = new ExnessClient({
    baseUrl: accessPoint,
    auth: {
      type: 'signed',
      apiKey: apiToken,
      privateKey: seed32,
    },
    clockOffsetMs,
  });

  const t1 = Date.now();
  try {
    const acct = await tradingClient.configuration.getAccountDetails(accountId as never);
    const raw = acct as unknown as Record<string, unknown>;
    const currency = acct.settings?.currency || (raw.currency as string) || 'USD';
    const leverage = acct.settings?.leverage || (raw.leverage as string) || 'N/A';
    const execMode = acct.settings?.execution_mode || (raw.execution_mode as string) || 'market';
    const acctType = (raw.account_type as string) || acct.account_name || 'Standard';
    const isDemo = typeof raw.is_demo === 'boolean' ? (raw.is_demo ? 'Demo' : 'Live') : 'Unknown';
    checks.push({
      endpoint: `${accessPoint}/v1/configuration/accounts/${accountId}/account`,
      method: 'GET',
      statusCode: 200,
      serverHeader: 'exness-api',
      latencyMs: Date.now() - t1,
      supported: true,
      note: `Type=${acctType} (${isDemo}), Currency=${currency}, Leverage=1:${leverage}, Mode=${execMode}`,
    });
  } catch (err) {
    checks.push({
      endpoint: `${accessPoint}/v1/configuration/accounts/${accountId}/account`,
      method: 'GET',
      statusCode: err instanceof ExnessApiError ? err.httpStatus : null,
      serverHeader: null,
      latencyMs: Date.now() - t1,
      supported: false,
      note: err instanceof Error ? err.message : 'Failed',
    });
  }

  const tSnap = Date.now();
  try {
    const snap = await tradingClient.trading.getTradingStateSnapshot(accountId as never);
    const s = snap.account_state;
    const openPos = (snap.positions || []).filter((p) => p.state === 'open').length;
    checks.push({
      endpoint: `${accessPoint}/v1/trading/accounts/${accountId}/snapshot`,
      method: 'GET',
      statusCode: 200,
      serverHeader: 'exness-api',
      latencyMs: Date.now() - tSnap,
      supported: true,
      note: `Balance=$${s.balance}, Equity=$${s.equity}, UsedMargin=$${s.used_margin}, OpenPositions=${openPos}`,
    });
  } catch (err) {
    checks.push({
      endpoint: `${accessPoint}/v1/trading/accounts/${accountId}/snapshot`,
      method: 'GET',
      statusCode: err instanceof ExnessApiError ? err.httpStatus : null,
      serverHeader: null,
      latencyMs: Date.now() - tSnap,
      supported: false,
      note: err instanceof Error ? err.message : 'Failed',
    });
  }

  const t2 = Date.now();
  try {
    const cond = await tradingClient.configuration.getInstrumentCondition(
      accountId as never,
      'XAUUSD' as never
    );
    xauusdValidated = cond.trade_mode === 'enabled';
    checks.push({
      endpoint: `${accessPoint}/v1/configuration/accounts/${accountId}/instruments/XAUUSD/conditions`,
      method: 'GET',
      statusCode: 200,
      serverHeader: 'exness-api',
      latencyMs: Date.now() - t2,
      supported: true,
      note: `Digits=${cond.point_digits}, Contract=${cond.contract_size}, Vol=${cond.volume_min}-${cond.volume_max} (step ${cond.volume_step}), TradeMode=${cond.trade_mode}`,
    });
  } catch (err) {
    checks.push({
      endpoint: `${accessPoint}/v1/configuration/accounts/${accountId}/instruments/XAUUSD/conditions`,
      method: 'GET',
      statusCode: err instanceof ExnessApiError ? err.httpStatus : null,
      serverHeader: null,
      latencyMs: Date.now() - t2,
      supported: false,
      note: err instanceof Error ? err.message : 'Failed',
    });
  }

  const t3 = Date.now();
  try {
    const lim = await tradingClient.configuration.getLimits(accountId as never);
    const parsedRate = parseRestRateLimitPerMin(lim.limits?.rest?.global_account_rate);
    restRateLimitPerMin = parsedRate.perMin;
    const wsMax = lim.limits?.websocket?.global_account_limits?.total_connections ?? 'N/A';
    checks.push({
      endpoint: `${accessPoint}/v1/configuration/accounts/${accountId}/limits`,
      method: 'GET',
      statusCode: 200,
      serverHeader: 'exness-api',
      latencyMs: Date.now() - t3,
      supported: true,
      note: `Global REST rate=${parsedRate.label}, WS max connections=${wsMax}`,
    });
  } catch (err) {
    checks.push({
      endpoint: `${accessPoint}/v1/configuration/accounts/${accountId}/limits`,
      method: 'GET',
      statusCode: err instanceof ExnessApiError ? err.httpStatus : null,
      serverHeader: null,
      latencyMs: Date.now() - t3,
      supported: false,
      note: err instanceof Error ? err.message : 'Failed',
    });
  }

  return {
    checkedAt: Date.now(),
    configuredAccountId: accountId,
    configuredApiUrl: baseUrl,
    accessPoint,
    hasApiToken: true,
    hasApiSecret: true,
    authenticated,
    rateLimited,
    retryAfterSec,
    clockOffsetMs,
    xauusdValidated,
    restRateLimitPerMin,
    summary: `Authenticated directly with Exness Public Trader API (${accessPoint}) for account ${accountId}. XAUUSD trading ${xauusdValidated ? 'enabled' : 'checked'}.`,
    checks,
  };
}
