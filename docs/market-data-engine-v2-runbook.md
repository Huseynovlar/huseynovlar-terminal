# Huseynovlar Market Data Engine V2 — Production Rollout & Rollback Runbook

> **Target Host**: `MAIN` (4 vCPU, 7.8 GiB RAM, ~15 GiB free disk budget)
> **Installed Feeder Path**: `/opt/mt5/mt5_market_feeder/drive_c/mt5_app/mt5_feeder/`
> **Supervisor Program**: `market-feeder` (MT5 and Xvfb remain independent)
> **Feeder Log**: `/tmp/mt5-supervisor-logs/market-feeder.log`
> **Security Rule**: NEVER print `feeder.env` secrets, tokens, or API keys in logs or terminals. NEVER reboot host, restart Docker daemon, prune volumes, or restart unrelated/trading containers (`XAU` / trading bridges).

---

## 1. Feature Flags & Safe Legacy Defaults

All V2 flags default to `false` / `legacy` so deploying code & additive schema is zero-risk before opt-in cutover:

| Variable | Default | Allowed Values | Purpose |
|---|---|---|---|
| `MARKET_DATA_V2_ENABLED` | `false` | `true` / `false` | Enables V2 envelope ingestion & `bar_update` broadcast |
| `MT5_FEEDER_CAPTURE_MODE` | `legacy` | `legacy` \| `python_v2` \| `native_shadow` | Selects feeder capture adapter (`native_shadow` is experimental/uncompiled, disabled by default) |
| `MARKET_REPLAY_ENABLED` | `false` | `true` / `false` | Enables bounded Redis Streams / in-memory replay & WS `resume` |
| `MARKET_PROVIDER_STORAGE_V2` | `false` | `true` / `false` | Enables additive writes/reads on `market_instrument_v2` and `market_bar_v2` |

---

## 2. Pre-Flight Checks (Before Any Rollout)

1. Pin exact tested git SHA on `main` and verify artifact checksum.
2. Check free disk space on MAIN (confirm >= 10 GiB free before enabling Redis replay retention).
3. Backup PostgreSQL (`pg_dump` schema + data) and existing `/opt/mt5/mt5_market_feeder/drive_c/mt5_app/mt5_feeder/` directory (preserve `/opt/mt5/production-feeder/` and Wine prefix untouched).
4. Verify current `supervisorctl status` — confirm `market-feeder`, `mt5`, and `xvfb` PIDs.

---

## 3. Staged Rollout Plan (Stages 1 → 5)

### Stage 1 — Additive Code & Schema Deploy (Flags OFF)
1. Deploy backend & frontend from verified `main` SHA with all 4 V2 flags at default (`false` / `legacy`).
2. Apply additive Alembic migration `0004_market_data_v2_tables.py` (`market_instrument_v2`, `market_bar_v2`). Legacy `market_bars` table and rows remain untouched.
3. Verify `/healthz`, `/api/v1/ops/health`, existing `/ws/account`, `/ws/market`, and all 358 Exness symbols continue streaming identically to baseline.

### Stage 2 — Python V2 Feeder & Shadow Comparison
1. Deploy verified `mt5_feeder/` files to `/opt/mt5/mt5_market_feeder/drive_c/mt5_app/mt5_feeder/` and verify SHA256 hashes.
2. Set `MARKET_DATA_V2_ENABLED=true` and `MT5_FEEDER_CAPTURE_MODE=python_v2` in backend / feeder config.
3. Restart **only** `supervisorctl restart market-feeder` (never restart MT5/Xvfb or other containers).
4. Monitor `/tmp/mt5-supervisor-logs/market-feeder.log` and `/api/v1/ops/health`:
   - Confirm V2 handshake (`hello` / negotiated capabilities), 358/358 catalog count, zero silent collisions, IPC state `OK`, per-symbol freshness, and no secrets in logs.
   - Compare captured stream vs MT5 `CopyTicksRange` reference export and measure feeder→backend + backend dispatch `p50/p95/p99/p99.9`.

### Stage 3 — Provider-Aware Storage & Replay
1. Set `MARKET_PROVIDER_STORAGE_V2=true` and `MARKET_REPLAY_ENABLED=true` (verify bounded retention fits MAIN disk budget: `bytes/day = events_per_sec * avg_bytes * 86400 * amplification`).
2. Verify dual-read parity on `market_bar_v2` vs legacy `market_bars` and test WS `resume` cursor recovery.

### Stage 4 — Full Client Authoritative Bars & Analytical Replay
1. Frontend & Tauri v2 clients already route analytical events (`bar_update`, ordered `tick`, `tick_batch`) before visual 60fps rAF coalescing and enforce Lock Screen gating on all sensitive channels.
2. Verify KLineChartPro overlays (deal segments, Entry/SL/TP, EA zones), DOM `—` / N/A sizes, and secondary window resume across open and closed market sessions.

### Stage 5 — Legacy Removal (Separate Approval Only)
- Do **NOT** drop legacy `market_bars` or V1 compatibility adapter until a separate post-soak approval after 7+ days of zero unexplained gaps and verified p99 compliance.

---

## 4. Instant Rollback Procedure

Rollback is strictly non-destructive (flags first, additive schema stays intact):

1. **Immediate flag rollback (< 30s)**:
   - Set `MARKET_DATA_V2_ENABLED=false`, `MARKET_REPLAY_ENABLED=false`, `MARKET_PROVIDER_STORAGE_V2=false`, `MT5_FEEDER_CAPTURE_MODE=legacy`.
   - Restart backend workers (graceful reload) and `supervisorctl restart market-feeder`.
2. **Code rollback (if needed)**:
   - Restore backed-up `/opt/mt5/mt5_market_feeder/drive_c/mt5_app/mt5_feeder/` and previous verified backend/frontend container image.
   - Restart **only** affected services (`market-feeder`, `backend`, `frontend`).
3. **Database**:
   - **DO NOT** run destructive `DROP TABLE` on `market_instrument_v2` / `market_bar_v2` during rollback; legacy `market_bars` remains completely intact and readable.
4. **Post-rollback verification**:
   - Confirm `supervisorctl status` (`market-feeder`, `mt5`, `xvfb` running, no duplicate terminal PID), quote freshness on 358 symbols, and zero account/robot regressions.
