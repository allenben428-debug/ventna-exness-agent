import crypto from 'node:crypto';
import { GoogleGenAI } from '@google/genai';
import type {
  DecisionEngineOutput,
  MarketFeaturesSnapshot,
  MarketTick,
  OrderDirection,
} from './types.ts';

export interface StructuredDecisionPayload {
  symbol: string;
  candle_type: string;
  trend_regime: string;
  price_velocity: MarketFeaturesSnapshot['price_velocity'];
  price_acceleration: MarketFeaturesSnapshot['price_acceleration'];
  tick_momentum: MarketFeaturesSnapshot['tick_momentum'];
  spread_health: MarketFeaturesSnapshot['spread_health'];
  volatility: MarketFeaturesSnapshot['volatility'];
  signal_alignment: MarketFeaturesSnapshot['signal_alignment'];
  timestamp: string;
  data_quality: MarketFeaturesSnapshot['data_quality'];
}

export function buildStructuredDecisionPayload(
  features: MarketFeaturesSnapshot
): StructuredDecisionPayload {
  return {
    symbol: features.symbol,
    candle_type: features.candle_type,
    trend_regime: features.trend_regime,
    price_velocity: features.price_velocity,
    price_acceleration: features.price_acceleration,
    tick_momentum: features.tick_momentum,
    spread_health: features.spread_health,
    volatility: features.volatility,
    signal_alignment: features.signal_alignment,
    timestamp: features.timestamp,
    data_quality: features.data_quality,
  };
}

export function validateDecisionOutput(
  candidate: Partial<DecisionEngineOutput>,
  refPrice: number,
  atr14: number,
  nowMs: number = Date.now()
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];

  if (candidate.action !== 'BUY' && candidate.action !== 'SELL' && candidate.action !== 'HOLD') {
    errors.push('Invalid decision action (must be BUY, SELL, or HOLD)');
  }
  if (
    typeof candidate.confidence !== 'number' ||
    !Number.isFinite(candidate.confidence) ||
    candidate.confidence < 0 ||
    candidate.confidence > 100
  ) {
    errors.push('Invalid confidence score (must be 0-100)');
  }
  if (typeof candidate.explanation !== 'string' || candidate.explanation.trim().length < 5) {
    errors.push('Missing strategy explanation');
  }
  if (!Array.isArray(candidate.entryConditions)) {
    errors.push('Missing entryConditions array');
  }
  if (
    typeof candidate.expiresAt !== 'number' ||
    !Number.isFinite(candidate.expiresAt) ||
    candidate.expiresAt <= nowMs
  ) {
    errors.push('Decision signal expired or missing expiry timestamp');
  }

  const sl = candidate.suggestedStopLoss;
  const tp = candidate.suggestedTakeProfit;
  if (typeof sl !== 'number' || !Number.isFinite(sl) || sl < 0) {
    errors.push('Invalid suggestedStopLoss');
  }
  if (typeof tp !== 'number' || !Number.isFinite(tp) || tp < 0) {
    errors.push('Invalid suggestedTakeProfit');
  }

  if (
    candidate.action === 'BUY' &&
    typeof sl === 'number' &&
    typeof tp === 'number' &&
    refPrice > 0
  ) {
    if (sl <= 0 || sl >= refPrice) {
      errors.push(`BUY suggested SL (${sl}) must be > 0 and below price (${refPrice})`);
    }
    if (tp <= refPrice) {
      errors.push(`BUY suggested TP (${tp}) must be above price (${refPrice})`);
    }
    if (refPrice - sl > Math.max(25, atr14 * 8)) {
      errors.push('BUY suggested SL distance exceeds 8x ATR safety envelope');
    }
  }

  if (
    candidate.action === 'SELL' &&
    typeof sl === 'number' &&
    typeof tp === 'number' &&
    refPrice > 0
  ) {
    if (sl <= refPrice) {
      errors.push(`SELL suggested SL (${sl}) must be above price (${refPrice})`);
    }
    if (tp <= 0 || tp >= refPrice) {
      errors.push(`SELL suggested TP (${tp}) must be > 0 and below price (${refPrice})`);
    }
    if (sl - refPrice > Math.max(25, atr14 * 8)) {
      errors.push('SELL suggested SL distance exceeds 8x ATR safety envelope');
    }
  }

  return { valid: errors.length === 0, errors };
}

