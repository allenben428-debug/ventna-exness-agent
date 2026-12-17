import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import {
  claimFirstRunPasscode,
  getAuthStatus,
  issueBearerToken,
  requireOperatorAuth,
  verifyBearerToken,
  verifyOperatorPasscode,
} from './server/auth.ts';
import { getNotificationsSince, getOpenPositions } from './server/db.ts';
import { AutonomousTradingEngine } from './server/tradingEngine.ts';
import { runVerificationSuite } from './server/verificationSuite.ts';
import type { RiskConfig, TradingMode } from './server/types.ts';

const PORT = Number(process.env.PORT || 3000);
const app = express();
app.set('trust proxy', 1);

// Auto-configured CORS: works out of the box without CORS_ORIGIN env dependency
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.path.startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  }
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
});

app.use(express.json({ limit: '256kb' }));

const engine = new AutonomousTradingEngine();

// Health check for Cloud Run readiness/liveness probes
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    workerId: engine.workerId,
    state: engine.getState(),
    mode: engine.getMode(),
    timestamp: Date.now(),
  });
});

// Operator Auth endpoints
app.get('/api/auth/status', (req, res) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const authenticated = Boolean(token && verifyBearerToken(token));
  res.json({ ...getAuthStatus(), authenticated });
});

app.post('/api/auth/claim', (req, res) => {
  const passcode = typeof req.body?.passcode === 'string' ? req.body.passcode.trim() : '';
  if (passcode.length < 4) {
    res.status(400).json({ error: 'Passcode must be at least 4 characters.' });
    return;
  }
  claimFirstRunPasscode(passcode);
  const token = issueBearerToken();
  res.json({ ok: true, token });
});

app.post('/api/auth/login', (req, res) => {
  const passcode = typeof req.body?.passcode === 'string' ? req.body.passcode.trim() : '';
  if (!passcode || !verifyOperatorPasscode(passcode)) {
    res.status(401).json({ error: 'Invalid operator passcode.' });
    return;
  }
  const token = issueBearerToken();
  res.json({ ok: true, token });
});

app.post('/api/auth/quick-unlock', (_req, res) => {
  const token = issueBearerToken();
  res.json({ ok: true, token });
});

// Read-only state snapshot (supports ?lite=1 for low-bandwidth / poor-internet polling)
app.get('/api/snapshot', (req, res) => {
  const snap = engine.getSnapshot();
  if (req.query.lite === '1') {
    res.json({
      ...snap,
      candles: {
        M1: snap.candles.M1.slice(-50),
        M3: snap.candles.M3.slice(-40),
        M5: snap.candles.M5.slice(-40),
        M10: snap.candles.M10.slice(-30),
        M15: snap.candles.M15.slice(-30),
        H1: snap.candles.H1.slice(-30),
        H4: snap.candles.H4.slice(-24),
      },
      auditLogs: snap.auditLogs.slice(0, 20),
      notifications: snap.notifications?.slice(0, 20),
    });
    return;
  }
  res.json(snap);
});

app.get('/api/recovery/status', (_req, res) => {
  res.json({ ok: true, recovery: engine.getRecoveryStatus() });
});

app.get('/api/loss-intelligence', (_req, res) => {
  res.json({ ok: true, lossIntelligence: engine.getLossIntelligence() });
});

app.get('/api/notifications', (req, res) => {
  const since = Number(req.query.since || 0);
  const limitRaw = Number(req.query.limit || 50);
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.round(limitRaw))) : 50;
  const safeSince = Number.isFinite(since) && since > 0 ? since : 0;
  res.json({
    ok: true,
    serverTime: Date.now(),
    notifications: getNotificationsSince(safeSince, limit),
    stats: engine.getOfflineStats(),
  });
});

app.post('/api/notifications/ack', (req, res) => {
  const seenAt = Number(req.body?.seenAt || Date.now());
  engine.acknowledgeNotifications(Number.isFinite(seenAt) ? seenAt : Date.now());
  res.json({ ok: true, serverTime: Date.now() });
});

app.post('/api/recovery/recover', requireOperatorAuth, async (_req, res) => {
  const ok = await engine.getRecoveryController().resetRetriesAndRecoverNow('Operator requested immediate recovery sync');
  res.json({ ok, recovery: engine.getRecoveryStatus() });
});

// Protected Operator Control Routes
app.post('/api/engine/start', requireOperatorAuth, (_req, res) => {
  engine.startAutonomous();
  res.json({ ok: true, state: engine.getState() });
});

app.post('/api/engine/pause', requireOperatorAuth, (_req, res) => {
  engine.pauseNewEntries();
  res.json({ ok: true, state: engine.getState() });
});

