import type { User } from 'firebase/auth';
import {
  deleteDoc,
  doc,
  getDoc,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import { useEffect, useRef } from 'react';
import { db } from '../firebase.ts';
import { handleFirestoreError, OperationType } from '../firestoreErrors.ts';
import type { EngineSnapshot, RiskConfig } from '../types.ts';

const clamp = (n: number, min: number, max: number) =>
  Math.max(min, Math.min(max, Number.isFinite(n) ? n : min));

const cleanId = (raw: string, fallback = 'ID') => {
  const safe = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
  return safe.length > 0 ? safe : fallback;
};

function buildTradingSettingsPayload(uid: string, cfg: RiskConfig) {
  const freq =
    cfg.tradingFrequency === 'SELECTIVE' ||
    cfg.tradingFrequency === 'ACTIVE' ||
    cfg.tradingFrequency === 'AGGRESSIVE'
      ? cfg.tradingFrequency
      : 'AGGRESSIVE';

  return {
    ownerId: uid,
    tradingFrequency: freq,
    dynamicLotSizing: Boolean(cfg.dynamicLotSizing),
    simultaneousOrdersCount: clamp(Math.round(cfg.simultaneousOrdersCount || 5), 1, 15),
    referenceCapitalUsd: clamp(cfg.referenceCapitalUsd || 10, 1, 10000),
    referenceLotSize: clamp(cfg.referenceLotSize || 0.01, 0.001, 10),
    maxBasketExposureLots: clamp(cfg.maxBasketExposureLots || 5, 0.01, 50),
    maxMarginUtilizationPct: clamp(cfg.maxMarginUtilizationPct || 95, 5, 98),
    maxDailyDrawdownPct: clamp(cfg.maxDailyDrawdownPct || 5, 0.5, 15),
    basketTakeProfitUsd: clamp(cfg.basketTakeProfitUsd || 10, 1, 5000),
    basketMaxLossUsd: clamp(cfg.basketMaxLossUsd || 8, 1, 5000),
    basketTrailingActivationUsd: clamp(cfg.basketTrailingActivationUsd || 7, 1, 2000),
    basketTrailingDistanceUsd: clamp(cfg.basketTrailingDistanceUsd || 2, 0.5, 500),
    breakevenLockBufferUsd: clamp(cfg.breakevenLockBufferUsd ?? 0.5, 0.1, 500),
    studyCooldownSec: clamp(Math.round(cfg.studyCooldownSec ?? 10), 0, 120),
    minProfitBeforeCloseUsd: clamp(cfg.minProfitBeforeCloseUsd ?? 0.01, 0, 500),
    neverCloseAtLoss: Boolean(cfg.neverCloseAtLoss ?? true),
    enableTrendHold: Boolean(cfg.enableTrendHold ?? true),
    volatilityNewsGuard: Boolean(cfg.volatilityNewsGuard ?? true),
    enableBasketProfitClosing: Boolean(cfg.enableBasketProfitClosing ?? true),
    enableBasketTrailing: Boolean(cfg.enableBasketTrailing ?? true),
    enableBasketBreakeven: Boolean(cfg.enableBasketBreakeven ?? true),
    closeOnAnyProfit: Boolean(cfg.closeOnAnyProfit ?? false),
    dynamicBasketPlSl: Boolean(cfg.dynamicBasketPlSl ?? true),
    maxSpreadPoints: clamp(cfg.maxSpreadPoints || 65, 10, 250),
    minSignalConfidence: clamp(cfg.minSignalConfidence || 54, 40, 95),
  };
}

export async function syncTradingSettingsToFirestore(
  user: User,
  riskConfig: RiskConfig
): Promise<void> {
  if (!user.emailVerified) return;
  const uid = user.uid;
  const path = `trading_settings/${uid}`;
  try {
    const ref = doc(db, 'trading_settings', uid);
    const snap = await getDoc(ref);
    const data = buildTradingSettingsPayload(uid, riskConfig);
    if (!snap.exists()) {
      await setDoc(ref, {
        ...data,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      const { ownerId: _o, ...updateFields } = data;
      await updateDoc(ref, {
        ...updateFields,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export function useFirestoreSnapshotSync(
  user: User | null,
  snapshot: EngineSnapshot | null,
  onSyncError?: (msg: string | null) => void
) {
  const lastSyncAtRef = useRef(0);
  const syncedOpenIdsRef = useRef<Set<string>>(new Set());
  const syncedClosedIdsRef = useRef<Set<string>>(new Set());
  const syncedLogIdsRef = useRef<Set<string>>(new Set());
  const syncedEventIdsRef = useRef<Set<string>>(new Set());
  const syncedSignalIdsRef = useRef<Set<string>>(new Set());
  const settingsSyncedRef = useRef(false);
  const lastDigestRef = useRef('');

  useEffect(() => {
    if (!user || !user.emailVerified || !snapshot) return;

    const digest = JSON.stringify({
      s: snapshot.state,
      m: snapshot.mode,
      r: snapshot.autonomousRunning,
      p: snapshot.newEntriesPaused,
      d: snapshot.activeDirection,
      bId: snapshot.activeBasket?.basketId,
      bNet: snapshot.activeBasket?.netProfit,
      open: snapshot.openPositions.map((o) => [o.executionId, o.netProfit, o.status]),
      closed: snapshot.recentClosedPositions[0]?.executionId,
      eq: snapshot.account.equity,
      sig: snapshot.latestSignal?.id,
      sh: snapshot.signalHistory?.[0]?.id,
      gate: snapshot.executionGateResult?.statusLabel,
      dec: snapshot.decisionEngineOutput?.id,
      log: snapshot.auditLogs[0]?.id,
      ev: snapshot.stateTransitions[0]?.id,
    });

    const now = Date.now();
    if (digest === lastDigestRef.current && now - lastSyncAtRef.current < 15_000) {
      return;
    }
    if (now - lastSyncAtRef.current < 3_500) {
      return;
    }

    lastDigestRef.current = digest;
    lastSyncAtRef.current = now;

    const uid = user.uid;

    const runSync = async () => {
      try {
        // 1. trading_settings (initial sync if missing)
        if (!settingsSyncedRef.current) {
          settingsSyncedRef.current = true;
          await syncTradingSettingsToFirestore(user, snapshot.riskConfig);
        }

        // 2. agent_state/{uid}
        const agentRef = doc(db, 'agent_state', uid);
        const agentSnap = await getDoc(agentRef);
        const agentCore = {
          workerId: (snapshot.workerId || 'WRK').slice(0, 64),
          mode: snapshot.mode,
          state: snapshot.state.slice(0, 48),
          autonomousRunning: Boolean(snapshot.autonomousRunning),
          newEntriesPaused: Boolean(snapshot.newEntriesPaused),
          activeDirection: snapshot.activeDirection,
          directionLockStatus: snapshot.directionLockStatus,
          basketId: (snapshot.activeBasket?.basketId || snapshot.directionLockBasketId || '').slice(0, 64),
          basketNetProfit: Number(snapshot.activeBasket?.netProfit ?? 0),
          basketPeakProfit: Number(snapshot.activeBasket?.peakProfit ?? 0),
          openPositionsCount: clamp(snapshot.openPositions.length, 0, 100),
          exnessConnected: Boolean(snapshot.account.connected),
          wsConnected: Boolean(snapshot.marketFeedStatus.connected),
          marketSource: (snapshot.marketFeedStatus.source || 'Exness').slice(0, 160),
          lastBid: Math.max(0, Number(snapshot.tick?.bid ?? 0)),
          lastAsk: Math.max(0, Number(snapshot.tick?.ask ?? 0)),
          spreadPoints: Math.max(0, Number(snapshot.tick?.spreadPoints ?? 0)),
          lastExecutionEvent: (snapshot.lastExecutionEvent || 'Engine synchronized').slice(0, 400),
          decisionAction: snapshot.decisionEngineOutput?.action ?? 'HOLD',
          decisionConfidence: clamp(Number(snapshot.decisionEngineOutput?.confidence ?? 0), 0, 100),
          gateStatusLabel: (snapshot.executionGateResult?.statusLabel || 'WAITING FOR TICK CONFIRMATION').slice(0, 48),
          gateAuthorized: Boolean(snapshot.executionGateResult?.authorized ?? false),
          trendRegime:
            snapshot.marketFeatures?.trend_regime === 'UPTREND' ||
            snapshot.marketFeatures?.trend_regime === 'DOWNTREND'
              ? snapshot.marketFeatures.trend_regime
              : 'RANGE',
          candleType: (snapshot.marketFeatures?.candle_type || 'neutral').slice(0, 32),
        };
        if (!agentSnap.exists()) {
          await setDoc(agentRef, {
            ownerId: uid,
            ...agentCore,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } else {
          await updateDoc(agentRef, {
            ...agentCore,
            updatedAt: serverTimestamp(),
          });
        }

        // 3. risk_monitor/{uid}
        const riskRef = doc(db, 'risk_monitor', uid);
        const riskSnap = await getDoc(riskRef);
        const riskCore = {
          accountId: (snapshot.account.accountId || '11001308369').slice(0, 64),
          isDemo: Boolean(snapshot.account.isDemo),
          balance: Number(snapshot.account.balance ?? 0),
          equity: Number(snapshot.account.equity ?? 0),
          freeMargin: Number(snapshot.account.freeMargin ?? 0),
          usedMargin: Number(snapshot.account.usedMargin ?? 0),
          marginLevel: Number(snapshot.account.marginLevel ?? 0),
          dailyStartEquity: Number(snapshot.performance.dailyStartEquity ?? 0),
          dailyDrawdownPct: Number(snapshot.performance.dailyDrawdownPct ?? 0),
          dailyDrawdownBreached: Boolean(snapshot.performance.dailyDrawdownBreached),
          dailyProfit: Number(snapshot.performance.dailyProfit ?? 0),
          totalRealizedProfit: Number(snapshot.performance.totalRealizedProfit ?? 0),
          winRatePct: clamp(Number(snapshot.performance.winRatePct ?? 0), 0, 100),
          lotPerOrder: Math.max(0, Number(snapshot.lotSizing?.lotPerOrder ?? 0)),
          totalBasketVolume: Math.max(0, Number(snapshot.lotSizing?.totalBasketVolume ?? 0)),
          safeToExecuteBatch: Boolean(snapshot.lotSizing?.safeToExecuteBatch ?? false),
          emergencyReason: (snapshot.emergencyReason || '').slice(0, 300),
          profitFactor: Math.max(0, Number(snapshot.executionMetrics?.profitFactor ?? 0)),
          falseEntryRatePct: clamp(Number(snapshot.executionMetrics?.falseEntryRatePct ?? 0), 0, 100),
          rejectedSignalRatePct: clamp(Number(snapshot.executionMetrics?.rejectedSignalRatePct ?? 0), 0, 100),
          avgSlippagePoints: Math.max(0, Number(snapshot.executionMetrics?.avgSlippagePoints ?? 0)),
          avgExecutionLatencyMs: Math.max(0, Number(snapshot.executionMetrics?.avgExecutionLatencyMs ?? 0)),
        };
        if (!riskSnap.exists()) {
          await setDoc(riskRef, {
            ownerId: uid,
            ...riskCore,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } else {
          await updateDoc(riskRef, {
            ...riskCore,
            updatedAt: serverTimestamp(),
          });
        }

        // 4. market_analysis/{uid}_XAUUSD
        const maId = cleanId(`${uid}_XAUUSD`);
        const maRef = doc(db, 'market_analysis', maId);
        const maSnap = await getDoc(maRef);
        const maCore = {
          digits: clamp(snapshot.instrument.digits ?? 3, 0, 8),
          bid: Math.max(0, Number(snapshot.tick?.bid ?? 0)),
          ask: Math.max(0, Number(snapshot.tick?.ask ?? 0)),
          spreadPoints: Math.max(0, Number(snapshot.tick?.spreadPoints ?? 0)),
          macroDirection: (snapshot.marketStructure?.macroDirection || 'RANGING').slice(0, 24),
          structureConfirmation: (snapshot.marketStructure?.structureConfirmation || 'NEUTRAL').slice(0, 24),
          setupConfirmation: (snapshot.marketStructure?.setupConfirmation || 'WAIT').slice(0, 24),
          executionTrigger: (snapshot.marketStructure?.executionTrigger || 'SCANNING').slice(0, 24),
          trendState: (snapshot.trendAcceptance?.currentState || 'RANGE').slice(0, 32),
          confluenceScore: clamp(Number(snapshot.marketStructure?.confluenceScore ?? 0), -100, 100),
          signalDirection: snapshot.latestSignal?.direction ?? 'HOLD',
          signalConfidence: clamp(Number(snapshot.latestSignal?.confidence ?? 0), 0, 100),
          setupType: (snapshot.latestSignal?.setupType || 'NO_SETUP').slice(0, 48),
          structuralInvalidationLevel: Number(snapshot.trendAcceptance?.structuralInvalidationLevel ?? 0),
          inAbnormalVolatility: Boolean(snapshot.volatilityStatus?.inAbnormalVolatility),
          summary: (snapshot.marketStructure?.summary || snapshot.latestSignal?.reason || 'Scanning XAUUSD').slice(0, 400),
          candleType: (snapshot.marketFeatures?.candle_type || 'neutral').slice(0, 32),
          trendRegime:
            snapshot.marketFeatures?.trend_regime === 'UPTREND' ||
            snapshot.marketFeatures?.trend_regime === 'DOWNTREND'
              ? snapshot.marketFeatures.trend_regime
              : 'RANGE',
          velocityShort: Number(snapshot.marketFeatures?.price_velocity?.shortTerm ?? 0),
          accelerationCondition: (snapshot.marketFeatures?.price_acceleration?.condition || 'NEUTRAL').slice(0, 32),
          bullishTickRatio: clamp(Number(snapshot.marketFeatures?.tick_momentum?.bullishTickRatio ?? 0), 0, 1),
          bearishTickRatio: clamp(Number(snapshot.marketFeatures?.tick_momentum?.bearishTickRatio ?? 0), 0, 1),
          buyAlignment: clamp(Number(snapshot.marketFeatures?.signal_alignment?.buyScore ?? 0), 0, 100),
          sellAlignment: clamp(Number(snapshot.marketFeatures?.signal_alignment?.sellScore ?? 0), 0, 100),
          decisionAction: snapshot.decisionEngineOutput?.action ?? 'HOLD',
          decisionConfidence: clamp(Number(snapshot.decisionEngineOutput?.confidence ?? 0), 0, 100),
          decisionSource: (snapshot.decisionEngineOutput?.source || 'DETERMINISTIC_SYNTHESIS').slice(0, 32),
          gateAuthorized: Boolean(snapshot.executionGateResult?.authorized ?? false),
          gateStatusLabel: (snapshot.executionGateResult?.statusLabel || 'WAITING FOR TICK CONFIRMATION').slice(0, 48),
          rejectionSummary: (snapshot.executionGateResult?.rejectionReasons?.join('; ') || '').slice(0, 400),
        };
        if (!maSnap.exists()) {
          await setDoc(maRef, {
            ownerId: uid,
            symbol: (snapshot.instrument.symbol || 'XAUUSD').slice(0, 24),
            ...maCore,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } else {
          await updateDoc(maRef, {
            ...maCore,
            updatedAt: serverTimestamp(),
          });
        }

        // 5. open_positions/{uid}_{executionId} (sync active + delete closed)
        const activeOpenIds = new Set<string>();
        for (const pos of snapshot.openPositions) {
          const validStatus =
            pos.status === 'PENDING' ||
            pos.status === 'OPEN' ||
            pos.status === 'MODIFYING' ||
            pos.status === 'CLOSING'
              ? pos.status
              : 'OPEN';
          const docId = cleanId(`${uid}_${pos.executionId}`);
          activeOpenIds.add(docId);
          syncedOpenIdsRef.current.add(docId);
          const posRef = doc(db, 'open_positions', docId);
          const posSnap = await getDoc(posRef);
          if (!posSnap.exists()) {
            await setDoc(posRef, {
              ownerId: uid,
              executionId: pos.executionId.slice(0, 64),
              brokerOrderId: (pos.brokerOrderId || '').slice(0, 64),
              basketId: (pos.basketId || 'BSK').slice(0, 64),
              symbol: (pos.symbol || 'XAUUSD').slice(0, 24),
              direction: pos.direction,
              volume: Math.max(0.01, Number(pos.volume)),
              entryPrice: Math.max(0, Number(pos.entryPrice)),
              currentPrice: Math.max(0, Number(pos.currentPrice)),
              stopLoss: Math.max(0, Number(pos.stopLoss)),
              takeProfit: Math.max(0, Number(pos.takeProfit)),
              floatingProfit: Number(pos.floatingProfit),
              netProfit: Number(pos.netProfit),
              status: validStatus,
              setupType: (pos.setupType || 'TREND').slice(0, 64),
              entryTimestamp: Math.max(1, Number(pos.entryTimestamp)),
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          } else {
            await updateDoc(posRef, {
              brokerOrderId: (pos.brokerOrderId || '').slice(0, 64),
              basketId: (pos.basketId || 'BSK').slice(0, 64),
              currentPrice: Math.max(0, Number(pos.currentPrice)),
              stopLoss: Math.max(0, Number(pos.stopLoss)),
              takeProfit: Math.max(0, Number(pos.takeProfit)),
              floatingProfit: Number(pos.floatingProfit),
              netProfit: Number(pos.netProfit),
              status: validStatus,
              updatedAt: serverTimestamp(),
            });
          }
        }
        for (const oldDocId of Array.from(syncedOpenIdsRef.current)) {
          if (!activeOpenIds.has(oldDocId)) {
            await deleteDoc(doc(db, 'open_positions', oldDocId));
            syncedOpenIdsRef.current.delete(oldDocId);
          }
        }

        // 6. trade_history/{uid}_{executionId} (immutable once CLOSED)
        for (const closed of snapshot.recentClosedPositions.slice(0, 5)) {
          if (syncedClosedIdsRef.current.has(closed.executionId)) continue;
          syncedClosedIdsRef.current.add(closed.executionId);
          const histId = cleanId(`${uid}_${closed.executionId}`);
          const histRef = doc(db, 'trade_history', histId);
          const histSnap = await getDoc(histRef);
          if (!histSnap.exists()) {
            await setDoc(histRef, {
              ownerId: uid,
              executionId: closed.executionId.slice(0, 64),
              brokerOrderId: (closed.brokerOrderId || '').slice(0, 64),
              basketId: (closed.basketId || 'BSK').slice(0, 64),
              symbol: (closed.symbol || 'XAUUSD').slice(0, 24),
              direction: closed.direction,
              volume: Math.max(0.01, Number(closed.volume)),
              entryPrice: Math.max(0, Number(closed.entryPrice)),
              exitPrice: Math.max(0, Number(closed.currentPrice)),
              realizedProfit: Number(closed.realizedProfit ?? closed.netProfit ?? 0),
              commission: Number(closed.commission ?? 0),
              swap: Number(closed.swap ?? 0),
              closeReason: (closed.closeReason || 'Basket target / Exit').slice(0, 300),
              entryTimestamp: Math.max(1, Number(closed.entryTimestamp)),
              closedAt: Math.max(1, Number(closed.closedAt || Date.now())),
              status: 'CLOSED',
              createdAt: serverTimestamp(),
            });
          }
        }

        // 7. execution_logs/{uid}_{logId} (immutable create for newly observed logs)
        for (const log of snapshot.auditLogs.slice(0, 5)) {
          const logKey = String(log.id ?? `${log.timestamp}_${log.category}`);
          if (syncedLogIdsRef.current.has(logKey)) continue;
          syncedLogIdsRef.current.add(logKey);
          const docId = cleanId(`${uid}_${logKey}`);
          const logRef = doc(db, 'execution_logs', docId);
          const logSnap = await getDoc(logRef);
          if (!logSnap.exists()) {
            await setDoc(logRef, {
              ownerId: uid,
              logId: cleanId(logKey).slice(0, 64),
              level: log.level,
              category: (log.category || 'SYSTEM').slice(0, 64),
              message: (log.message || 'Log entry').slice(0, 500),
              details: (log.details || '').slice(0, 500),
              eventTimestamp: Math.max(1, Number(log.timestamp)),
              createdAt: serverTimestamp(),
            });
          }
        }

        // 8. system_events/{uid}_{eventId} (immutable create for state transitions)
        for (const ev of snapshot.stateTransitions.slice(0, 4)) {
          const evKey = String(ev.id ?? `${ev.timestamp}_${ev.toState}`);
          if (syncedEventIdsRef.current.has(evKey)) continue;
          syncedEventIdsRef.current.add(evKey);
          const docId = cleanId(`${uid}_${evKey}`);
          const evRef = doc(db, 'system_events', docId);
          const evSnap = await getDoc(evRef);
          if (!evSnap.exists()) {
            await setDoc(evRef, {
              ownerId: uid,
              eventId: cleanId(evKey).slice(0, 64),
              fromState: (ev.fromState || 'INITIALIZING').slice(0, 48),
              toState: (ev.toState || 'MONITORING').slice(0, 48),
              reason: (ev.reason || 'State change').slice(0, 500),
              eventTimestamp: Math.max(1, Number(ev.timestamp)),
              createdAt: serverTimestamp(),
            });
          }
        }

        // 9. signal_history/{uid}_{signalId} (immutable create for evaluated signals)
        for (const sig of (snapshot.signalHistory ?? []).slice(0, 3)) {
          const sigKey = String(sig.id);
          if (syncedSignalIdsRef.current.has(sigKey)) continue;
          syncedSignalIdsRef.current.add(sigKey);
          const docId = cleanId(`${uid}_${sigKey}`);
          const sigRef = doc(db, 'signal_history', docId);
          const sigSnap = await getDoc(sigRef);
          if (!sigSnap.exists()) {
            await setDoc(sigRef, {
              ownerId: uid,
              signalId: cleanId(sigKey).slice(0, 64),
              symbol: (sig.symbol || 'XAUUSD').slice(0, 24),
              direction: sig.direction,
              setupType: (sig.setupType || 'NO_SETUP').slice(0, 48),
              candleType: (sig.candleType || 'neutral').slice(0, 32),
              trendRegime:
                sig.trendRegime === 'UPTREND' || sig.trendRegime === 'DOWNTREND'
                  ? sig.trendRegime
                  : 'RANGE',
              velocityShort: Number(sig.velocityShort ?? 0),
              accelerationCondition: (sig.accelerationCondition || 'NEUTRAL').slice(0, 32),
              bullishTickRatio: clamp(Number(sig.bullishTickRatio ?? 0), 0, 1),
              bearishTickRatio: clamp(Number(sig.bearishTickRatio ?? 0), 0, 1),
              buyAlignment: clamp(Number(sig.buyAlignment ?? 0), 0, 100),
              sellAlignment: clamp(Number(sig.sellAlignment ?? 0), 0, 100),
              decisionAction: sig.decisionAction,
              decisionConfidence: clamp(Number(sig.decisionConfidence ?? 0), 0, 100),
              decisionSource: (sig.decisionSource || 'DETERMINISTIC_SYNTHESIS').slice(0, 32),
              gateAuthorized: Boolean(sig.gateAuthorized),
              statusLabel: (sig.statusLabel || 'SIGNAL REJECTED').slice(0, 48),
              rejectionSummary: (sig.rejectionReasons?.join('; ') || '').slice(0, 400),
              executed: Boolean(sig.executed),
              eventTimestamp: Math.max(1, Number(sig.timestamp)),
              createdAt: serverTimestamp(),
            });
          }
        }

        onSyncError?.(null);
      } catch (err) {
        const info = handleFirestoreError(err, OperationType.WRITE, 'firestoreSync');
        onSyncError?.(info.error);
      }
    };

    void runSync();
  }, [user, snapshot, onSyncError]);
}