export class MarketDecisionEngine {
  private aiClient: GoogleGenAI | null = null;
  private cachedGeminiDecision: DecisionEngineOutput | null = null;
  private lastGeminiAttemptAt = 0;
  private geminiInFlight = false;
  private readonly geminiCooldownMs = 15_000;

  constructor() {
    const key = (process.env.GEMINI_API_KEY || '').trim();
    if (key && key !== 'MY_GEMINI_API_KEY' && key.length >= 16) {
      this.aiClient = new GoogleGenAI({
        apiKey: key,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });
    }
  }

  public evaluate(
    features: MarketFeaturesSnapshot,
    tick: MarketTick | null,
    nowMs: number = Date.now()
  ): DecisionEngineOutput {
    const refPrice = tick?.mid ?? features.candle.close;
    const atr = Math.max(0.25, features.volatility.atr14 || 1.0);

    // Kick off non-blocking background Gemini Interactions interpretation when configured
    if (this.aiClient && !this.geminiInFlight && nowMs - this.lastGeminiAttemptAt >= this.geminiCooldownMs) {
      this.refreshGeminiDecisionAsync(features, tick, nowMs).catch(() => {});
    }

    // Use cached Gemini structured output only if fresh, directional (not stale HOLD), and valid
    if (
      this.cachedGeminiDecision &&
      this.cachedGeminiDecision.action !== 'HOLD' &&
      this.cachedGeminiDecision.expiresAt > nowMs
    ) {
      const check = validateDecisionOutput(this.cachedGeminiDecision, refPrice, atr, nowMs);
      if (check.valid) {
        return this.cachedGeminiDecision;
      }
    }

    return this.buildDeterministicDecision(features, tick, nowMs);
  }