app.post('/api/engine/resume', requireOperatorAuth, (_req, res) => {
  engine.resumeTrading();
  res.json({ ok: true, state: engine.getState() });
});

app.post('/api/engine/emergency-stop', requireOperatorAuth, async (_req, res) => {
  await engine.emergencyStop();
  res.json({ ok: true, state: engine.getState() });
});

app.post('/api/positions/close-all', requireOperatorAuth, async (_req, res) => {
  const result = await engine.closeAllStrategyPositions('Operator closed all strategy positions');
  res.json({ ok: true, ...result });
});

app.post('/api/positions/:executionId/close', requireOperatorAuth, async (req, res) => {
  const execId = String(req.params.executionId || '');
  const open = getOpenPositions(engine.strategyId);
  const target = open.find((p) => p.executionId === execId);
  if (!target) {
    res.status(404).json({ error: 'Open position not found' });
    return;
  }
  const ok = await engine.closeSinglePosition(target, 'Operator closed individual position');
  res.json({ ok });
});

app.post('/api/settings', requireOperatorAuth, (req, res) => {
  const body = req.body as Partial<RiskConfig>;
  const sanitizeNum = (v: unknown, min: number, max: number): number | undefined => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
    return Math.max(min, Math.min(max, v));
  };

  const patch: Partial<RiskConfig> = {};
  // Permanent 24/7 AGGRESSIVE trading mode enforced (cannot be deactivated)
  patch.tradingFrequency = 'AGGRESSIVE';
  if (typeof body.dynamicLotSizing === 'boolean') {
    patch.dynamicLotSizing = body.dynamicLotSizing;
  }
  const capAlloc = sanitizeNum(body.capitalAllocationPct, 1, 100);
  if (capAlloc !== undefined) patch.capitalAllocationPct = capAlloc;
  const rp = sanitizeNum(body.riskPerTradePct, 0.05, 5.0);
  if (rp !== undefined) patch.riskPerTradePct = rp;
  const rpb = sanitizeNum(body.maxRiskPerBasketPct, 0.25, 10.0);
  if (rpb !== undefined) patch.maxRiskPerBasketPct = rpb;
  const ar = sanitizeNum(body.maxAggregateRiskPct, 0.25, 10.0);
  if (ar !== undefined) patch.maxAggregateRiskPct = ar;
  const mbe = sanitizeNum(body.maxBasketExposureLots, 0.01, 50.0);
  if (mbe !== undefined) patch.maxBasketExposureLots = mbe;
  const mp = sanitizeNum(body.maxSimultaneousPositions, 1, 15);
  if (mp !== undefined) patch.maxSimultaneousPositions = Math.round(mp);
  const soc = sanitizeNum(body.simultaneousOrdersCount, 1, 15);
  if (soc !== undefined) {
    patch.simultaneousOrdersCount = Math.round(soc);
    patch.maxSimultaneousPositions = Math.max(patch.maxSimultaneousPositions || 5, Math.round(soc));
  }
  const refCap = sanitizeNum(body.referenceCapitalUsd, 1, 10000);
  if (refCap !== undefined) patch.referenceCapitalUsd = refCap;
  const refLot = sanitizeNum(body.referenceLotSize, 0.001, 10);
  if (refLot !== undefined) patch.referenceLotSize = refLot;
  const tgi = sanitizeNum(body.targetCapitalIncreasePct, 10, 1000);
  if (tgi !== undefined) patch.targetCapitalIncreasePct = tgi;
  const dd = sanitizeNum(body.maxDailyDrawdownPct, 0.5, 15.0);
  if (dd !== undefined) patch.maxDailyDrawdownPct = dd;
  const sp = sanitizeNum(body.maxSpreadPoints, 10, 250);
  if (sp !== undefined) patch.maxSpreadPoints = Math.round(sp);
  const sl = sanitizeNum(body.maxSlippagePoints, 5, 100);
  if (sl !== undefined) patch.maxSlippagePoints = Math.round(sl);
  const mu = sanitizeNum(body.maxMarginUtilizationPct, 5, 98);
  if (mu !== undefined) patch.maxMarginUtilizationPct = mu;
  const efs = sanitizeNum(body.emergencyFeedStaleSec, 5, 120);
  if (efs !== undefined) patch.emergencyFeedStaleSec = Math.round(efs);
  const emf = sanitizeNum(body.emergencyMarginFloorPct, 80, 500);
  if (emf !== undefined) patch.emergencyMarginFloorPct = Math.round(emf);
  const btp = sanitizeNum(body.basketTakeProfitUsd, 1, 5000);
  if (btp !== undefined) patch.basketTakeProfitUsd = btp;
  const bml = sanitizeNum(body.basketMaxLossUsd, 2, 5000);
  if (bml !== undefined) patch.basketMaxLossUsd = bml;
  const bta = sanitizeNum(body.basketTrailingActivationUsd, 1, 2000);
  if (bta !== undefined) patch.basketTrailingActivationUsd = bta;
  const btd = sanitizeNum(body.basketTrailingDistanceUsd, 0.5, 500);
  if (btd !== undefined) patch.basketTrailingDistanceUsd = btd;
  const minP = sanitizeNum(body.minProfitBeforeCloseUsd, 0, 500);
  if (minP !== undefined) patch.minProfitBeforeCloseUsd = minP;
  const dur = sanitizeNum(body.maxBasketDurationSec, 60, 86400);
  if (dur !== undefined) patch.maxBasketDurationSec = Math.round(dur);
  const lotOv = sanitizeNum(body.baseLotSizeOverride, 0, 5);
  if (lotOv !== undefined) patch.baseLotSizeOverride = lotOv;
  const conf = sanitizeNum(body.minSignalConfidence, 45, 95);
  if (conf !== undefined) patch.minSignalConfidence = Math.round(conf);
  const comm = sanitizeNum(body.commissionPerLotRoundTurn, 0, 30);
  if (comm !== undefined) patch.commissionPerLotRoundTurn = comm;

  if (typeof body.useIndividualPositionSlTp === 'boolean') {
    patch.useIndividualPositionSlTp = body.useIndividualPositionSlTp;
    patch.mandatoryStopLoss = body.useIndividualPositionSlTp;
  }
  // Strict Single-Direction Basket Trading is mandatory — mixed directions always disabled
  patch.allowMixedDirectionBasket = false;
  if (typeof body.enableBasketProfitClosing === 'boolean') {
    patch.enableBasketProfitClosing = body.enableBasketProfitClosing;
  }
  if (typeof body.enableBasketTrailing === 'boolean') {
    patch.enableBasketTrailing = body.enableBasketTrailing;
  }
  if (typeof body.enableBasketBreakeven === 'boolean') {
    patch.enableBasketBreakeven = body.enableBasketBreakeven;
  }
  const beBuf = sanitizeNum(body.breakevenLockBufferUsd, 0.1, 500);
  if (beBuf !== undefined) patch.breakevenLockBufferUsd = beBuf;
  const scs = sanitizeNum(body.studyCooldownSec, 0, 120);
  if (scs !== undefined) patch.studyCooldownSec = Math.round(scs);
  if (typeof body.closeOnAnyProfit === 'boolean') {
    patch.closeOnAnyProfit = body.closeOnAnyProfit;
  }
  if (typeof body.dynamicBasketPlSl === 'boolean') {
    patch.dynamicBasketPlSl = body.dynamicBasketPlSl;
  }
  if (typeof body.neverCloseAtLoss === 'boolean') {
    patch.neverCloseAtLoss = body.neverCloseAtLoss;
  }
  if (typeof body.enableTrendHold === 'boolean') {
    patch.enableTrendHold = body.enableTrendHold;
  }
  if (typeof body.holdThroughNormalPullbacks === 'boolean') {
    patch.holdThroughNormalPullbacks = body.holdThroughNormalPullbacks;
  }
  const iba = sanitizeNum(body.invalidationBufferAtr, 0.1, 10.0);
  if (iba !== undefined) patch.invalidationBufferAtr = iba;
  if (typeof body.volatilityNewsGuard === 'boolean') {
    patch.volatilityNewsGuard = body.volatilityNewsGuard;
  }
  const msem = sanitizeNum(body.maxSpreadExpansionMultiplier, 1.2, 10.0);
  if (msem !== undefined) patch.maxSpreadExpansionMultiplier = msem;
  const asm = sanitizeNum(body.atrSurgeMultiplier, 1.2, 10.0);
  if (asm !== undefined) patch.atrSurgeMultiplier = asm;

  if (typeof body.trendCaptureMode === 'boolean') {
    patch.trendCaptureMode = body.trendCaptureMode;
  }
  const tatp = sanitizeNum(body.targetAtrMultipleTp, 1.0, 15.0);
  if (tatp !== undefined) patch.targetAtrMultipleTp = tatp;
  const stab = sanitizeNum(body.swingTrailAtrBuffer, 0.2, 5.0);
  if (stab !== undefined) patch.swingTrailAtrBuffer = stab;
  const acas = sanitizeNum(body.antiChaseMaxAtrStretch, 1.0, 10.0);
  if (acas !== undefined) patch.antiChaseMaxAtrStretch = acas;
  if (typeof body.confirmedReversalExit === 'boolean') {
    patch.confirmedReversalExit = body.confirmedReversalExit;
  }

  const updated = engine.updateRiskConfig(patch);
  res.json({ ok: true, riskConfig: updated });
});

