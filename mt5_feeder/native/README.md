# Native MQL5 Market Data Adapter (`HuseynovlarFeedAdapter.mq5`) & Local WebSocket IPC Bridge

> **PRODUCTION SAFETY & COMPILATION STATUS**
>
> - **Default mode unchanged:** Production remains on `MT5_FEEDER_CAPTURE_MODE=python_v2` (and `legacy` when V2 is off). The local Native IPC Bridge (`127.0.0.1`) is **disabled by default** and activates ONLY when `MT5_FEEDER_CAPTURE_MODE=native` or `MT5_FEEDER_CAPTURE_MODE=native_shadow` is explicitly configured.
> - **Honest compilation status:** `HuseynovlarFeedAdapter.mq5` is **complete, source-ready, zero-TODO, zero-DLL**, and verified by automated protocol/framing/parity tests, **but `.ex5` was NOT compiled in the Linux CI/dev environment** because `MetaEditor64.exe` is not installed in that environment. Compile it on the Windows/Wine MT5 host using the exact command below before enabling `native` or `native_shadow`.

---

## 1. Architecture & Invariants

```text
MT5 Native MQ5 (1 adapter for all 358+ symbols, zero DLLs)
   ──▶ Local RFC 6455 WebSocket (ws://127.0.0.1:18765/native-ipc)
   ──▶ Existing Python V2 Feeder (mt5_feeder/native_bridge.py, single external WS publisher)
   ──▶ Backend (/ws/mt5-feed) ──▶ WSS ──▶ Terminal
```

1. **Strictly read-only:** Zero trading API calls (`OrderSend`, `OrderCalcMargin`, `PositionModify`, `Trade.mqh` are absent and forbidden by tests).
2. **Zero DLL imports (100% Wine-compatible):** Pure non-blocking RFC 6455 WebSocket client built solely on native MQL5 sockets (`SocketCreate`, `SocketConnect`, optional `SocketTlsHandshake` via `InpUseTLS`, `SocketIsConnected`, `SocketIsWritable`, `SocketIsReadable`, `SocketSend`, `SocketRead`, `SocketClose`) and `CryptEncode` (`CRYPT_HASH_SHA1` + `CRYPT_BASE64`).
3. **Single adapter across all 358+ symbols:** Uses `SymbolsTotal(false)` + `SymbolSelect(sym, true)` with periodic rescan for dynamically added symbols, adaptive active/quiet round-robin fairness, and **100% Python V2 `instrument_id` parity** (`{provider_id}:{server_id}:{account_type}:{broker_symbol}`, using `InpAccountType="standard"` rather than `ACCOUNT_TRADE_MODE` `real`/`demo`, preserving all alias collisions such as `XAUUSDm` / `XAUUSDc` / `GOLD`).
4. **Non-blocking `OnTimer` ring drain & backpressure:**
   - Bounded ring buffer (`InpRingCapacity = 16384`) drained in `OnTimer` within `InpDrainMaxFramesPerTick` and `InpDrainBudgetUs`.
   - Partial send cursor (`WsFlushPartialTx`) resumes incomplete `SocketSend` writes on subsequent timer ticks without losing or corrupting frames.
   - Overflow marks affected symbols for post-backpressure `gap` emission + `CopyTicksRange` recovery; committed cursors advance only on `ack` and persist via periodic CSV checkpointing (`MQL5/Files/huseynovlar_feed_checkpoint.csv`).
5. **Honest raw ticks, DOM, and latency telemetry:**
   - `CopyTicksRange` preserves same-millisecond multiplicity via ordered per-symbol tick signatures and emits explicit `gap` (`ambiguous_overlap` / `same_ms_saturation` / `ring_overflow`) frames when needed.
   - `OnBookEvent` uses Protocol V2 `book_type` (`bid_limit`, `ask_limit`, `bid_market`, `ask_market`), balanced `MarketBookAdd` / `MarketBookRelease` (fully released in `OnDeinit`), and explicit `null` (`size_unavailable`) when broker size is absent.
   - Periodic `heartbeat` reports `ticks_per_sec`, `frames_per_sec`, `queue_depth`, `ring_utilization`, `dropped_frames`, `recovered_ticks`, and honest `p50 / p95 / p99 / p99.9 / max` histograms for `transport_latency_ms`, `scan_duration_us`, and `timer_jitter_us`.
