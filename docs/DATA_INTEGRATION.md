# Huseynovlar Terminal — Data Integration, API & WebSocket Architecture

Authoritative reference of actual REST, WebSocket, MT5 Bridge, and Desktop Relay contracts implemented in `Huseynovlar/huseynovlar-terminal`.

> **Protected Contract Rule (MD §0.2):** Never modify backend API schemas, WSS event frames, MT5 Bridge ingestion, financial precision rules, or RBAC/auth flows during UI work. Monitoring & Analytics First — zero manual BUY/SELL execution endpoints exist.

---

## 1. Backend Module Surface (`backend/app/main.py`)

All REST endpoints are mounted under `/api/v1/` (default JSON encoder: `TerminalORJSONResponse` + `GZipMiddleware >= 1024B`). Registered FastAPI routers:

| Module (`backend/app/modules/`) | Domain & Responsibility |
|---|---|
| `auth` | Login, logout (dual-cookie `ht_access_token` / `ht_refresh_token` + `UserSession`), refresh, bootstrap, TOTP 2FA + backup codes, FIDO2/WebAuthn (Redis challenges), sessions, login-history, signed `?dl_token=` (900s), desktop biometric device registration |
| `users` | RBAC user management (`ADMIN` / `OPERATOR` / `VIEWER`) |
| `profile` | User profile, avatar upload/delete, server-persisted `PATCH /profile/preferences` |
| `accounts` | Exness profiles, trading accounts (with encrypted `api_key_enc`), robots CRUD + `.mq5`/`.set` |
| `ingest` | MT5 Bridge ingestion (`POST /api/v1/ingest/*`, authenticated via `X-Account-Api-Key: htk_...`): bootstrap, snapshots, trade events, OHLC bars, sibling EA discovery, `ep_ipc` events |
| `mt5_feed` | Live MT5 market feed manager bound to `market_control_plane` |
| `assets` | Multi-asset hubs CRUD, detail bundles, same-origin logo proxy (`/api/v1/assets/logo/{symbol}`) |
| `charts` | OHLC history (`/charts/{code}`, `/charts/explore`), search, macro ribbon, server-persisted chart states (`GET/PUT /charts/state/{symbol}`) |
| `analytics` | Home summary, 8-chart Risk Lab overview (with `USC ÷ 100 → USD` normalization), journal deals & open positions, Treasury CRUD, `.csv`/`.xlsx` exports, hourly external sync |
| `pro_analytics`, `pro_tools`, `quant_lab`, `stat_arb`, `options`, `research`, `institutional` | Execution quality, stop-out stress, calculators & presets, stat-arb pairs, options chain/GEX, dividends/valuation/seasonality/diversification, BMAP global map, on-chain, macro, ownership, SEC filings |
| `intelligence` | Yahoo Finance Treemap, Economic Calendar (ForexFactory), Verified News Sources CRUD (SSRF-protected), News wire, Gemini AI briefings |
| `ops` | MT5 Docker container lifecycle (`start`/`stop`/`restart`, stats, logs via `docker-socket-proxy`), Kill Switch (`POST /robots/kill-switch` with 2FA: `PAUSE_EA`, `PAUSE_AND_BE`, `EMERGENCY_CLOSE_ALL`), `.set`/`.mq5`/`.mqh` downloads, Docker Drop |
| `audit`, `wiki`, `files`, `search`, `brokers` | Audit trail, Markdown playbooks/wiki, file storage, global search, external broker accounts |

---

## 2. Frontend HTTP & WS-RPC Client (`frontend/src/framework/api-client.ts`)

- **Transport:** Uses `apiRequest<T>(path, init)` with automatic WS-RPC multiplexing when the live WebSocket is open and transparent HTTP fallback.
- **Auth & Refresh:** Single-flight `401 Unauthorized -> POST /api/v1/auth/refresh -> retry` interceptor; on expired/revoked session, clears token and redirects immediately to `/auth/v2/login`.
- **Caching & Invalidation:** Targeted SWR-style cache invalidated automatically by live WebSocket events (`invalidateApiCacheByEvent(evt.type, evt.data)`) and full cache invalidation on WS reconnect (`ht:ws-resync`).
- **Log Redaction:** Backend `SecretQueryRedactionFilter` masks `api_key`, `token`, `dl_token`, `access_token`, `drop_token`, `refresh_token`, `secret`, `password`, and `Authorization: Bearer` / `X-Account-Api-Key` headers in all logs.

---

## 3. Real-Time WebSocket & QoS Event Bus (`frontend/src/framework/use-live-socket.ts`)

