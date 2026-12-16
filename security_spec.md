# Firestore Security Specification — VENTNA EXNESS AGENT

## 1. Data Invariants
1. Every document across all 9 collections (`users`, `trading_settings`, `agent_state`, `open_positions`, `trade_history`, `market_analysis`, `execution_logs`, `risk_monitor`, `system_events`) belongs to an authenticated, email-verified user (`request.auth.uid`) via `uid` or `ownerId`.
2. Users cannot assign privileged roles on creation (`role == 'operator'`) or mutate immutable identity/timestamp fields (`uid`, `ownerId`, `createdAt`).
3. Every string field enforces strict `.size()` bounds; every path ID matches `^[a-zA-Z0-9_\-]+$` and `<= 128` characters.
4. No Exness API secrets, Ed25519 keys, or operator passcodes are stored in Firestore.
5. `trade_history`, `execution_logs`, and `system_events` are append-only immutable ledgers (no client updates after creation; `trade_history.status == 'CLOSED'`).
6. Every `allow list` rule enforces `existing().ownerId == request.auth.uid` on the rule side rather than delegating filtering to the client.

## 2. The Dirty Dozen Adversarial Payloads (Must Return PERMISSION_DENIED)
1. Unauthenticated read/write to `trading_settings/{uid}`.
2. Unverified email (`email_verified: false`) create on `users/{uid}`.
3. Self-assigned admin role on `users/{uid}` creation (`role: 'admin'`).
4. Cross-tenant `get` on `users/{otherUid}` (PII leak attempt).
5. Shadow field injection (`isVerified: true`) in `trading_settings` create or update.
6. Identity spoofing (`ownerId: 'victim_uid'`) on `open_positions` create.
7. Oversized ID poisoning (200-char docId or invalid characters like `..`) on `open_positions/{id}`.
8. Oversized string DoW payload (2KB `message`) on `execution_logs/{id}`.
9. Immutable field mutation (`ownerId` or `createdAt` altered) on `agent_state/{uid}` update.
10. Client-forged timestamp (`createdAt: new Date(0)`) instead of `request.time`.
11. Unfiltered collection list query on `open_positions` without `where('ownerId', '==', uid)`.
12. Terminal ledger mutation (`update` on `trade_history/{id}`).
