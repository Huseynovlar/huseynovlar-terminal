# Native MQL5 Market Data Adapter — Experimental Source-Only (WP5)

> **STATUS: EXPERIMENTAL · UNCOMPILED · SOURCE-ONLY · DISABLED BY DEFAULT**
>
> - This directory is **NOT compiled**, **NOT deployed**, and **NOT enabled by default**.
> - Production baseline remains **Python V2** (`MT5_FEEDER_CAPTURE_MODE=legacy|python_v2`).
> - Native capture (`MT5_FEEDER_CAPTURE_MODE=native_shadow`) may ONLY be run in isolated shadow comparison mode after explicit compilation on a dedicated Windows/Wine MetaEditor host and passing all benchmark/parity acceptance gates (A01–A14).

## 1. Architecture & Invariants

1. **Read-only isolation**: Zero trading API calls (`OrderSend`, `OrderCalcMargin`, `PositionModify`, `Trade.mqh` are strictly forbidden).
2. **Multi-symbol completeness without 358 EAs**:
   - `OnTick()` only fires for the single chart symbol an EA is attached to and may coalesce ticks under load.
   - Therefore `HuseynovlarFeedAdapter.mq5` runs as a single multi-symbol Service/EA using `SymbolsTotal(false)` + `SymbolSelect(sym, true)` across the full eligible broker catalog (preserving all 358+ Exness instruments without artificial caps).
   - Incremental tick capture uses `CopyTicksRange` / `CopyTicks` with **per-symbol cursors** tracking:
     - `last_time_msc` (UTC/broker raw ms),
     - `last_ms_ordinal` (multiplicity count of identical records within the same millisecond),
     - `local_seq` (monotonic sequence per stream epoch).
3. **Balanced DOM subscriptions**:
   - `OnBookEvent(const string &symbol)` handles subscribed DOM instruments only.
   - Strict ref-counted `MarketBookAdd` / `MarketBookRelease` balance with guaranteed release of all active subscriptions in `OnDeinit`.
   - Unknown sizes remain `null` in JSON; never fabricated as `1.0` or copied from tick volume.
4. **Timer jitter & scan metrics**:
   - Tracks `GetMicrosecondCount()` around each scan cycle, timer scheduling jitter (`actual_interval_us - target_interval_us`), per-symbol `CopyTicksRange` latency, and emitted event counters.

## 2. Transport Bridge Design & Security Constraints

- **Critical path rule**: Never perform blocking network I/O inside `OnTimer` or `OnBookEvent` while holding MT5 data structures.
- **Proposed local transport (Hybrid C)**:
  - MQL5 adapter writes length-prefixed Protocol V2 UTF-8 JSON frames into a local bounded ring buffer / Windows Named Pipe (`\\.\pipe\huseynovlar_mt5_native_v2`) or loopback-only TCP (`127.0.0.1:<port>`, `SocketCreate` + `SocketConnect` with `Allow WebRequest / Socket` restricted to loopback).
  - Local Python V2 sidecar reads the loopback/pipe stream, validates the frame envelope against `schemas/market-data-v2/protocol-v2.schema.json`, attaches HMAC/auth headers for the backend gateway (`ws://backend:8000/ws/mt5-feed`), and handles history RPC, durable journal/WAL, and automatic fallback to Python V2 if native stalls.
  - **TLS/Auth**: Loopback/pipe uses a per-process ephemeral shared secret (`X-Native-Bridge-Token` via constant-time compare); external hops to backend continue to use existing gateway TLS/auth without exposing credentials in MQL5 inputs or logs.
  - **Failover & fencing**: Native shadow stream uses a distinct `feed_id` (e.g. `main-exness-native-shadow`) and isolated `stream_epoch` so it can NEVER overwrite or fence the active Python V2 publisher lease.

## 3. Shadow Benchmark Harness

Use `mt5_feeder/native/shadow_harness.py` to compare recorded or live shadow Protocol V2 streams from Python V2 and Native MQL5 on the same observed broker session:
- Event count parity per instrument,
- Missing / extra events & same-millisecond multiplicity parity,
- Field precision diffs (`bid`, `ask`, `last`, `volume_integer`, `volume_real`, `flags`),
- Capture-to-emit latency distribution (`p50`, `p95`, `p99`, `p99.9`, `max`).