### Primary Connection
- **Endpoint:** `wss://<host>/api/v1/ws/live` (authenticated via `ht_access_token` cookie or `?token=<jwt>`).
- **Backend Hub:** `LiveWebSocketHub` (`backend/app/core/ws_hub.py`) subscribed to Redis Pub/Sub `terminal:live`.
- **Heartbeat & RTT:** Server sends `welcome` + 10s `heartbeat`; client pings every 15s (`{ type: "ping", client_ts }`) and measures `rttMs` from `pong`. `lastHeartbeatAt` state updates at most once per 20s to avoid context re-render churn while keeping freshness checks accurate.
- **Reconnect:** Exponential backoff (`1s -> 2s -> 5s`); on close code `1008`, triggers `authApi.refresh()` before reconnecting. On reconnect, invalidates API cache and dispatches `ht:ws-resync`.

### QoS Separation (`LiveEventBus`)
1. **Coalesced 60fps rAF Queue (`tick`, `orderbook`, `bar_update`):**
   - Keyed by `type::symbol` (or `type::symbol:timeframe`) and flushed once per `requestAnimationFrame` (`16ms` fallback). Zero artificial multi-hundred-ms delay, zero main-thread flooding.
2. **Lossless Ordered FIFO Queue (`MAX_LOSSLESS_QUEUE = 2000`):**
   - Used for critical & account-state events: `trade_event`, `kill_switch.ack`, `account_update`, `positions_update`, `position_tick`, `robot_state`, `robot_state_update`, `robot_telemetry`, `ea_telemetry_update`, `treasury_update`, `breaking_news`, `calendar_alert`, `container_event`, `containers.stats`, `mt5_zones.update`, `entity.changed`, `gex_update`, `alert`.
   - On queue overflow, marks bus degraded, invalidates API cache, and dispatches `ht:ws-resync` for full state reconciliation.
3. **Desktop Multi-Window Single-Owner Transport (`desktopTransportCoordinator`):**
   - In Tauri multi-window mode, ONLY the designated transport owner opens the WebSocket and plays sounds/native notifications, relaying lossless events and transport status to secondary windows to eliminate duplicate subscriptions and duplicate chimes.

---

## 4. Honest Freshness & Financial Precision Rules (MD §16, §18)

1. **Real `LIVE` Freshness Gate (`@/design-system`):**
   - `isLiveDataFresh({ connected, lastUpdatedAt, maxAgeMs = 30_000, nowMs })` requires **BOTH** an active connection **AND** a recent timestamp within `maxAgeMs`.
   - `resolveLiveFreshnessState({ connected, hasValue, lastUpdatedAt, maxAgeMs, nowMs })` returns `"LIVE"` only when truly fresh, `"STALE"` when ticks stop or transport drops while preserving last known values, `"SNAPSHOT"` when showing initial REST data, `"NO_DATA"` / `"UNAVAILABLE"` when empty.
   - **Never** gate `LIVE` solely on `livePrice !== null` or `ws.readyState === OPEN`.
2. **Missing Values vs Zero (`MISSING_VALUE = "—"`):**
   - Missing, `null`, `undefined`, or `NaN` financial metrics MUST render `"—"` via `formatFinancialCurrency` / `FinancialNumber` — **NEVER** `0.00`.
3. **Currency & USC Conversion:**
   - Cent accounts (`USC`) are normalized by backend (`÷ 100 → USD`) for portfolio totals; always display explicit currency (`USD`, `USC`, `EUR`) and UTC boundaries for `Today P&L (UTC)`.
4. **No Duplicate Subscriptions:**
   - Always subscribe via `useLiveEvents` / `liveEventBus.subscribeTypes` / `subscribeSelector` and return the cleanup function from `useEffect` (verified by `opt4-event-bus.test.ts`).

## Asset Intelligence update architecture (Stage 5.3)
| Block | Source | Cadence |
|---|---|---|
| Market Snapshot | shared market stream tick (1 Hz throttle) + `bundle.market_stats` | live / chart bundle |
| Волатильность (ATR, range, spread) | canonical chart history plus reconciled KLineChartPro bars, `market_stats.spread_bps` | live (derived) |
| Технический анализ (VWAP, M5–D1 MTF) | UTC-day VWAP uses explicit tick volume only; MTF `/charts/mtf-confluence` | VWAP published up to 1 Hz; MTF 60 s visible-only + resync |
| Ключевые уровни / EA | `zones` live-socket event → `hub.robots[].live_state_json.zones`, `mt5Zones` | event-driven |
| Торговый робот (mode, conditions, heartbeat) | robot live-socket events / `hub` | event-driven |
| Экспозиция | `hub.open_positions` filtered by selected account | event-driven (+ `entity.changed` silent reload) |
| Ближайшие события, Спецификация | bootstrap REST (`calendar`, ticker meta) | static / on load |

