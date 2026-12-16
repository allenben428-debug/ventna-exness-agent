# VENTNA EXNESS AGENT — INSTITUTIONAL XAUUSD TRADING SYSTEM

VENTNA EXNESS AGENT is a professional, autonomous XAUUSD-only institutional algorithmic trading and basket profit-management system designed for direct integration with the **Exness Public Trader API** (using Ed25519-signed requests and authenticated WebSockets).

---

## Key Features

1. **Direct Exness API Integration**: Connects natively to Exness Public API endpoints (`/ws/ticks`, `/ws/events`, order execution, and account snapshots) with Ed25519 signing. No MT4/MT5 terminal required.
2. **Autonomous 24/7 Backend**: Runs independently in Node.js with automated worker locking, state persistence (SQLite / Firestore), emergency margin protection (150% margin floor, 40% equity stop), and 1-second watchdog verification.
3. **Institutional Trend Capture & Market Microstructure**: Analyzes M1, M3, M5, M10, M15, H1, and H4 timeframes, EMA 9/21/50/200, ATR dynamic trailing stops, swing structure invalidation, breakout/pullback confirmation, and anti-chase guards.
4. **Strict Basket Profit Management**: Enforces a mandatory minimum realized net profit target of **$0.50 per 0.01 lot** ($2.50 per 0.05 lot, $5.00 per 0.10 lot, etc.) while preserving progressive trailing stops and trend runner capture.
5. **Poor-Internet & Mobile Resilience**: Auto-configured single-origin serving, exponential-backoff WebSocket reconnection, lightweight polling fallbacks (`?lite=1`), and request deduplication optimized for Google Chrome on desktop and Android mobile Chrome.
6. **Automatic API Limit & Rate-Limit Auto-Refresh**: Automatically detects rate-limit cooldowns (HTTP 429) and refreshes limits and reconnection as soon as cooldown periods expire.
7. **Passcode-Only Security**: Free passcode access (**`0608`**) with no Google Sign-In required.

---

## Local Development

```bash
npm install
cp .env.example .env
# Fill in EXNESS_ACCOUNT_ID, EXNESS_API_TOKEN, EXNESS_API_SECRET in .env
npm run dev
```

Open `http://127.0.0.1:3000`. Unlock trading controls with passcode **`0608`**.

---

## Production Build & Deployment

### Build Command
```bash
npm run build
```

### Start Command (Production)
```bash
npm run start
```

### Vercel Deployment Notes
- Configure Environment Variables in Vercel Project Settings:
  - `EXNESS_ACCOUNT_ID`
  - `EXNESS_API_TOKEN`
  - `EXNESS_API_SECRET`
  - `GEMINI_API_KEY` (Optional)
- Note: For 24/7 background trade execution and WebSocket tick streaming, deploy the Node.js server to a dedicated persistent worker (e.g. Render, Railway, Fly.io, or Google Cloud Run) while hosting the React frontend on Vercel or serving both from the bundled Express server.
