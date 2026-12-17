import type { Candle, MarketTick, RiskConfig, VolatilityNewsEvent, VolatilityStatus } from './types.ts';

/**
 * Volatility and High-Impact Economic News Monitor for XAUUSD & BTCUSD Macro Drivers.
 * Evaluates:
 * 1. High-Impact US Economic Releases (Fed Interest Rate Decisions, CPI, NFP, PCE, PPI)
 * 2. Real-time Spread Expansion vs baseline average
 * 3. ATR Volatility Spikes / abnormal regime surge
 */

interface RollingMetric {
  spreadHistory: number[];
  atrHistory: number[];
  cooldownUntil: number;
}

const rollingState: RollingMetric = {
  spreadHistory: [],
  atrHistory: [],
  cooldownUntil: 0,
};

// Generates scheduled high-impact events for the current active week
function getMacroEconomicCalendar(): VolatilityNewsEvent[] {
  const now = new Date();
  const currentDay = now.getUTCDay(); // 0 is Sunday, 5 is Friday
  const startOfWeekMs = now.getTime() - (currentDay === 0 ? 6 : currentDay - 1) * 86_400_000;
  const monday = new Date(startOfWeekMs);
  monday.setUTCHours(0, 0, 0, 0);

  const makeEvent = (
    id: string,
    title: string,
    dayOffset: number,
    utcHour: number,
    utcMinute: number,
    currency = 'USD'
  ): VolatilityNewsEvent => {
    const eventDate = new Date(monday.getTime() + dayOffset * 86_400_000);
    eventDate.setUTCHours(utcHour, utcMinute, 0, 0);
    const eventTime = eventDate.getTime();
    const diffMin = (Date.now() - eventTime) / 60_000;

    let status: VolatilityNewsEvent['status'] = 'UPCOMING';
    if (diffMin >= -15 && diffMin <= 25) {
      status = 'ACTIVE';
    } else if (diffMin > 25) {
      status = 'PASSED';
    }

    return {
      id,
      title,
      impact: 'HIGH',
      time: eventTime,
      currency,
      status,
    };
  };

  return [
    makeEvent('CPI_RELEASE', 'US CPI Inflation YoY / MoM', 2, 13, 30),
    makeEvent('FOMC_RATE_DECISION', 'Federal Reserve FOMC Interest Rate Decision', 2, 19, 0),
    makeEvent('FOMC_PRESS_CONF', 'Fed Chair Powell Press Conference', 2, 19, 30),
    makeEvent('PPI_FINAL_DEMAND', 'US PPI Final Demand & Core PPI', 3, 13, 30),
    makeEvent('JOBLESS_CLAIMS', 'US Initial Jobless Claims & Continuing Claims', 3, 13, 30),
    makeEvent('NFP_EMPLOYMENT', 'US Non-Farm Payrolls (NFP) & Unemployment Rate', 4, 13, 30),
    makeEvent('CORE_PCE_INFLATION', 'US Core PCE Price Index (Fed Preferred Metric)', 4, 13, 30),
  ];
}