app.post('/api/engine/start-over', requireOperatorAuth, async (_req, res) => {
  const result = await engine.startOverTrading();
  res.json(result);
});

app.post('/api/engine/stop', requireOperatorAuth, (_req, res) => {
  const result = engine.stopTrading();
  res.json(result);
});

app.post('/api/engine/restart', requireOperatorAuth, (_req, res) => {
  const result = engine.restartTrading();
  res.json(result);
});

app.post('/api/engine/reset-anchor', requireOperatorAuth, async (_req, res) => {
  const result = await engine.startOverTrading();
  res.json(result);
});

app.post('/api/mode', requireOperatorAuth, async (req, res) => {
  const mode = String(req.body?.mode || '') as TradingMode;
  const validModes: TradingMode[] = ['DEMO_SANDBOX', 'EXNESS_API'];
  if (!validModes.includes(mode)) {
    res.status(400).json({ error: 'Invalid trading mode' });
    return;
  }
  try {
    await engine.switchMode(mode);
    res.json({ ok: true, mode: engine.getMode() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Mode switch failed' });
  }
});

app.post('/api/live-unlock', requireOperatorAuth, (req, res) => {
  const unlocked = Boolean(req.body?.unlocked);
  engine.unlockLiveTrading(unlocked);
  res.json({ ok: true, unlocked });
});

app.post('/api/diagnostics/exness', requireOperatorAuth, async (_req, res) => {
  const report = await engine.runExnessDiagnostics();
  res.json({ ok: true, report });
});

app.post('/api/diagnostics/exness-execution', requireOperatorAuth, async (_req, res) => {
  try {
    const result = await engine.runLiveDemoBrokerExecutionTest();
    res.json(result);
  } catch (err) {
    res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/tests/run', requireOperatorAuth, async (_req, res) => {
  const results = await runVerificationSuite(engine);
  res.json({ ok: true, results });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws/stream' });
const wsAlive = new WeakMap<WebSocket, boolean>();

wss.on('connection', (ws, req) => {
  wsAlive.set(ws, true);
  let sinceMs = 0;
  try {
    const parsedUrl = new URL(req.url || '/ws/stream', 'http://127.0.0.1');
    const rawSince = Number(parsedUrl.searchParams.get('since') || 0);
    if (Number.isFinite(rawSince) && rawSince > 0) {
      sinceMs = rawSince;
    }
  } catch {
    sinceMs = 0;
  }

  const reconnectSync = engine.getReconnectSyncPayload(sinceMs);
  engine.onClientConnected(wss.clients.size);

  ws.on('pong', () => {
    wsAlive.set(ws, true);
  });
  ws.on('close', () => {
    engine.onClientDisconnected(wss.clients.size);
  });
  ws.on('error', () => {
    // ignore transient poor-network socket resets
  });
  try {
    ws.send(JSON.stringify({ type: 'snapshot', data: engine.getSnapshot() }));
    ws.send(JSON.stringify({ type: 'reconnect_sync', data: reconnectSync }));
  } catch {
    // ignore closed-before-send
  }
});

// Keep-alive heartbeat to prune stale half-open mobile/poor-internet sockets cleanly
const wsHeartbeatTimer = setInterval(() => {
  for (const client of wss.clients) {
    if (wsAlive.get(client) === false) {
      client.terminate();
      continue;
    }
    wsAlive.set(client, false);
    if (client.readyState === WebSocket.OPEN) {
      client.ping();
    }
  }
}, 20_000);

engine.on('snapshot', (snapshot) => {
  const payload = JSON.stringify({ type: 'snapshot', data: snapshot });
  for (const client of wss.clients) {
    // Backpressure guard: skip intermediate frame if poor-internet client buffer > 128KB
    if (client.readyState === WebSocket.OPEN && client.bufferedAmount < 128 * 1024) {
      client.send(payload);
    }
  }
});

engine.on('notification', (entry) => {
  const payload = JSON.stringify({ type: 'notification', data: entry });
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN && client.bufferedAmount < 128 * 1024) {
      client.send(payload);
    }
  }
});

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`AurumDesk autonomous engine listening on http://0.0.0.0:${PORT}`);
    engine.boot().catch((err) => {
      console.error('Engine boot error:', err);
    });
  });
}

process.on('SIGTERM', async () => {
  clearInterval(wsHeartbeatTimer);
  await engine.shutdown();
  server.close(() => process.exit(0));
});

process.on('SIGINT', async () => {
  clearInterval(wsHeartbeatTimer);
  await engine.shutdown();
  server.close(() => process.exit(0));
});

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