Rules: no dedicated WSS; one `useMarketStream` per Asset Terminal (asserted by test); no REST per tick; symbol/account switch resets context; reconnect → `ht:ws-resync`; disconnect → last values `STALE`, never zero-filled; don't mark LIVE where the source is periodic. Helpers: `src/framework/asset-intelligence-live.ts`. Tests: `stage5_2-asset-intelligence-live.test.ts`.

Bundle bar time is Unix **seconds**; tracked chart bars are UTC milliseconds. Convert once at the chart callback. Display throttling follows aggregation, so closing one bucket and opening another between renders retains both. ATR is the arithmetic mean of the last 14 true ranges. UTC-day VWAP uses HLC3 and tick volume, and is unavailable for missing volume provenance. Session VWAP and UTC-day VWAP are distinct. MTF receipt time describes a REST snapshot. The API computes RSI using simple 14-change averages, and its `adx` field is directional index (DX), without Wilder ADX smoothing. A neutral tuple returned for insufficient history is ambiguous and withheld. Full numerical parity with indicators using other methods is unverified.

## Stage 6 balance ledger

The authenticated account balance-ledger resources use decimal strings and ledger.updated on the existing socket. [Contract and rollout gates](./BALANCE_LEDGER.md)

Account-key Bridge history delivery uses the existing ingest API with POST /history-sync/handshake, POST /history-sync/batch and GET /history-sync/state. See [Balance Ledger](./BALANCE_LEDGER.md) for range semantics, durable receipts and lease recovery.

The history handshake accepts optional recheck and force_range booleans. Recheck restarts enumeration at the reported lower boundary under the account lease. Force range allows explicit operator dates to replace the active capture range. Existing evidence and committed receipts are retained. The Bridge sends native decimal strings and advances only from a matching durable response.

Stage 6D account delivery diagnostics use the authenticated account ledger-sync resource. The Bridge may include an optional broker-second clock in ledger_snapshot and report lease-fenced retry diagnostics. The periodic worker runs with capture enabled even when monetary ledger reads are off. See [delivery, reconciliation and rollout](./BALANCE_LEDGER.md).

The account list includes ledger_enabled only for accounts visible under both ledger gates. Journal and Treasury expose the selected account’s canonical financial history separately from reconstructed execution round trips and editable treasury operations. Statement CSV/XLSX include recovered MT5 events without a matching legacy account/ticket. Missing execution details remain empty. Account and portfolio equity come from backend telemetry.

### Stage 7 MT5 monitoring gateway

The disabled-by-default monitoring control plane uses HTTPS for password registration and replacement. Durable history uses a separate worker WSS on the backend and Stage 6 ledger evidence. See the [gateway contract, feature flags and outstanding runtime checks](MT5_MONITORING_AND_BROKER_ACCOUNT_GATEWAY.md).

Stage 7 source selection and cursor recovery use migration 0012. See [gateway contracts and rollback](MT5_MONITORING_AND_BROKER_ACCOUNT_GATEWAY.md).

Migration 0013 persists backfill pause across restarts. Accounts monitoring status includes history_paused.

Account Details reads pending_orders from the canonical monitoring projection and replaces the order list on each full account update. An observed empty list clears the table. Missing order coverage leaves it unavailable. Margin and free margin use the same attested observation.

The financial investor-live lane supports session.renew with a fresh per-capture permit on an existing WSS connection. The frontend WSS protocol is unchanged by this renewal.