export function evaluateVolatilityAndNews(
  tick: MarketTick | null,
  m1Candles: Candle[],
  m1Atr: number | null,
  riskConfig: RiskConfig
): VolatilityStatus {
  if (!tick) {
    return {
      inAbnormalVolatility: false,
      spreadExpansionRatio: 1.0,
      atrSurgeRatio: 1.0,
      activeNewsEvents: [],
      reason: null,
      cooldownRemainingSec: 0,
    };
  }

  // Update rolling spread history (last 40 ticks)
  rollingState.spreadHistory.push(tick.spreadPoints);
  if (rollingState.spreadHistory.length > 50) {
    rollingState.spreadHistory.shift();
  }

  // Baseline spread is 30th-percentile of recent ticks (or scaled to 3-digit Exness XAUUSD quotes during warm-up)
  const sortedSpreads = [...rollingState.spreadHistory].sort((a, b) => a - b);
  const warmFallback = Math.max(
    120,
    Math.round((riskConfig.maxSpreadPoints || 250) * 0.75),
    tick.spreadPoints
  );
  const baselineSpread =
    sortedSpreads.length >= 10
      ? Math.max(40, sortedSpreads[Math.floor(sortedSpreads.length * 0.3)])
      : warmFallback;

  const spreadExpansionRatio = Number((tick.spreadPoints / baselineSpread).toFixed(2));

  // Update rolling ATR history
  if (typeof m1Atr === 'number' && m1Atr > 0) {
    rollingState.atrHistory.push(m1Atr);
    if (rollingState.atrHistory.length > 30) {
      rollingState.atrHistory.shift();
    }
  }
  const baselineAtr =
    rollingState.atrHistory.length >= 5
      ? Math.max(0.3, rollingState.atrHistory.reduce((a, b) => a + b, 0) / rollingState.atrHistory.length)
      : typeof m1Atr === 'number' && m1Atr > 0
      ? m1Atr
      : 1.2;

  const currentAtr = typeof m1Atr === 'number' && m1Atr > 0 ? m1Atr : baselineAtr;
  const atrSurgeRatio = Number((currentAtr / baselineAtr).toFixed(2));

  // High-Impact Economic News Schedule
  const calendar = getMacroEconomicCalendar();
  const activeEvents = calendar.filter((e) => e.status === 'ACTIVE');

  const maxSpreadMult = Math.max(1.8, riskConfig.maxSpreadExpansionMultiplier ?? 2.5);
  const maxAtrSurgeMult = Math.max(1.5, riskConfig.atrSurgeMultiplier ?? 2.0);

  const now = Date.now();
  let inAbnormal = false;
  let reason: string | null = null;

  if (activeEvents.length > 0 && riskConfig.volatilityNewsGuard !== false) {
    inAbnormal = true;
    const maxEventExpiry = Math.max(
      ...activeEvents.map((e) => e.time + 25 * 60_000)
    );
    rollingState.cooldownUntil = Math.max(rollingState.cooldownUntil, now + 60_000, maxEventExpiry);
    reason = `High-Impact Economic Release Active: ${activeEvents.map((e) => e.title).join('; ')} — new entries guarded`;
  } else if (spreadExpansionRatio >= maxSpreadMult) {
    inAbnormal = true;
    rollingState.cooldownUntil = Math.max(rollingState.cooldownUntil, now + 25_000);
    reason = `Abnormal Spread Expansion: ${tick.spreadPoints} pts (${spreadExpansionRatio}x baseline ${baselineSpread} pts >= ${maxSpreadMult}x cap)`;
  } else if (atrSurgeRatio >= maxAtrSurgeMult && currentAtr > 2.5) {
    inAbnormal = true;
    rollingState.cooldownUntil = Math.max(rollingState.cooldownUntil, now + 20_000);
    reason = `Extreme ATR Surge: ATR(M1) $${currentAtr.toFixed(2)} (${atrSurgeRatio}x baseline $${baselineAtr.toFixed(2)})`;
  } else if (now < rollingState.cooldownUntil) {
    inAbnormal = true;
    const rem = Math.ceil((rollingState.cooldownUntil - now) / 1000);
    reason = `Volatility cooldown active (${rem}s remaining for spread/volatility normalization)`;
  } else if (rollingState.cooldownUntil > 0 && now >= rollingState.cooldownUntil) {
    rollingState.cooldownUntil = 0;
  }

  const cooldownRemainingSec = Math.max(0, Math.ceil((rollingState.cooldownUntil - now) / 1000));

  return {
    inAbnormalVolatility: inAbnormal,
    spreadExpansionRatio,
    atrSurgeRatio,
    activeNewsEvents: activeEvents,
    reason,
    cooldownRemainingSec,
    cooldownUntil: rollingState.cooldownUntil > now ? rollingState.cooldownUntil : undefined,
  };
}

export function setVolatilityCooldownForTest(cooldownUntilMs: number): void {
  rollingState.cooldownUntil = cooldownUntilMs;
}

export function getVolatilityCooldownUntil(): number {
  return rollingState.cooldownUntil;
}