6. **Single Active Source & Controlled Failover (`Native MQ5 ↔ Python Capture`):**
   - `mt5_feeder/native_bridge.py` (`NativeIpcBridge` + `ActiveSourceController`) binds strictly to `127.0.0.1` (`websockets.serve` on `websockets 17.4`, `compression=None`, constant-time `X-Native-Bridge-Token` auth).
   - Never publishes simultaneously from both Native MQ5 and Python Capture.
   - On MQ5 disconnect or stale timeout (`MT5_NATIVE_IPC_STALE_SEC`), automatically rotates `stream_epoch`, reconciles Python `TickCursorEngine` from last published native watermarks, and fails over to Python Capture with zero duplicate ticks and continuous sequence numbers. On stable MQ5 recovery (`MT5_NATIVE_IPC_FAILBACK_STABLE_SEC`), cleanly fails back to Native MQ5.

---

## 2. Compiling `HuseynovlarFeedAdapter.mq5` with MetaEditor64

### On Windows (native MetaTrader 5 installation)

```powershell
& "C:\Program Files\MetaTrader 5\MetaEditor64.exe" `
  /compile:"C:\Program Files\MetaTrader 5\MQL5\Experts\HuseynovlarFeedAdapter.mq5" `
  /log:"C:\Program Files\MetaTrader 5\MQL5\Logs\HuseynovlarFeedAdapter_compile.log"
```

### Inside the `mt5-market-feeder` Linux/Wine container

1. Copy the source file into the terminal's `MQL5/Experts/` directory:
   ```bash
   cp mt5_feeder/native/HuseynovlarFeedAdapter.mq5 \
      "${MT5_DATA_DIR}/MQL5/Experts/HuseynovlarFeedAdapter.mq5"
   ```
2. Compile with `MetaEditor64.exe` under Wine:
   ```bash
   wine "${MT5_INSTALL_DIR}/MetaEditor64.exe" \
     /compile:"Z:${MT5_DATA_DIR}/MQL5/Experts/HuseynovlarFeedAdapter.mq5" \
     /log:"Z:${MT5_DATA_DIR}/MQL5/Logs/HuseynovlarFeedAdapter_compile.log"
   ```
3. Verify the compile log ends with `0 errors, 0 warnings` and confirm `HuseynovlarFeedAdapter.ex5` was produced:
   ```bash
   iconv -f UTF-16LE -t UTF-8 "${MT5_DATA_DIR}/MQL5/Logs/HuseynovlarFeedAdapter_compile.log" | tail -n 20
   ls -la "${MT5_DATA_DIR}/MQL5/Experts/HuseynovlarFeedAdapter.ex5"
   ```

---

## 3. Step-by-Step Installation in `mt5-market-feeder`

### Step 1: Allow `127.0.0.1` in MT5 Socket / WebRequest Allowed Hosts

MT5 blocks `SocketConnect()` unless the destination host is explicitly allow-listed:

- **Via MT5 GUI (`Tools → Options → Expert Advisors`):**
  1. **No DLL imports and no Algo Trading required:** keep **Allow DLL imports** unchecked and **Allow Algo Trading** disabled (`AllowLiveTrading=0`). `HuseynovlarFeedAdapter.mq5` is strictly read-only and contains zero order/trading APIs.
  2. Check **Allow WebRequest for listed URL** and add:
     - `127.0.0.1`
     - `http://127.0.0.1`
- **Via headless `common.ini` (inside `mt5-market-feeder` config directory `${MT5_DATA_DIR}/config/common.ini`):**
  ```ini
  [Experts]
  Enabled=1
  AllowLiveTrading=0
  AllowDllImport=0
  WebRequest=1
  WebRequestUrl=http://127.0.0.1;127.0.0.1
  ```
  Restart MT5 after editing `common.ini` so the allow-list takes effect.

### Step 2: Provision the Local Loopback Auth Token (No Secrets in Source Code)

Generate a random 32-byte token and place it in both the MT5 sandbox file and the Python feeder environment:

```bash
TOKEN=$(openssl rand -hex 32)
printf '%s\n' "$TOKEN" > "${MT5_DATA_DIR}/MQL5/Files/huseynovlar_native_ipc.token"
chmod 600 "${MT5_DATA_DIR}/MQL5/Files/huseynovlar_native_ipc.token"
```

Set the matching environment variables for `mt5_feeder` (do **not** commit secrets to git):

```bash
MT5_NATIVE_IPC_HOST=127.0.0.1
MT5_NATIVE_IPC_PORT=18765
MT5_NATIVE_IPC_PATH=/native-ipc
MT5_NATIVE_IPC_TOKEN=<same-token>
MT5_NATIVE_IPC_STALE_SEC=10.0
MT5_NATIVE_IPC_FAILBACK_STABLE_SEC=5.0
```