Stage 7 history WSS uses a signed page manifest and a separate short-lived transport permit. See [gateway history delivery](MT5_MONITORING_AND_BROKER_ACCOUNT_GATEWAY.md#history-delivery).

Migration 0015 allows a historical deal or balance operation to retain native currency and amount with a null USD equivalent. Historical reports accept USD, USC divided by 100, or a matching dated ledger quote. Dependent USD totals propagate missing valuations. Journal round trips expose native_net_by_currency. CSV and XLSX keep native amounts and leave unvalued USD cells empty.

Gateway connection progress uses POST /api/v1/internal/mt5-monitor/progress with an assignment-signed progress scope and ordered transitions. Catalog responses include server-to-company mappings. Status responses include access_status and the initial SYNCING_HISTORY phase. Fresh snapshots and durable history use the existing financial permits.

R4 adds a PostgreSQL directory in migration 0017. Operator approvals apply within the exact TLS policy and preserve the assignment owner. A Native heartbeat consumes a one-use signed permit, checks the current owner, epoch, credential claim and directory policy, and renews the live lease without clearing the financial session. Migration 0018 adds the latest redacted session report and a short-lived MetaQuotes candidate snapshot. Assignment-scoped report ingress checks epoch, claim and lease. Admin reads require HTTPS. Diagnostic samples and directory candidates cannot authorize a financial write. A 409 indicates a contested lease. An authenticated matching but expired lease returns 410. [R4 directory and verification](MT5_NATIVE_ACCOUNT_R4.md)

Gateway containers expose allowlisted bootstrap diagnostics on stderr. The Windows collector keeps the ordered progress and financial JSON frames on stdout. See the [bootstrap runbook](MT5_GATEWAY_BOOTSTRAP_RUNBOOK.md#диагностика-запуска-под-wine-1110).

Accounts & Brokers polls `GET /api/v1/accounts/monitoring?view=terminal` every five seconds and refreshes after registration and lifecycle commands. This view includes legacy and Native connections, broker and account identity, control availability, verified `is_demo` when available and a nullable canonical financial summary. Today P&L combines realized USD and observed floating P&L when both the projection and the committed UTC-day history checkpoint are current. Status and financial freshness are evaluated independently. The POST response contains the connection UUID used before `account_id` exists.

Registration requires explicit `account_mode` and a Broker Directory match for Exness by canonical name or approved alias. Newly registered connections have `gateway_owner=NATIVE`. The Terminal view provides `monitor_status` and `allowed_actions` for the Inspector. Once disconnected, `POST /accounts/monitoring/{connection_id}/delete` removes an unlinked diagnostic registration or archives one with financial dependencies. The endpoint requires administrator HTTPS, an `Idempotency-Key` and the existing audit transaction. [Lifecycle and rollout](MT5_NATIVE_ACCOUNT_FINAL_INTEGRATION.md)

Re-registering the exact disconnected server and login with the same owner and mode restores the connection UUID and its existing linked account and history. Registration requires a stopped connection with an empty vault credential, increments the epoch and credential version, and clears the old lease and session links. The idempotent POST response keeps the existing connection envelope.

The redacted Native session report may include a verification source status and separate summaries of the last CMD5 request and most recent nonempty page. Each observed page can contain elapsed capture time, counts for deal type codes 0–31 and an aggregate count of other codes. Older reports remain readable. These observations do not advance the committed history cursor. [Protocol evidence and acceptance](MT5_NATIVE_PROTOCOL_CORE_COMPLETION.md)

The disabled-by-default Native Account Gateway polls `?view=native` for eligible Native assignments. The default directory continues to serve the legacy manager. Each Native session has its own worker identity, epoch, one-use credential permit, claim and deadline. Stage 7 checks ownership and current account mode on the existing HTTPS credential and diagnostic routes. A read-only WSS session with a verified Investor marker remains in diagnostic observation until financial admission. [Native account acceptance and migration](MT5_NATIVE_ACCOUNT_GATEWAY_RUNBOOK.md)

Native financial delivery uses the existing Stage 7 WSS snapshot, history manifest and replay envelopes. The opt-in `MT5_MONITOR_NATIVE_FINANCIAL_ENABLED` gates the external verifier path. An approved profile and configured WSS public key gate the WSS-only path. Each financial permit binds its capture to session, claim, account mode, connection and epoch. The Gateway spools signed pages until durable ACK, resuming the original cursor within the same epoch. An epoch change resumes from the committed backend watermark. The canonical account and `account_update` carry the verified type. Portfolio aggregates exclude demo accounts. Stage 7 and Balance Ledger deduplicate by canonical account and ticket and normalize the original currency. [Native financial transport and synthetic acceptance](MT5_NATIVE_ACCOUNT_GATEWAY_RUNBOOK.md#native-financial-transport-and-synthetic-acceptance)

Trusted DEMO is a separate default-off admission policy for a validated DEMO profile and a dedicated Gateway key. Its signed observation includes the repeatedly observed history anchor. The admission status reports the method and revision. Revoking or disabling pilot trust withdraws the Gateway assignment and the current Native projection. The canonical account retains accepted Ledger history, and an active Bridge keeps its projection. History delivers the current tail and contiguous earlier windows with durable bounds. A failed earlier window produces `HISTORY_GAP` while the Gateway retries it. [Trust model and acceptance](MT5_NATIVE_ACCOUNT_UNIFIED_PRODUCTION_INTEGRATION.md#политика-trusted-demo)

Account creation, identity edits and initial monitoring binding serialize against changes to the Broker Directory. An identity conflict or a change to the broker profile, server, platform, currency or mode of a linked account returns HTTP 409. Equivalent server aliases retain the spelling stored with the Ledger identity. A conflicting signed history page leaves the receipt and coverage unchanged. Existing disputed tickets retain reconciliation evidence and the admission audit records the affected tickets.



The optional `/v1/mt5-native/account` verifier response can supply authoritative totals or reconciled valuation inputs. Go calculates the latter in native currency and sends the result through the existing signed snapshot flow. Stage 7 normalizes USC once. [Valuation inputs and precision](MT5_NATIVE_PROTOCOL_CORE_COMPLETION.md#финансовый-тракт)

Committed native history invalidates position markers and analytics through the existing account-scoped `ledger.updated` event. The chart reloads its current candle time span with the active account and Magic filters. Analytics Overview and Execution Quality also reload after `welcome`. The Stage 7 projection recovery and cursor checks remain the shared source for live balances, positions and account updates. Diagnostic observations have no financial projection.

Canonical `account_update` frames and `GET /accounts/monitoring/financial-snapshot` carry the complete active `pending_orders` set for each published Stage 7 account. Each order includes `ticket_key`, the exact decimal ticket string for JavaScript consumers. Asset Terminal replaces that account's set only at a newer financial cursor. It filters by account and verified broker symbol, clears the set when the canonical source changes and hides stale or disconnected overlays. Pending orders have no verified Magic in this projection and are omitted under a Magic filter.

The recovery endpoint only returns Native monitoring financial projections with a current server policy, active lease and fresh live capture. A persisted integrity failure can still be returned to clear the view. Stopping, disconnecting, transferring and fencing a revoked Native assignment prevent dispatch of its obsolete queued monitoring snapshot.

Monitoring Only control and worker requests use the request scheme verified by Uvicorn. Caddy emits the original scheme, Nginx accepts it from the loopback ingress bridge gateway `10.247.30.1`, and Uvicorn trusts Nginx at `10.247.30.10` on `panel_proxy`. Nginx resolves the Backend alias `terminal-backend-proxy` on that bridge. Audit IPs come from the ASGI client address after Uvicorn applies this trust policy. The same forwarding applies to REST, WSS, downloads and SSR. [Proxy verification](MT5_GATEWAY_BOOTSTRAP_RUNBOOK.md#приёмка-https-reverse-proxy)

### Native WSS financial admission

The Native assignment view includes both `history_from` and `history_until` in UTC seconds. The WSS-only history lane catches up to the live tail, then alternates forward overlap with adjacent older windows within the configured scan horizon. A completed window advances coverage only after durable acceptance. The trade `entity.changed` event carries the committed interval on history changes. Journal, Treasury and Analytics account selectors refresh from `GET /accounts` on account events and reconnect. [History and source ownership](MT5_NATIVE_ACCOUNT_UNIFIED_PRODUCTION_INTEGRATION.md)

An approved Native WSS profile binds the account, broker build, currency, independently reconciled history anchor and admitted market inputs. Each new WSS generation rechecks the anchor before publication. Stage 7 verifies a purpose-specific WSS key, lease, claim, epoch, session binding and financial digest. The existing account and portfolio projection cursors transport live updates. Canonical history changes also refresh subscribed account, chart, analytics, journal and treasury views through the existing `entity.changed` event. The HTML is parsed locally. Financial admission submits extracted deal evidence and a one-time official MT5 export through HTTPS. [Trust contract](MT5_NATIVE_PROTOCOL_CORE_COMPLETION.md#контракт-доверия-wss-only)

Native session reports can include a redacted `financial_issue` for unverified margin rules, symbol specifications, open commission, financial quotes or currency conversion. The account Inspector displays it alongside the connection and financial states.

The separate `TRUSTED_REAL_PILOT` method is off by default. It binds one Exness Standard Cent USC registration to its canonical UUID, an approved TLS directory and a Gateway-signed session. HTTPS admins arm or revoke at `POST /api/v1/accounts/monitoring/{connection_id}/trusted-real-pilot/{arm|revoke}` with `Idempotency-Key`. Admission status and Native report expose field-level assurance and `GATEWAY_SESSION` identity assurance. Live and replay use the existing projection cursor and receipts. Revocation advances the epoch and removes the current Native projection while preserving canonical history, Vault and Ledger. [Pilot trust and production acceptance](MT5_NATIVE_ACCOUNT_UNIFIED_PRODUCTION_INTEGRATION.md#trusted-real-pilot)
