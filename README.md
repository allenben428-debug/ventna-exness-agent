# VENTNA EXNESS AGENT — INSTITUTIONAL XAUUSD TRADING SYSTEM

VENTNA EXNESS AGENT is a professional, autonomous XAUUSD-only institutional algorithmic trading and basket profit-management system integrated natively with the **Exness Public Trader API** (Ed25519-signed REST execution + authenticated WebSockets).

---

## Core Architecture & Capabilities

1. **Direct Exness API Integration**: Connects natively to Exness Public API (`/ws/ticks`, `/ws/events`, REST order execution, account snapshots, and `/v1/configuration/accounts/:id/limits`) using Ed25519 signatures. No MT4/MT5 terminal required.
2. **13-State Autonomous Auto-Restart, Auto-Refresh & Recovery Engine**:
   - Continuously supervises market sessions, HTTP `429` rate limits, high-impact economic news windows, WebSocket/REST connectivity, and unclean process restarts.
   - Implements the complete 13-state FSM (`RUNNING`, `MARKET_CLOSED`, `WAITING_FOR_MARKET_OPEN`, `API_RATE_LIMITED`, `WAITING_FOR_API_RECOVERY`, `NEWS_RESTRICTED`, `WAITING_FOR_NEWS_EXPIRATION`, `CONNECTION_LOST`, `RECONNECTING`, `SYNCHRONIZING`, `RECOVERING`, `RESUMING`, `ERROR_RECOVERY`).
   - **Never duplicates orders** (`idempotency_keys` + bidirectional broker order reconciliation) and **never closes existing open trades or resets basket P/L** during rate-limits, market closures, reconnects, or restarts.
    - **Offline Backend Autonomy**: Runs 24/7 in Node.js with persistent SQLite WAL recovery checkpoints (`kv_store` + `recovery_transitions` + `notifications`) completely independent of Google Chrome or the user's phone staying online. Delivers missed offline trade & recovery notifications plus live status automatically upon dashboard reconnect (`/ws/stream?since=...` & `GET /api/notifications`).
3. **Strict Basket Profit Management**: Enforces a minimum realized net profit target of **$0.50 per 0.01 lot** (`(Total Lots / 0.01) × $0.50`), progressive breakeven/profit ratchets, ATR trailing stops, and emergency margin/equity backstops.
4. **Institutional Multi-Timeframe Structure**: Evaluates `M1`, `M3`, `M5`, `M10`, `M15`, `H1`, and `H4` candles, EMA 9/21/50/200, swing invalidation, and volatility/news filters.
5. **Chrome Desktop & Android Mobile Optimization**: Single-origin Vite/Express build, exponential-backoff WebSocket reconnection with catch-up replay, lightweight `?lite=1` polling fallback, offline/online auto-resync, and 40 automated backend verification, recovery & offline-autonomy tests.
6. **Operator Security**: Passcode-only operator unlock (**`0608`** by default, overridable via `ENGINE_ADMIN_PASSCODE`). All Exness credentials remain strictly server-side.

---

## Local Development

```bash
npm install
cp .env.example .env
# Populate EXNESS_ACCOUNT_ID, EXNESS_API_TOKEN, EXNESS_API_SECRET in .env
npm run dev
```

Open `http://127.0.0.1:3000` in Chrome and unlock operator controls with passcode **`0608`**.

---

## Production Build & GitHub-to-Production Deployment

### 1. Build & Verify Locally
```bash
npm run lint
npm run build
npm run start
```

### 2. Recommended Split Architecture (GitHub -> Vercel Frontend + Persistent Backend)
Because autonomous trading, Exness WebSockets, and 1-second recovery watchdogs **must run continuously even when Chrome and your computer are off**, deploy the persistent Node.js backend separately from Vercel static hosting:

- **Backend Service (Docker / Docker Compose / Cloud Run / VPS / Railway)**:
  - Use `deploy/Dockerfile` (multi-stage build with `/app/data` SQLite volume), `deploy/docker-compose.yml` (`restart: always`), or `deploy/cloudrun-service.yaml` (`minScale: 1`, `cpu-throttling: false`, `/api/health` liveness probe on port `3000`).
  - Set server-only environment variables:
    - `EXNESS_ACCOUNT_ID`
    - `EXNESS_API_URL=api.exness.com`
    - `EXNESS_API_TOKEN`
    - `EXNESS_API_SECRET`
    - `ENGINE_ADMIN_PASSCODE` (optional, defaults to `0608`)
    - `GEMINI_API_KEY` (optional)
- **Frontend Dashboard (Vercel or Integrated Express Origin)**:
  - Option A (Integrated Single-Origin, recommended): Point your domain/CDN directly to the persistent Node service, which serves both the Vite production bundle (`dist/`) and `/api/*` + `/ws/stream` on the same origin.
  - Option B (Vercel Static Frontend): Connect the GitHub repository to Vercel (`vercel.json` builds frontend `dist/` cleanly via `vite build`) and proxy `/api/*` and `/ws/stream` rewrites in Vercel to your persistent backend URL so Exness secrets stay strictly off Vercel and zero client environment flags are needed.

---

## 44-Point Verification & Acceptance Suite

Trigger `POST /api/tests/run` (or click **Run All 44 Verification Tests** inside the **Verification** tab) to execute quantitative microstructure checks (Tests 1–28), Autonomous Recovery Acceptance Tests (Tests 29–38), 24/7 Offline Operation & Reconnect Catch-Up Tests (Tests 39–40), and Intelligent Loss Monitoring & Non-Martingale Recovery Tests (Tests 41–44):
- Market closure & reopening auto-recovery
- HTTP `429` rate-limit cooldown respect & auto-refresh
- High-impact economic news expiration auto-resume
- Network drop exponential backoff + jitter recovery
- Process crash (`cleanShutdown: false`) auto-recovery
- Headless execution with 0 browser clients
- Offline persistent SQLite checkpoint restoration
- Open-position & basket P/L protection during faults
- Zero duplicate orders across reconnect/restart
- Full 13-state transition & multi-fault recovery audit
- 24/7 zero-client offline trade/notification persistence & offline metrics tracking
- WebSocket reconnect live status & missed-notification catch-up delivery
- Real-time loss monitoring, pullback vs confirmed reversal classification, non-martingale partial risk trimming, adaptive learning, loss prevention, and recovery outcome verification (`IMPROVING` / `STABILIZED` / `ESCALATED_RISK`)