### Step 3: Attach `HuseynovlarFeedAdapter.ex5` (Single Chart Only)

1. Open **one** chart in MT5 (e.g., `EURUSDm`) and attach `Experts/HuseynovlarFeedAdapter.ex5`.
2. Verify inputs match your Python V2 feeder configuration:
   - `InpFeedId` = `MT5_FEEDER_FEED_ID` (e.g. `main-exness`)
   - `InpAccountType` = `MT5_ACCOUNT_TYPE` (e.g. `standard` or `raw`)
   - `InpBridgeHost` = `127.0.0.1`
   - `InpBridgePort` = `18765`
   - `InpUseTLS` = `false` (set `true` only if terminating TLS on the bridge)
   - `InpAuthToken` = `""` (reads automatically from `MQL5/Files/huseynovlar_native_ipc.token`)

### Step 4: Validate in `native_shadow` Mode First

Run the feeder in isolated comparison mode (Python V2 remains the sole publisher to backend `/ws/mt5-feed`):

```bash
MT5_FEEDER_CAPTURE_MODE=native_shadow
MT5_NATIVE_SHADOW_LOG_PATH=/tmp/native_shadow.jsonl
```

Compare recorded streams using `shadow_harness.py`:

```bash
python -m mt5_feeder.native.shadow_harness /tmp/python_v2.jsonl /tmp/native_shadow.jsonl
```

Confirm:
- `instrument_id_mismatches == 0`
- `missing_in_native == 0` and `extra_in_native == 0`
- `same_ms_max_multiplicity_native == same_ms_max_multiplicity_python`
- `native_capture_lag` (`p50/p95/p99/p99.9/max`) meets latency targets.

### Step 5: Promote to Active Native Mode (with Automatic Python Fallback)

Once shadow parity passes, switch explicitly:

```bash
MT5_FEEDER_CAPTURE_MODE=native
```

To roll back immediately at any time without touching MT5, set `MT5_FEEDER_CAPTURE_MODE=python_v2` and restart the feeder.

---

## 4. v2.12 Production Diagnostics & Upgrade Checklist

### What changed in v2.12
- **Monotonic sub-second `NowUtcMs()` calibration:** Anchors `GetTickCount64()` to `TimeGMT()` only on tight `<= 50 ms` second boundary transitions, eliminating the v2.11 `.000` reset that produced false negative capture latencies (`-641 ms`) while preserving real host/broker clock skew.
- **False-positive `ambiguous_overlap` elimination:** Quiet/exotic pairs (`USDINRm`, `USDLKRm`, `USDPKRm`, `DKKCZKm`) no longer deadlock in gap recovery when `live_scan_floor_msc` legitimately advances past `committed_time_msc` (`from_msc > base_time_msc`) or when `base_time_msc` ages out (`> 60 s`).
- **Safe startup/socket/shutdown diagnostics (zero secret leakage):**
  - `OnInit` logs `host`, `port`, `path`, `tls`, `token_loaded=true|false` (never prints the token value), `symbols`, `chart`, and `scan_ms`.
  - `WsBeginConnect` logs throttled `SocketCreate` / `SocketConnect` / `SocketTlsHandshake` errors with `GetLastError()` (first failure and every 10th retry) and recovery notice on reconnect.
  - `OnDeinit` logs `reason`, `symbols`, `sent`, `dropped`, and `copyticks_err`.

### Post-Compile Verification (Experts Tab)
1. Recompile `HuseynovlarFeedAdapter.mq5` with `MetaEditor64.exe` and verify `0 errors, 0 warnings`.
2. Remove the old chart instance and attach the new `HuseynovlarFeedAdapter.ex5` (or restart MT5 inside `mt5-market-feeder`).
3. Confirm in the MT5 **Experts** log:
   - `HuseynovlarFeedAdapter v2.12 OnInit: host=127.0.0.1 port=18765 path=/native-ipc tls=false token_loaded=true ...`
   - Zero recurring `SocketCreate` / `SocketConnect` errors.
4. Confirm in `mt5-market-feeder` logs and `http://${BACKEND_PRIVATE_BIND_IP}:8001/api/v1/mt5-feed/status`:
   - `connected: true`, `native_capture_lag` non-negative under normal NTP sync, `ambiguous_overlaps` not climbing on quiet pairs.