  public buildDeterministicDecision(
    features: MarketFeaturesSnapshot,
    tick: MarketTick | null,
    nowMs: number = Date.now()
  ): DecisionEngineOutput {
    const align = features.signal_alignment;
    const atr = Math.max(0.25, features.volatility.atr14 || 1.0);
    const refBid = tick?.bid ?? features.candle.close;
    const refAsk = tick?.ask ?? features.candle.close;

    let action: OrderDirection | 'HOLD' = 'HOLD';
    let confidence = Math.max(align.buyScore, align.sellScore);

    if (align.authorizedByScore && align.dominantDirection !== 'HOLD') {
      action = align.dominantDirection;
    } else {
      confidence = Math.min(confidence, 52);
    }

    const slDist = Number(Math.max(0.60, atr * 1.4).toFixed(3));
    const tpDist = Number(Math.max(1.00, atr * 2.1).toFixed(3));

    const entryPrice = action === 'BUY' ? refAsk : action === 'SELL' ? refBid : (tick?.mid ?? features.candle.close);
    const suggestedStopLoss =
      action === 'BUY'
        ? Number((entryPrice - slDist).toFixed(3))
        : action === 'SELL'
        ? Number((entryPrice + slDist).toFixed(3))
        : Number((entryPrice - slDist).toFixed(3));
    const suggestedTakeProfit =
      action === 'BUY'
        ? Number((entryPrice + tpDist).toFixed(3))
        : action === 'SELL'
        ? Number((entryPrice - tpDist).toFixed(3))
        : Number((entryPrice + tpDist).toFixed(3));

    const entryConditions = [
      `Regime=${features.trend_regime}`,
      `Candle=${features.candle_type}`,
      `Vel=${features.price_velocity.direction} (${features.price_velocity.strength})`,
      `Acc=${features.price_acceleration.condition}`,
      `Ticks B:${Math.round(features.tick_momentum.bullishTickRatio * 100)}%/S:${Math.round(features.tick_momentum.bearishTickRatio * 100)}%`,
      features.spread_health.reason,
    ];

    const explanation =
      action === 'HOLD'
        ? `HOLD: ${align.rejectionReasons[0] || 'Microstructure alignment insufficient'} (BUY ${align.buyScore}/100, SELL ${align.sellScore}/100)`
        : `${action} alignment ${confidence}/100: ${features.trend_regime} + ${features.candle_type} + ${features.price_velocity.direction} velocity + ${features.price_acceleration.condition}`;

    const candidate: DecisionEngineOutput = {
      id: `DEC-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
      action,
      confidence,
      explanation,
      entryConditions,
      suggestedStopLoss,
      suggestedTakeProfit,
      issuedAt: nowMs,
      expiresAt: nowMs + 25_000,
      source: 'DETERMINISTIC_SYNTHESIS',
      valid: true,
      validationErrors: [],
    };

    const val = validateDecisionOutput(candidate, entryPrice, atr, nowMs);
    candidate.valid = val.valid;
    candidate.validationErrors = val.errors;
    if (!val.valid) {
      candidate.action = 'HOLD';
    }
    return candidate;
  }

  private async refreshGeminiDecisionAsync(
    features: MarketFeaturesSnapshot,
    tick: MarketTick | null,
    nowMs: number
  ): Promise<void> {
    if (!this.aiClient) return;
    this.geminiInFlight = true;
    this.lastGeminiAttemptAt = nowMs;

    const payload = buildStructuredDecisionPayload(features);
    const refPrice = tick?.mid ?? features.candle.close;
    const atr = Math.max(0.25, features.volatility.atr14 || 1.0);

    try {
      const interaction = await this.aiClient.interactions.create({
        model: 'gemini-4-hydrogen',
        store: false,
        system_instruction:
          'You are the VENTNA EXNESS AGENT quantitative decision interpreter. You receive precomputed deterministic XAUUSD microstructure features. NEVER recalculate features or ignore RANGE / doji / stale / spread risks. Return BUY, SELL, or HOLD with realistic ATR-scaled SL/TP levels and concise explanation.',
        input: JSON.stringify(payload),
        generation_config: { thinking_level: 'low' },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['BUY', 'SELL', 'HOLD'] },
              confidence: { type: 'number' },
              explanation: { type: 'string' },
              entry_conditions: { type: 'array', items: { type: 'string' } },
              suggested_stop_loss: { type: 'number' },
              suggested_take_profit: { type: 'number' },
              expiry_seconds: { type: 'number' },
            },
            required: [
              'action',
              'confidence',
              'explanation',
              'entry_conditions',
              'suggested_stop_loss',
              'suggested_take_profit',
              'expiry_seconds',
            ],
          },
        },
      });

      const rawText = interaction.output_text?.trim();
      if (!rawText) return;
      const parsed = JSON.parse(rawText) as {
        action?: OrderDirection | 'HOLD';
        confidence?: number;
        explanation?: string;
        entry_conditions?: string[];
        suggested_stop_loss?: number;
        suggested_take_profit?: number;
        expiry_seconds?: number;
      };

      const doneNow = Date.now();
      const expirySec = Math.max(5, Math.min(45, Number(parsed.expiry_seconds ?? 20)));
      const out: DecisionEngineOutput = {
        id: `GDEC-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
        action: parsed.action === 'BUY' || parsed.action === 'SELL' ? parsed.action : 'HOLD',
        confidence: Math.max(0, Math.min(100, Math.round(Number(parsed.confidence ?? 0)))),
        explanation: String(parsed.explanation || 'Structured interpretation'),
        entryConditions: Array.isArray(parsed.entry_conditions)
          ? parsed.entry_conditions.map(String).slice(0, 8)
          : [],
        suggestedStopLoss: Number(Number(parsed.suggested_stop_loss ?? 0).toFixed(3)),
        suggestedTakeProfit: Number(Number(parsed.suggested_take_profit ?? 0).toFixed(3)),
        issuedAt: doneNow,
        expiresAt: doneNow + expirySec * 1000,
        source: 'GEMINI_INTERACTIONS',
        valid: true,
        validationErrors: [],
      };

      const check = validateDecisionOutput(out, refPrice, atr, doneNow);
      out.valid = check.valid;
      out.validationErrors = check.errors;
      if (check.valid) {
        this.cachedGeminiDecision = out;
      }
    } catch {
      // Deterministic synthesis seamlessly remains active if Gemini endpoint is unreachable/rate-limited
    } finally {
      this.geminiInFlight = false;
    }
  }
}
