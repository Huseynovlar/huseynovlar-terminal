"""Lightweight Read-Only MT5 Market Data Feeder over persistent WebSocket.

STRICT READ-ONLY ISOLATION:
- Zero trading operations, zero order placement, zero account mutations.
- Uses ONLY MetaTrader5 read-only market data APIs:
  symbols_get, symbol_select, symbol_info_tick, copy_rates_from_pos,
  copy_rates_from, copy_ticks_range, market_book_add, market_book_get,
  market_book_release, last_error.

Feature flags (safe legacy defaults):
- MARKET_DATA_V2_ENABLED=false
- MT5_FEEDER_CAPTURE_MODE=legacy|python_v2|native_shadow (default: legacy)
"""

from __future__ import annotations

import asyncio
import contextlib
import itertools
import json
import logging
import math
import os
import random
import signal
import socket
import sys
import threading
import time
import uuid
from collections import deque
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from .bars import AuthoritativeBarTracker, sanitize_copy_rates_v2
from .capture import (
    ActiveInstrumentScheduler,
    AdaptiveSymbolScheduler,
    HistoryFetchResult,
    MT5IpcOwner,
    TickCursorEngine,
    extract_raw_tick_dict,
    extract_raw_ticks_fast,
    fetch_recent_ticks_bounded,
)
from .journal import OrderedJournal
from .metrics import FeederMetrics
from .native.shadow_harness import LiveShadowComparator
from .native_bridge import (
    ActiveSourceController,
    NativeBridgeConfig,
    NativeIpcBridge,
    NativeSeqLedger,
)
from .protocol import (
    BOOK_TYPE_MAP,
    RPC_MAX_BARS,
    RPC_MAX_QUOTES,
    RPC_MAX_TICKS,
    ProtocolValidationError,
    build_catalog_snapshot,
    build_dom_snapshot,
    build_gap,
    build_heartbeat,
    build_hello,
    build_rpc_response,
    build_tick_batch,
    dumps_strict,
    normalize_raw_tick,
    validate_ack,
    validate_resume,
    validate_rpc_request,
)
from .shadow_report import ShadowParityReporter
from .symbols import (
    DEFAULT_TARGET_SYMBOLS,
    InstrumentCatalog,
    normalize_broker_symbol,
    parse_strip_suffixes,
    resolve_broker_symbols,
    sanitize_ohlcv_bars,
)

logger = logging.getLogger("mt5_feeder")

PROVIDER_ID = "mt5_exness"
INSTRUMENT_TYPE = "broker_cfd"

SUPPORTED_TIMEFRAMES = ("M1", "M5", "M15", "M30", "H1", "H4", "D1")
VALID_CAPTURE_MODES = ("legacy", "python_v2", "native", "native_shadow")


def _parse_bool_env(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    return raw.strip().lower() not in ("0", "false", "no", "off", "")


@dataclass
class FeederConfig:
    ws_url: str = "ws://backend:8000/ws/mt5-feed"
    api_key: str = ""
    strip_suffixes: tuple[str, ...] = ("m", "c")
    poll_ms: int = 15
    extra_symbols: tuple[str, ...] = ()
    mt5_terminal_path: str = ""
    mt5_login: int | None = None
    mt5_password: str = ""
    mt5_server: str = ""
    heartbeat_sec: float = 15.0
    reconnect_min_sec: float = 1.0
    reconnect_max_sec: float = 30.0
    select_all_broker_symbols: bool = True
    max_auto_symbols: int = 500
    target_symbols: tuple[str, ...] = field(default_factory=lambda: DEFAULT_TARGET_SYMBOLS)
    # Protocol V2 & Capture V2 feature flags (default off -> full V1 compatibility)
    market_data_v2_enabled: bool = False
    capture_mode: str = "legacy"
    feed_id: str = "main-exness"
    account_type: str = "standard"
    implementation_version: str = "v2-dev"
    journal_spool_path: str = ""
    journal_max_per_instrument: int = 4096
    batch_max_events: int = 128
    history_deadline_sec: float = 4.0
    bar_ipc_budget_per_cycle: int = 4
    use_ipc_owner_thread: bool = False
    # Local Native MQL5 WebSocket IPC Bridge (active ONLY when capture_mode in ('native', 'native_shadow'))
    native_ipc_host: str = "127.0.0.1"
    native_ipc_port: int = 18765
    native_ipc_path: str = "/native-ipc"
    native_ipc_token: str = ""
    native_ipc_stale_sec: float = 10.0
    native_ipc_failback_stable_sec: float = 5.0
    native_shadow_log_path: str = ""
    unacked_retry_sec: float = 2.0
    shadow_report_interval_sec: float = 60.0
    shadow_warmup_sec: float = 15.0
    shadow_edge_guard_ms: int = 500
    # Active Instrument Hot Lane (5–15ms deadline-driven target)
    active_poll_ms: float = 10.0
    active_lease_ttl_sec: float = 90.0
    journal_fsync_policy: str = "periodic"
    journal_max_spool_bytes: int = 64 * 1024 * 1024
    journal_max_total_spool_bytes: int | None = None

    def __post_init__(self) -> None:
        mode = str(self.capture_mode or "legacy").strip().lower()
        if mode not in VALID_CAPTURE_MODES:
            logger.warning("mt5_feeder: unknown capture_mode %r; falling back to 'legacy'", mode)
            mode = "legacy"
        self.capture_mode = mode

    @property
    def is_v2_active(self) -> bool:
        return bool(self.market_data_v2_enabled or self.capture_mode in ("python_v2", "native", "native_shadow"))

    @property
    def is_native_bridge_enabled(self) -> bool:
        return self.capture_mode in ("native", "native_shadow")

    @classmethod
    def from_env(cls) -> FeederConfig:
        ws_url = os.getenv("MT5_FEEDER_WS_URL", "ws://backend:8000/ws/mt5-feed").strip()
        api_key = os.getenv("MT5_FEEDER_API_KEY", "").strip()
        strip_suffixes = parse_strip_suffixes(os.getenv("MT5_FEEDER_STRIP_SUFFIXES", "m,c"))
        try:
            poll_ms = max(5, min(100, int(os.getenv("MT5_FEEDER_POLL_MS", "15").strip())))
        except ValueError:
            poll_ms = 15
        try:
            active_poll_ms = max(5.0, min(50.0, float(os.getenv("MT5_FEEDER_ACTIVE_POLL_MS", "10.0").strip())))
        except ValueError:
            active_poll_ms = 10.0
        try:
            ttl_raw = os.getenv("MT5_FEEDER_ACTIVE_LEASE_TTL_SEC", "90.0").strip()
            active_lease_ttl = max(10.0, min(600.0, float(ttl_raw)))
        except ValueError:
            active_lease_ttl = 90.0
        extra_raw = os.getenv("MT5_FEEDER_EXTRA_SYMBOLS", "").strip()
        extra_symbols = tuple(s.strip() for s in extra_raw.split(",") if s.strip())
        login_raw = os.getenv("MT5_LOGIN", "").strip()
        mt5_login = int(login_raw) if login_raw.isdigit() else None
        select_all = _parse_bool_env("MT5_FEEDER_SELECT_ALL", True)
        try:
            max_auto = max(50, min(5000, int(os.getenv("MT5_FEEDER_MAX_SYMBOLS", "500").strip())))
        except ValueError:
            max_auto = 500
        v2_enabled = _parse_bool_env("MARKET_DATA_V2_ENABLED", False)
        capture_mode = os.getenv("MT5_FEEDER_CAPTURE_MODE", "legacy").strip().lower()
        try:
            batch_max = max(1, min(512, int(os.getenv("MT5_FEEDER_BATCH_MAX_EVENTS", "128").strip())))
        except ValueError:
            batch_max = 128
        try:
            hist_deadline = max(0.5, min(30.0, float(os.getenv("MT5_FEEDER_HISTORY_DEADLINE_SEC", "4.0").strip())))
        except ValueError:
            hist_deadline = 4.0
        try:
            bar_ipc_budget = max(1, min(16, int(os.getenv("MT5_FEEDER_BAR_IPC_BUDGET", "1").strip())))
        except ValueError:
            bar_ipc_budget = 1
        use_ipc_thread = _parse_bool_env(
            "MT5_FEEDER_IPC_OWNER_THREAD",
            default=True,
        )
        try:
            native_port = max(1, min(65535, int(os.getenv("MT5_NATIVE_IPC_PORT", "18765").strip())))
        except ValueError:
            native_port = 18765
        try:
            native_stale = max(0.5, min(120.0, float(os.getenv("MT5_NATIVE_IPC_STALE_SEC", "10.0").strip())))
        except ValueError:
            native_stale = 10.0
        try:
            native_failback = max(
                0.0, min(120.0, float(os.getenv("MT5_NATIVE_IPC_FAILBACK_STABLE_SEC", "5.0").strip()))
            )
        except ValueError:
            native_failback = 5.0
        try:
            unacked_retry = max(0.1, min(60.0, float(os.getenv("MT5_FEEDER_UNACKED_RETRY_SEC", "2.0").strip())))
        except ValueError:
            unacked_retry = 2.0
        try:
            shadow_interval = max(
                5.0, min(3600.0, float(os.getenv("MT5_FEEDER_SHADOW_REPORT_INTERVAL_SEC", "60.0").strip()))
            )
        except ValueError:
            shadow_interval = 60.0
        try:
            shadow_warmup = max(0.0, min(600.0, float(os.getenv("MT5_FEEDER_SHADOW_WARMUP_SEC", "15.0").strip())))
        except ValueError:
            shadow_warmup = 15.0
        try:
            shadow_edge_guard = max(
                0, min(10_000, int(os.getenv("MT5_FEEDER_SHADOW_EDGE_GUARD_MS", "500").strip()))
            )
        except ValueError:
            shadow_edge_guard = 500
        fsync_policy = os.getenv("MT5_FEEDER_JOURNAL_FSYNC_POLICY", "periodic").strip().lower()
        if fsync_policy not in ("none", "periodic", "batch"):
            fsync_policy = "periodic"
        try:
            max_spool_mb = max(1, min(1024, int(os.getenv("MT5_FEEDER_JOURNAL_MAX_SPOOL_MB", "64").strip())))
        except ValueError:
            max_spool_mb = 64
        # Keep segment rotation independent of the total disk budget.
        total_spool_mb = None
        raw_total_spool_mb = os.getenv("MT5_FEEDER_JOURNAL_MAX_TOTAL_SPOOL_MB", "").strip()
        if raw_total_spool_mb:
            try:
                total_spool_mb = max(2 * max_spool_mb, min(16384, int(raw_total_spool_mb)))
            except ValueError:
                logger.warning("mt5_feeder: invalid total spool budget; using legacy default")
        spool_env = os.getenv("MT5_FEEDER_JOURNAL_SPOOL_PATH", "").strip()
        if not spool_env:
            data_dir = os.getenv("MT5_FEEDER_DATA_DIR", "").strip()
            base_spool_dir = Path(data_dir) if data_dir else (Path.home() / ".mt5_feeder_spool")
            spool_env = str(base_spool_dir / "journal.jsonl")
        return cls(
            ws_url=ws_url,
            api_key=api_key,
            strip_suffixes=strip_suffixes,
            poll_ms=poll_ms,
            extra_symbols=extra_symbols,
            mt5_terminal_path=os.getenv("MT5_TERMINAL_PATH", "").strip(),
            mt5_login=mt5_login,
            mt5_password=os.getenv("MT5_PASSWORD", "").strip(),
            mt5_server=os.getenv("MT5_SERVER", "").strip(),
            select_all_broker_symbols=select_all,
            max_auto_symbols=max_auto,
            market_data_v2_enabled=v2_enabled,
            capture_mode=capture_mode,
            feed_id=os.getenv("MT5_FEEDER_FEED_ID", "main-exness").strip() or "main-exness",
            account_type=os.getenv("MT5_ACCOUNT_TYPE", "standard").strip() or "standard",
            implementation_version=os.getenv("MT5_FEEDER_VERSION", "v2-dev").strip() or "v2-dev",
            journal_spool_path=spool_env,
            batch_max_events=batch_max,
            history_deadline_sec=hist_deadline,
            bar_ipc_budget_per_cycle=bar_ipc_budget,
            use_ipc_owner_thread=use_ipc_thread,
            native_ipc_host=os.getenv("MT5_NATIVE_IPC_HOST", "127.0.0.1").strip() or "127.0.0.1",
            native_ipc_port=native_port,
            native_ipc_path=os.getenv("MT5_NATIVE_IPC_PATH", "/native-ipc").strip() or "/native-ipc",
            native_ipc_token=os.getenv("MT5_NATIVE_IPC_TOKEN", "").strip(),
            native_ipc_stale_sec=native_stale,
            native_ipc_failback_stable_sec=native_failback,
            native_shadow_log_path=os.getenv("MT5_NATIVE_SHADOW_LOG_PATH", "").strip(),
            unacked_retry_sec=unacked_retry,
            shadow_report_interval_sec=shadow_interval,
            shadow_warmup_sec=shadow_warmup,
            shadow_edge_guard_ms=shadow_edge_guard,
            active_poll_ms=active_poll_ms,
            active_lease_ttl_sec=active_lease_ttl,
            journal_fsync_policy=fsync_policy,
            journal_max_spool_bytes=max_spool_mb * 1024 * 1024,
            journal_max_total_spool_bytes=(total_spool_mb * 1024 * 1024 if total_spool_mb is not None else None),
        )


class MT5ReadOnlyAdapter:
    """Thin read-only wrapper around the MetaTrader5 Python library."""

    supports_tick_change_precheck: bool = True

    def __init__(self, config: FeederConfig) -> None:
        self._config = config
        self._mt5: Any = None
        self._tf_map: dict[str, int] = {}

    def connect(self) -> bool:
        import MetaTrader5 as mt5  # type: ignore[import-not-found]

        self._mt5 = mt5
        init_kwargs: dict[str, Any] = {}
        if self._config.mt5_terminal_path:
            init_kwargs["path"] = self._config.mt5_terminal_path
        if self._config.mt5_login is not None:
            init_kwargs["login"] = self._config.mt5_login
        if self._config.mt5_password:
            init_kwargs["password"] = self._config.mt5_password
        if self._config.mt5_server:
            init_kwargs["server"] = self._config.mt5_server

        ok = mt5.initialize(**init_kwargs) if init_kwargs else mt5.initialize()
        if not ok:
            logger.error("mt5_feeder: MT5 initialize() failed: %s", mt5.last_error())
            return False

        self._tf_map = {
            "M1": mt5.TIMEFRAME_M1,
            "M5": mt5.TIMEFRAME_M5,
            "M15": mt5.TIMEFRAME_M15,
            "M30": mt5.TIMEFRAME_M30,
            "H1": mt5.TIMEFRAME_H1,
            "H4": mt5.TIMEFRAME_H4,
            "D1": mt5.TIMEFRAME_D1,
        }
        return True

    def shutdown(self) -> None:
        if self._mt5 is not None:
            with contextlib.suppress(Exception):
                self._mt5.shutdown()

    def last_error(self) -> tuple[int, str]:
        if self._mt5 is None:
            return (-1, "mt5_not_initialized")
        err_fn = getattr(self._mt5, "last_error", None)
        if callable(err_fn):
            try:
                err = err_fn()
                if isinstance(err, tuple) and len(err) >= 2:
                    return (int(err[0]), str(err[1]))
            except Exception:  # noqa: BLE001
                return (-1, "last_error_failed")
        return (1, "Success")

    def list_available_symbol_infos(self) -> list[Any]:
        if self._mt5 is None:
            return []
        symbols = self._mt5.symbols_get()
        if not symbols:
            return []
        return list(symbols)

    def list_available_symbols(self) -> list[str]:
        symbols = self.list_available_symbol_infos()
        return [str(s.name) for s in symbols if getattr(s, "name", None)]

    def select_symbol(self, broker_symbol: str) -> bool:
        if self._mt5 is None:
            return False
        return bool(self._mt5.symbol_select(broker_symbol, True))

    def get_tick_raw(self, broker_symbol: str) -> dict[str, Any] | None:
        """Return exact raw broker tick fields without dropping zero/crossed/missing values."""
        if self._mt5 is None:
            return None
        tick = self._mt5.symbol_info_tick(broker_symbol)
        if tick is None:
            return None
        return extract_raw_tick_dict(tick)

    def get_tick(self, broker_symbol: str) -> dict[str, Any] | None:
        """Return validated V1 tick dict (strictly positive non-crossed quote with broker time_msc)."""
        raw = self.get_tick_raw(broker_symbol)
        if raw is None:
            return None
        try:
            bid = float(raw["bid"] if raw["bid"] is not None else 0.0)
            ask = float(raw["ask"] if raw["ask"] is not None else 0.0)
            last = float(raw["last_raw"] if raw["last_raw"] is not None else 0.0)
            vol_real = float(raw["volume_real"] if raw["volume_real"] is not None else 0.0)
            vol_int = int(raw["volume_integer"] if raw["volume_integer"] is not None else 0)
        except (TypeError, ValueError):
            return None
        if not (math.isfinite(bid) and math.isfinite(ask) and 0 < bid <= ask):
            return None
        if not (math.isfinite(last) and math.isfinite(vol_real)):
            return None
        time_msc = raw.get("time_msc")
        if not isinstance(time_msc, int) or time_msc <= 0:
            return None
        vol = vol_real if vol_real > 0 else float(vol_int)
        return {
            "bid": bid,
            "ask": ask,
            "last": last,
            "volume": vol,
            "volume_integer": vol_int,
            "volume_real": vol_real,
            "flags": raw.get("flags"),
            "time_msc": time_msc,
        }

    def copy_rates(
        self,
        broker_symbol: str,
        timeframe: str,
        limit: int = 500,
        before_ts: int | None = None,
    ) -> list[dict[str, Any]]:
        if self._mt5 is None:
            return []
        tf_code = self._tf_map.get(timeframe.upper())
        if tf_code is None:
            return []
        count = max(1, min(int(limit), RPC_MAX_BARS))
        if before_ts is not None and int(before_ts) > 0 and hasattr(self._mt5, "copy_rates_from"):
            date_from = datetime.fromtimestamp(int(before_ts) - 1, tz=UTC)
            rates = self._mt5.copy_rates_from(broker_symbol, tf_code, date_from, count)
        else:
            rates = self._mt5.copy_rates_from_pos(broker_symbol, tf_code, 0, count)
        if rates is None or len(rates) == 0:
            return []
        raw_bars: list[dict[str, Any]] = []
        for row in rates:
            t_sec = int(row["time"])
            if before_ts is not None and int(before_ts) > 0 and t_sec >= int(before_ts):
                continue
            dtype = getattr(row, "dtype", None)
            names = getattr(dtype, "names", None) if dtype is not None else None
            tick_vol = float(row["tick_volume"]) if (names and "tick_volume" in names) else 0.0
            raw_bars.append(
                {
                    "time_utc_ms": t_sec * 1000,
                    "open": float(row["open"]),
                    "high": float(row["high"]),
                    "low": float(row["low"]),
                    "close": float(row["close"]),
                    "volume": tick_vol,
                }
            )
        return sanitize_ohlcv_bars(raw_bars)

    def copy_rates_v2(
        self,
        broker_symbol: str,
        timeframe: str,
        limit: int = 2,
        before_ts: int | None = None,
    ) -> list[dict[str, Any]]:
        """Fetch authoritative MT5 CopyRates preserving honest tick_volume and nullable real_volume."""
        if self._mt5 is None:
            return []
        tf_code = self._tf_map.get(timeframe.upper())
        if tf_code is None:
            return []
        count = max(1, min(int(limit), RPC_MAX_BARS))
        if before_ts is not None and int(before_ts) > 0 and hasattr(self._mt5, "copy_rates_from"):
            date_from = datetime.fromtimestamp(int(before_ts) - 1, tz=UTC)
            rates = self._mt5.copy_rates_from(broker_symbol, tf_code, date_from, count)
        else:
            rates = self._mt5.copy_rates_from_pos(broker_symbol, tf_code, 0, count)
        if rates is None or len(rates) == 0:
            return []
        raw_bars: list[dict[str, Any]] = []
        for row in rates:
            t_sec = int(row["time"])
            if before_ts is not None and int(before_ts) > 0 and t_sec >= int(before_ts):
                continue
            dtype = getattr(row, "dtype", None)
            names = getattr(dtype, "names", None) if dtype is not None else None
            has_tv = (names and "tick_volume" in names) or (isinstance(row, dict) and "tick_volume" in row)
            has_rv = (names and "real_volume" in names) or (isinstance(row, dict) and "real_volume" in row)
            tick_vol = int(row["tick_volume"]) if has_tv else 0
            real_vol: float | None = None
            if has_rv and row["real_volume"] is not None:
                rv_f = float(row["real_volume"])
                if math.isfinite(rv_f) and rv_f >= 0.0:
                    real_vol = rv_f
            raw_bars.append(
                {
                    "open_time_utc_ms": t_sec * 1000,
                    "open": float(row["open"]),
                    "high": float(row["high"]),
                    "low": float(row["low"]),
                    "close": float(row["close"]),
                    "tick_volume": max(0, tick_vol),
                    "real_volume": real_vol,
                }
            )
        return sanitize_copy_rates_v2(raw_bars)

    def copy_ticks_range_raw(
        self,
        broker_symbol: str,
        date_from: datetime,
        date_to: datetime,
    ) -> list[dict[str, Any]] | None:
        """Fetch raw broker ticks in `[date_from, date_to]`, returning None on IPC failure."""
        if self._mt5 is None:
            return None
        rows = self._mt5.copy_ticks_range(broker_symbol, date_from, date_to, self._mt5.COPY_TICKS_ALL)
        if rows is None:
            return None
        return extract_raw_ticks_fast(rows)

    def copy_ticks_bounded(
        self,
        broker_symbol: str,
        *,
        limit: int = 300,
        deadline_sec: float | None = None,
        metrics: FeederMetrics | None = None,
    ) -> HistoryFetchResult:
        """Bounded backward search for the exact last `limit` valid ticks anchored to last broker tick."""
        if self._mt5 is None:
            return HistoryFetchResult(ticks=[], complete=False, error_code="IPC_UNAVAILABLE")
        d_sec = deadline_sec if deadline_sec is not None else self._config.history_deadline_sec
        return fetch_recent_ticks_bounded(
            get_latest_tick_fn=lambda: self.get_tick_raw(broker_symbol),
            copy_ticks_range_fn=lambda start_dt, end_dt: self._mt5.copy_ticks_range(
                broker_symbol, start_dt, end_dt, self._mt5.COPY_TICKS_ALL
            ),
            limit=limit,
            deadline_sec=d_sec,
            metrics=metrics,
        )

    def copy_ticks(self, broker_symbol: str, limit: int = 300) -> list[dict[str, Any]]:
        """V1-compatible wrapper returning recent broker ticks."""
        res = self.copy_ticks_bounded(broker_symbol, limit=limit)
        return res.ticks

    def market_book_add(self, broker_symbol: str) -> bool:
        if self._mt5 is None:
            return False
        return bool(self._mt5.market_book_add(broker_symbol))

    def market_book_release(self, broker_symbol: str) -> bool:
        if self._mt5 is None:
            return False
        return bool(self._mt5.market_book_release(broker_symbol))

    def get_dom_snapshot_raw(self, broker_symbol: str) -> dict[str, Any] | None:
        """Protocol V2 DOM snapshot preserving all transmitted levels, book_type, and null unknown L1 sizes."""
        if self._mt5 is None:
            return None
        now_ms = int(time.time() * 1000)
        book = self._mt5.market_book_get(broker_symbol)

        bids: list[dict[str, Any]] = []
        asks: list[dict[str, Any]] = []
        if book:
            for item in book:
                raw_price = getattr(item, "price", None)
                try:
                    price = float(raw_price) if raw_price is not None else math.nan
                except (TypeError, ValueError):
                    continue
                if not (math.isfinite(price) and price > 0):
                    continue
                raw_vol = (
                    getattr(item, "volume_dbl", None)
                    or getattr(item, "volume_real", None)
                    or getattr(item, "volume", None)
                )
                size: float | None
                if raw_vol is None:
                    size = None
                else:
                    try:
                        vf = float(raw_vol)
                        size = max(0.0, vf) if math.isfinite(vf) else None
                    except (TypeError, ValueError):
                        size = None
                btype_code = int(getattr(item, "type", 0) or 0)
                btype = BOOK_TYPE_MAP.get(btype_code, "unknown")
                if btype_code in (2, 4):
                    bids.append({"price": price, "size": size, "book_type": btype})
                elif btype_code in (1, 3):
                    asks.append({"price": price, "size": size, "book_type": btype})

        if bids or asks:
            bids.sort(key=lambda x: x["price"], reverse=True)
            asks.sort(key=lambda x: x["price"])
            depth_mode = "L2" if (len(bids) > 1 or len(asks) > 1) else "L1"
            qflags: list[str] = []
            if not bids or not asks:
                qflags.append("one_sided_book")
            if any(lvl["size"] is None for lvl in (*bids, *asks)):
                qflags.append("size_unavailable")
            return {
                "depth_mode": depth_mode,
                "bids": bids[:20],
                "asks": asks[:20],
                "best_bid": bids[0]["price"] if bids else None,
                "best_ask": asks[0]["price"] if asks else None,
                "complete_snapshot": True,
                "capture_time_utc_ms": now_ms,
                "source_time_ms_raw": None,
                "source_time_utc_ms": None,
                "quality_flags": qflags,
            }

        # Honest L1 quote-only fallback: unknown resting size is explicitly None (null), never tick volume!
        tick = self.get_tick(broker_symbol)
        if not tick:
            return None
        best_bid = float(tick["bid"])
        best_ask = float(tick["ask"])
        return {
            "depth_mode": "L1",
            "bids": [{"price": best_bid, "size": None, "book_type": "l1_quote"}],
            "asks": [{"price": best_ask, "size": None, "book_type": "l1_quote"}],
            "best_bid": best_bid,
            "best_ask": best_ask,
            "complete_snapshot": True,
            "capture_time_utc_ms": now_ms,
            "source_time_ms_raw": int(tick["time_msc"]),
            "source_time_utc_ms": int(tick["time_msc"]),
            "quality_flags": ["size_unavailable"],
        }

    def get_dom_snapshot(self, broker_symbol: str) -> dict[str, Any] | None:
        """V1-compatible DOM snapshot: real L2 depth or honest L1 quote-only (zero size, never fake tick vol)."""
        raw = self.get_dom_snapshot_raw(broker_symbol)
        if raw is None:
            return None
        bids_v1 = [[lvl["price"], float(lvl["size"] or 0.0)] for lvl in raw["bids"][:10]]
        asks_v1 = [[lvl["price"], float(lvl["size"] or 0.0)] for lvl in raw["asks"][:10]]
        best_bid = raw["best_bid"]
        best_ask = raw["best_ask"]
        spread = (
            (best_ask - best_bid)
            if (best_bid is not None and best_ask is not None and best_ask >= best_bid)
            else 0.0
        )
        ts_ms = raw["source_time_ms_raw"] or raw["capture_time_utc_ms"]
        return {
            "depth_mode": raw["depth_mode"],
            "bids": bids_v1,
            "asks": asks_v1,
            "best_bid": best_bid if best_bid is not None else 0.0,
            "best_ask": best_ask if best_ask is not None else 0.0,
            "spread": spread,
            "ts_ms": int(ts_ms),
            "size_available": "size_unavailable" not in raw["quality_flags"],
        }


def _is_connection_error(exc: BaseException) -> bool:
    """True for socket/websocket-level failures (incl. websockets ConnectionClosed, close code 1012)."""
    if isinstance(exc, (ConnectionError, OSError, EOFError)):
        return True
    return any(c.__name__ in {"ConnectionClosed", "ConnectionClosedError", "ConnectionClosedOK"} for c in type(exc).__mro__)


class MT5MarketFeeder:
    """Persistent WebSocket client streaming live MT5 ticks & handling bidirectional RPC requests."""

    def __init__(self, config: FeederConfig, adapter: Any) -> None:
        self.config = config
        self.adapter = adapter
        self.stream_epoch: str = str(uuid.uuid4())
        self.symbol_map: dict[str, str] = {}
        self.catalog: InstrumentCatalog = InstrumentCatalog(
            provider_id=PROVIDER_ID,
            server_id=config.mt5_server or "default",
            account_type=config.account_type,
            revision=0,
        )
        self.metrics = FeederMetrics()
        self.journal = OrderedJournal(
            feed_id=config.feed_id,
            stream_epoch=self.stream_epoch,
            max_events_per_instrument=config.journal_max_per_instrument,
            spool_path=config.journal_spool_path or None,
            fsync_policy=config.journal_fsync_policy,
            max_spool_bytes=config.journal_max_spool_bytes,
            max_total_spool_bytes=config.journal_max_total_spool_bytes,
        )
        recovered_cnt = self.journal.recover_from_spool(adopt_checkpoint_epoch=True)
        self.stream_epoch = self.journal.stream_epoch
        if recovered_cnt > 0:
            self.journal.reset_live_cursors()
            self.metrics.inc("spool_recovered_events", recovered_cnt)
        self.cursor_engine = TickCursorEngine(metrics=self.metrics)
        self.active_scheduler = ActiveInstrumentScheduler(target_interval_ms=config.active_poll_ms)
        self.scheduler = AdaptiveSymbolScheduler()
        self.bar_tracker = AuthoritativeBarTracker(
            max_ipc_calls_per_cycle=config.bar_ipc_budget_per_cycle,
        )
        self.ipc_owner: MT5IpcOwner | None = (
            MT5IpcOwner(
                adapter,
                metrics=self.metrics,
                on_recovered=self._on_ipc_recovered,
            )
            if config.use_ipc_owner_thread
            else None
        )

        self._last_tick_sig: dict[str, tuple[Any, ...]] = {}
        self._last_active_tick_sig: dict[str, tuple[Any, ...]] = {}
        self._last_dom_sig: dict[str, tuple[Any, ...]] = {}
        self._dom_symbols: set[str] = set()  # canonical symbols (V1) or broker_symbols
        self._dom_broker_symbols: set[str] = set()  # exact broker symbols subscribed via market_book_add
        self._dom_seq: dict[str, int] = {}
        # Explicit ACTIVE priority subscriptions with TTL leases (independent of DOM!)
        self._active_subscriptions: dict[str, float] = {}  # instrument_id or canonical -> expiry_mono
        self._last_native_active_sync: frozenset[str] = frozenset()
        self._stop_event = asyncio.Event()
        self._urgent_flush_event = asyncio.Event()

        # Local Native MQL5 WebSocket IPC Bridge (enabled ONLY in 'native' or 'native_shadow' modes)
        self.source_controller: ActiveSourceController | None = None
        self.native_bridge: NativeIpcBridge | None = None
        self.shadow_comparator: LiveShadowComparator | None = None
        self.shadow_reporter: ShadowParityReporter | None = None
        self._last_shadow_report_mono: float = time.monotonic()
        self._native_outbound_queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=4096)
        self._pending_native_dom: dict[str, dict[str, Any]] = {}
        # Idempotency ledger of durably committed ORIGINAL Native seqs (before Journal renumbering)
        self._native_seq_ledger = NativeSeqLedger()
        self._native_inst_locks: dict[str, asyncio.Lock] = {}
        self._pending_native_gaps: deque[dict[str, Any]] = deque(maxlen=1024)
        # Serializes native control-frame flushes: the streamer (poll_once_v2) and the urgent flusher both
        # flush; unserialized peek->await send->popleft raced (IndexError: pop from an empty deque,
        # duplicate or lost gap frames) and killed the whole connection task group.
        self._native_flush_lock = asyncio.Lock()
        self._live_flush_lock = asyncio.Lock()
        self._replay_flush_lock = asyncio.Lock()
        self._live_bg_rr_idx: int = 0
        self._pending_native_catalog: dict[str, Any] | None = None
        self._inflight_sent: dict[str, tuple[int, float]] = {}
        # Replay lane exponential backoff & idempotent unrecoverable-gap notification state
        self._replay_backoff: dict[str, tuple[int, float]] = {}  # inst_id -> (attempts, next_retry_mono)
        self._unacked_gap_notified: dict[str, tuple[int, int, float]] = {}  # inst_id -> (from_s, to_s, last_mono)
        self._replay_rr_idx: int = 0
        self._bg_tasks: set[asyncio.Task[Any]] = set()
        self._rpc_max_concurrent: int = 8
        self._last_proc_cpu_sec: float = time.process_time()
        self._last_proc_cpu_mono: float = time.monotonic()
        self._last_proc_cpu_pct: float = 0.0
        if config.is_native_bridge_enabled:
            self.source_controller = ActiveSourceController(
                mode=config.capture_mode,
                base_epoch=self.stream_epoch,
                stale_sec=config.native_ipc_stale_sec,
                failback_stable_sec=config.native_ipc_failback_stable_sec,
            )
            self.metrics.set_gauge("active_capture_source", self.source_controller.active_source)
            if config.capture_mode == "native_shadow":
                self.shadow_comparator = LiveShadowComparator()
                self.shadow_reporter = ShadowParityReporter(
                    self.shadow_comparator,
                    warmup_sec=config.shadow_warmup_sec,
                    edge_guard_ms=config.shadow_edge_guard_ms,
                )
            self.native_bridge = NativeIpcBridge(
                NativeBridgeConfig(
                    host=config.native_ipc_host,
                    port=config.native_ipc_port,
                    path=config.native_ipc_path,
                    auth_token=config.native_ipc_token,
                    stale_sec=config.native_ipc_stale_sec,
                    failback_stable_sec=config.native_ipc_failback_stable_sec,
                    shadow_log_path=config.native_shadow_log_path,
                ),
                on_frame=self._on_native_frame,
            )

    def _purge_stale_native_queues(self, *, clear_all: bool) -> int:
        """Discard stale old-epoch frames from native outbound buffers on source/epoch switch."""
        dropped = 0
        kept: list[dict[str, Any]] = []
        while True:
            try:
                item = self._native_outbound_queue.get_nowait()
            except asyncio.QueueEmpty:
                break
            if not clear_all and item.get("stream_epoch") == self.stream_epoch:
                kept.append(item)
            else:
                dropped += 1
        for item in kept:
            with contextlib.suppress(asyncio.QueueFull):
                self._native_outbound_queue.put_nowait(item)

        if clear_all:
            dropped += len(self._pending_native_dom)
            self._pending_native_dom.clear()
            dropped += len(self._pending_native_gaps)
            self._pending_native_gaps.clear()
            if self._pending_native_catalog is not None:
                dropped += 1
                self._pending_native_catalog = None
        else:
            stale_dom = [k for k, v in self._pending_native_dom.items() if v.get("stream_epoch") != self.stream_epoch]
            for k in stale_dom:
                self._pending_native_dom.pop(k, None)
                dropped += 1
            if (
                self._pending_native_catalog is not None
                and self._pending_native_catalog.get("stream_epoch") != self.stream_epoch
            ):
                self._pending_native_catalog = None
                dropped += 1
            if self._pending_native_gaps:
                fresh_gaps = [g for g in self._pending_native_gaps if g.get("stream_epoch") == self.stream_epoch]
                dropped += len(self._pending_native_gaps) - len(fresh_gaps)
                self._pending_native_gaps.clear()
                self._pending_native_gaps.extend(fresh_gaps)
        return dropped

    def _sync_native_source_state(self, *, now_mono: float | None = None) -> str | None:
        """Evaluate Native MQ5 <-> Python Capture failover/failback and sync stream_epoch."""
        if self.source_controller is None or self.native_bridge is None:
            return None
        transition = self.source_controller.evaluate_transition(
            native_connected=self.native_bridge.connected,
            native_last_activity_mono=self.native_bridge.last_activity_mono,
            native_connected_since_mono=self.native_bridge.handshake_completed_since_mono,
            native_handshake_ready=self.native_bridge.handshake_ready,
            cursor_engine=self.cursor_engine,
            now_mono=now_mono,
        )
        if transition is not None:
            self.stream_epoch = self.source_controller.current_epoch
            self.journal.rotate_epoch(self.stream_epoch)
            self._inflight_sent.clear()
            self._replay_backoff.clear()
            self._unacked_gap_notified.clear()
            # Purge stale old-epoch native outbound frames so old-epoch frames never leak across transitions
            self._purge_stale_native_queues(clear_all=(transition == "failover_to_python"))
            self.metrics.set_gauge("active_capture_source", self.source_controller.active_source)
        return transition

    async def _on_native_frame(self, frame: dict[str, Any]) -> bool:
        """Handle a validated Protocol V2 frame received from HuseynovlarFeedAdapter.mq5 over 127.0.0.1.

        Returns True once the frame has been durably accepted (for tick_batch, appended to OrderedJournal),
        so NativeIpcBridge only sends Native IPC ACK after durable acceptance.
        """
        if self.config.capture_mode == "native_shadow":
            if self.shadow_reporter is not None:
                if frame.get("type") == "catalog_snapshot":
                    self.shadow_reporter.mark_native_ready()
                self.shadow_reporter.record_native_frame(frame)
            elif self.shadow_comparator is not None:
                self.shadow_comparator.record_native_frame(frame)
            if frame.get("type") == "heartbeat" and isinstance(frame.get("metrics"), dict):
                self.metrics.set_gauge("native_metrics", dict(frame["metrics"]))
            return True

        if self.config.capture_mode != "native" or self.source_controller is None:
            return False

        self._sync_native_source_state()
        if self.source_controller.active_source != "native":
            return False

        msg_type = frame.get("type")
        if msg_type == "tick_batch":
            if not self.journal.can_accept_durable():
                # Disk spool or writer queue is under backpressure; withhold Native IPC ACK
                # BEFORE mutating watermarks or allocating seqs so MQ5 retries cleanly.
                self.metrics.inc("queue_overloaded_count")
                return False
            inst_id = str(frame["instrument_id"])
            native_epoch = str(frame.get("stream_epoch") or "")
            ledger_key = (native_epoch, inst_id)
            inst_lock = self._native_inst_locks.get(inst_id)
            if inst_lock is None:
                inst_lock = self._native_inst_locks[inst_id] = asyncio.Lock()
            # Serialize snapshot -> filter -> durable commit -> ledger/watermark publish per instrument so a
            # retransmitted original can never race its own earlier attempt (dedup / watermark / epoch change).
            async with inst_lock:
                # Re-check under lock: source/epoch may have switched while waiting.
                if self.source_controller.active_source != "native":
                    return False
                fresh = self._native_seq_ledger.filter_new(ledger_key, list(frame["events"]))
                if not fresh:
                    # Every seq already durably committed earlier: safe (and required) to ACK, no republish.
                    self.metrics.inc("native_duplicate_frames")
                    return True
                wm_snap = self.source_controller.snapshot_watermark(inst_id)
                filtered = self.source_controller.filter_native_events(inst_id, fresh)
                if not filtered:
                    self._native_seq_ledger.commit(ledger_key, fresh)
                    return True
                cap_ms = int(time.time() * 1000)
                is_replay_frame = bool(
                    frame.get("is_recovery") or frame.get("is_retransmit") or frame.get("is_replay")
                )
                # Strip native-local seq so OrderedJournal allocates contiguous monotonic seq atomically.
                # Durable group-commit fsync runs outside the event loop before Native IPC ACK is permitted.
                staged = [{k: v for k, v in ev.items() if k != "seq"} for ev in filtered]
                seqs = await self.journal.append_batch_durable_async(
                    inst_id,
                    staged,
                    now_utc_ms=cap_ms,
                    is_replay=is_replay_frame,
                )
                if not seqs:
                    # Durable persistence failed (EIO / ENOSPC): roll back watermark; ledger untouched so the
                    # MQ5 retransmission of the same original seq is processed (never misclassified duplicate).
                    self.source_controller.restore_watermark(inst_id, wm_snap)
                    self.metrics.inc("queue_overloaded_count")
                    return False
                # Atomic publish of dedup state strictly AFTER successful fsync.
                self._native_seq_ledger.commit(ledger_key, fresh)
                self.source_controller.record_published_seq(inst_id, seqs[-1])
            self.metrics.inc("events_captured", len(seqs))
            self.metrics.inc("events_durable", len(seqs))
            self.metrics.mark_symbol_received(inst_id)
            # Keep AuthoritativeBarTracker aware of ticking instruments in Native Mode
            self.bar_tracker.note_tick_activity(inst_id)
            self._urgent_flush_event.set()
            return True
        elif msg_type == "dom_snapshot":
            inst_id = str(frame.get("instrument_id") or "")
            if inst_id:
                self._pending_native_dom[inst_id] = {
                    **frame,
                    "feed_id": self.config.feed_id,
                    "stream_epoch": self.stream_epoch,
                }
                self._urgent_flush_event.set()
        elif msg_type == "catalog_snapshot":
            self._pending_native_catalog = {
                **frame,
                "feed_id": self.config.feed_id,
                "stream_epoch": self.stream_epoch,
            }
        elif msg_type == "gap":
            if len(self._pending_native_gaps) >= (self._pending_native_gaps.maxlen or 1024):
                self.metrics.inc("queue_overloaded_count")
            self._pending_native_gaps.append(
                {**frame, "feed_id": self.config.feed_id, "stream_epoch": self.stream_epoch}
            )
        elif msg_type == "heartbeat" and isinstance(frame.get("metrics"), dict):
            self.metrics.set_gauge("native_metrics", dict(frame["metrics"]))
        return True

    def maybe_emit_shadow_report(
        self,
        *,
        now_mono: float | None = None,
        now_utc_ms: int | None = None,
        force: bool = False,
    ) -> dict[str, Any] | None:
        """Periodically build and log a bounded structured Shadow Parity Report to stdout."""
        if self.shadow_reporter is None:
            return None
        mono = now_mono if now_mono is not None else time.monotonic()
        if not force and (mono - self._last_shadow_report_mono) < self.config.shadow_report_interval_sec:
            return None
        self._last_shadow_report_mono = mono
        rejected = self.native_bridge.frames_rejected if self.native_bridge is not None else 0
        hb_metrics = self.native_bridge.last_heartbeat_metrics if self.native_bridge is not None else {}
        report = self.shadow_reporter.build_structured_report(
            rejected_frames=rejected,
            native_heartbeat_metrics=hb_metrics,
            now_utc_ms=now_utc_ms,
            advance_interval=True,
        )
        logger.info("SHADOW_PARITY_REPORT %s", json.dumps(report, allow_nan=False, separators=(",", ":")))
        return report

    def _on_ipc_recovered(self) -> None:
        """Re-select catalog symbols and active DOM subscriptions ONCE after controlled IPC recovery."""
        for broker_sym in list(self.catalog.by_broker_symbol.keys()):
            with contextlib.suppress(Exception):
                self.adapter.select_symbol(broker_sym)
        for broker_sym in list(self._dom_broker_symbols):
            with contextlib.suppress(Exception):
                self.adapter.market_book_add(broker_sym)
        self._last_tick_sig.clear()
        self._last_active_tick_sig.clear()
        self._last_dom_sig.clear()
        self.bar_tracker.mark_reconnect()

    def _list_raw_symbol_items(self) -> list[Any]:
        fn = getattr(self.adapter, "list_available_symbol_infos", None)
        if callable(fn):
            infos = fn()
            if infos:
                return list(infos)
        return list(self.adapter.list_available_symbols())

    def init_symbols(self) -> dict[str, str]:
        """Auto-detect and select target + all available broker symbols in MT5 MarketWatch.

        Populates both `self.catalog` (preserving all raw broker symbols and collision report)
        and `self.symbol_map` (deterministic V1 canonical -> broker_symbol alias map).
        """
        raw_items = self._list_raw_symbol_items()
        available: list[str] = []
        for item in raw_items:
            if isinstance(item, str):
                if item.strip():
                    available.append(item.strip())
            else:
                name = getattr(item, "name", None) or (item.get("name") if isinstance(item, dict) else None)
                if name and str(name).strip():
                    available.append(str(name).strip())

        resolved = resolve_broker_symbols(
            available,
            targets=self.config.target_symbols,
            strip_suffixes=self.config.strip_suffixes,
            extra_symbols=self.config.extra_symbols,
        )
        selected: dict[str, str] = {}
        selected_broker_syms: set[str] = set()
        subscription_failures: list[str] = []

        for canon, broker_sym in resolved.items():
            if self.adapter.select_symbol(broker_sym):
                selected[canon] = broker_sym
                selected_broker_syms.add(broker_sym)
            else:
                subscription_failures.append(broker_sym)

        if self.config.select_all_broker_symbols:
            for broker_sym in available:
                if broker_sym in selected_broker_syms:
                    continue
                if len(selected_broker_syms) >= self.config.max_auto_symbols:
                    break
                if self.adapter.select_symbol(broker_sym):
                    selected_broker_syms.add(broker_sym)
                    canon = normalize_broker_symbol(broker_sym, strip_suffixes=self.config.strip_suffixes)
                    if canon and canon not in selected:
                        selected[canon] = broker_sym
                else:
                    subscription_failures.append(broker_sym)

        prev_catalog = self.catalog if self.catalog.revision > 0 else None
        new_rev = (self.catalog.revision + 1) if prev_catalog is not None else 1
        self.catalog = InstrumentCatalog.build(
            raw_items,
            provider_id=PROVIDER_ID,
            server_id=self.config.mt5_server or "default",
            account_type=self.config.account_type,
            strip_suffixes=self.config.strip_suffixes,
            selected_symbols=selected_broker_syms,
            subscription_failures=subscription_failures,
            revision=new_rev,
            previous=prev_catalog,
        )
        self.symbol_map = selected

        self.metrics.set_gauge("catalog_raw_count", self.catalog.raw_count)
        self.metrics.set_gauge("catalog_selected_count", self.catalog.selected_count)
        self.metrics.set_gauge("catalog_collision_count", self.catalog.collision_count)
        self.metrics.set_gauge("catalog_subscription_failed_count", len(self.catalog.subscription_failures))
        self.metrics.set_gauge("ipc_state", "CONNECTED")

        logger.info(
            "mt5_feeder: raw=%d selected=%d collisions=%d failed=%d (%s)",
            self.catalog.raw_count,
            self.catalog.selected_count,
            self.catalog.collision_count,
            len(self.catalog.subscription_failures),
            ", ".join(f"{c}->{b}" for c, b in sorted(selected.items())[:12]),
        )
        return selected

    def resolve_broker_symbol(self, canonical_or_raw: str) -> tuple[str, str | None]:
        raw = str(canonical_or_raw or "").strip()
        # Direct raw broker symbol match in catalog
        rec = self.catalog.get_by_broker_symbol(raw)
        if rec is not None:
            return rec.canonical_symbol, rec.broker_symbol
        canon = normalize_broker_symbol(raw, strip_suffixes=self.config.strip_suffixes)
        if canon in self.symbol_map:
            return canon, self.symbol_map[canon]
        # Try on-the-fly resolution if a symbol wasn't in the initial catalog
        available = self.adapter.list_available_symbols()
        found = resolve_broker_symbols(available, targets=(canon,), strip_suffixes=self.config.strip_suffixes)
        broker_sym = found.get(canon)
        if broker_sym and self.adapter.select_symbol(broker_sym):
            self.symbol_map[canon] = broker_sym
            return canon, broker_sym
        return canon, None

    async def _run_ipc_active(self, fn: Any) -> Any:
        if self.ipc_owner is not None:
            return await self.ipc_owner.submit_active_live(fn)
        return fn()

    async def _run_ipc_dom(self, fn: Any) -> Any:
        if self.ipc_owner is not None:
            return await self.ipc_owner.submit_dom(fn)
        return fn()

    async def _run_ipc_live(self, fn: Any) -> Any:
        if self.ipc_owner is not None:
            return await self.ipc_owner.submit_live(fn)
        return fn()

    async def _run_ipc_history(self, fn: Any, *, deadline_sec: float | None = None) -> Any:
        d = deadline_sec if deadline_sec is not None else self.config.history_deadline_sec
        if self.ipc_owner is not None:
            return await self.ipc_owner.submit_history(fn, deadline_sec=d)
        return fn()

    def _resolve_active_key(self, symbol_or_id: str) -> str:
        raw = str(symbol_or_id or "").strip()
        if not raw:
            return ""
        if raw in self.catalog.entries:
            return raw
        if raw.count(":") >= 2:
            return raw
        rec = self.catalog.get_by_broker_symbol(raw)
        if rec is not None:
            return rec.instrument_id
        canon = normalize_broker_symbol(raw, strip_suffixes=self.config.strip_suffixes) or raw.upper()
        for entry in self.catalog.entries.values():
            if entry.canonical_symbol == canon or entry.broker_symbol.upper() == raw.upper():
                return entry.instrument_id
        return canon

    def set_active_subscription(
        self,
        symbol_or_id: str,
        *,
        ttl_sec: float | None = None,
        now_mono: float | None = None,
    ) -> str:
        key = self._resolve_active_key(symbol_or_id)
        if not key:
            return ""
        now = now_mono if now_mono is not None else time.monotonic()
        ttl = max(10.0, float(ttl_sec if ttl_sec is not None else self.config.active_lease_ttl_sec))
        self._active_subscriptions[key] = now + ttl
        rec = self.catalog.entries.get(key)
        if rec is not None:
            self.bar_tracker.mark_active(rec.instrument_id)
        return key

    def remove_active_subscription(self, symbol_or_id: str) -> None:
        raw = str(symbol_or_id or "").strip()
        if not raw:
            return
        key = self._resolve_active_key(raw)
        self._active_subscriptions.pop(raw, None)
        self._active_subscriptions.pop(key, None)
        canon = normalize_broker_symbol(raw, strip_suffixes=self.config.strip_suffixes) or raw.upper()
        self._active_subscriptions.pop(canon, None)
        rec = self.catalog.entries.get(key)
        if rec is not None and rec.broker_symbol not in self._dom_broker_symbols:
            self.bar_tracker.unmark_active(rec.instrument_id)

    def sync_active_subscriptions(
        self,
        items: list[Any],
        *,
        ttl_sec: float | None = None,
        now_mono: float | None = None,
    ) -> set[str]:
        now = now_mono if now_mono is not None else time.monotonic()
        ttl = max(10.0, float(ttl_sec if ttl_sec is not None else self.config.active_lease_ttl_sec))
        new_map: dict[str, float] = {}
        for item in items:
            if isinstance(item, dict):
                prov = str(item.get("provider_id") or item.get("provider") or "").strip().lower()
                if prov and prov not in (PROVIDER_ID, "mt5", "mt5_exness", ""):
                    continue
                target = str(item.get("instrument_id") or item.get("symbol") or "").strip()
                item_ttl = item.get("ttl_sec")
                eff_ttl = max(10.0, float(item_ttl)) if isinstance(item_ttl, (int, float)) else ttl
            else:
                target = str(item or "").strip()
                eff_ttl = ttl
            key = self._resolve_active_key(target)
            if key:
                new_map[key] = now + eff_ttl
        self._active_subscriptions = new_map
        return set(new_map.keys())

    def _effective_active_instrument_ids(
        self,
        records: list[Any],
        *,
        now_mono: float | None = None,
    ) -> set[str]:
        now = now_mono if now_mono is not None else time.monotonic()
        # Prune expired TTL leases
        expired = [k for k, exp in self._active_subscriptions.items() if exp <= now]
        for k in expired:
            self._active_subscriptions.pop(k, None)

        active_ids: set[str] = set()
        for rec in records:
            if (
                rec.instrument_id in self._active_subscriptions
                or rec.canonical_symbol in self._active_subscriptions
                or rec.broker_symbol in self._active_subscriptions
                or rec.broker_symbol in self._dom_broker_symbols
                or rec.canonical_symbol in self._dom_symbols
            ):
                active_ids.add(rec.instrument_id)
        self.active_scheduler.sync_active(active_ids, now_mono=now)
        self.metrics.prune_active_instruments(active_ids)
        if self.ipc_owner is not None:
            self.ipc_owner.set_next_active_deadline(self.active_scheduler.next_deadline_mono())

        # Forward dynamic active list to Native MQL5 adapter if connected
        frozen = frozenset(active_ids)
        if (
            self.native_bridge is not None
            and self.native_bridge.handshake_ready
            and frozen != self._last_native_active_sync
        ):
            self._last_native_active_sync = frozen
            broker_syms = sorted(
                rec.broker_symbol for rec in records if rec.instrument_id in active_ids
            )
            with contextlib.suppress(RuntimeError):
                t = asyncio.get_running_loop().create_task(
                    self.native_bridge.send_control(
                        {
                            "type": "active_subscriptions_sync",
                            "instrument_ids": sorted(active_ids),
                            "broker_symbols": broker_syms,
                        }
                    )
                )
                self._bg_tasks.add(t)
                t.add_done_callback(self._bg_tasks.discard)
        return active_ids

    def _subscribe_dom_idempotent(self, canon: str, broker_sym: str) -> bool:
        """Idempotently subscribe to DOM for `broker_sym`. Calls market_book_add at most once."""
        rec = self.catalog.get_by_broker_symbol(broker_sym)
        if rec is not None:
            self.bar_tracker.mark_active(rec.instrument_id)
        if broker_sym in self._dom_broker_symbols:
            self._dom_symbols.add(canon)
            self._last_dom_sig.pop(canon, None)
            self._last_dom_sig.pop(broker_sym, None)
            self._last_tick_sig.pop(canon, None)
            return True
        ok = bool(self.adapter.market_book_add(broker_sym))
        if ok:
            self._dom_broker_symbols.add(broker_sym)
            self._dom_symbols.add(canon)
            self._last_dom_sig.pop(canon, None)
            self._last_dom_sig.pop(broker_sym, None)
            self._last_tick_sig.pop(canon, None)
        return ok

    def _unsubscribe_dom_idempotent(self, canon: str, broker_sym: str | None) -> bool:
        """Idempotently release DOM for `broker_sym`. Calls market_book_release at most once."""
        self._dom_symbols.discard(canon)
        self._last_dom_sig.pop(canon, None)
        if broker_sym:
            rec = self.catalog.get_by_broker_symbol(broker_sym)
            if rec is not None and rec.instrument_id not in self._active_subscriptions:
                self.bar_tracker.unmark_active(rec.instrument_id)
        if broker_sym and broker_sym in self._dom_broker_symbols:
            self._dom_broker_symbols.discard(broker_sym)
            self._last_dom_sig.pop(broker_sym, None)
            return bool(self.adapter.market_book_release(broker_sym))
        return False

    async def handle_command(self, msg: dict[str, Any], send_fn: Any) -> None:
        """Process a bidirectional command from the terminal backend (V1 + V2 compatible)."""
        msg_type = str(msg.get("type") or "").strip().lower()

        # Explicit ACTIVE instrument priority subscriptions (independent of DOM)
        if msg_type == "subscribe_active":
            prov = str(msg.get("provider_id") or msg.get("provider") or "").strip().lower()
            if prov and prov not in (PROVIDER_ID, "mt5", "mt5_exness"):
                return
            target = str(msg.get("instrument_id") or msg.get("symbol") or "").strip()
            ttl = msg.get("ttl_sec")
            self.set_active_subscription(
                target,
                ttl_sec=float(ttl) if isinstance(ttl, (int, float)) else None,
            )
            return

        if msg_type == "unsubscribe_active":
            target = str(msg.get("instrument_id") or msg.get("symbol") or "").strip()
            self.remove_active_subscription(target)
            return

        if msg_type == "active_subscriptions_sync":
            raw_items = msg.get("subscriptions")
            if not isinstance(raw_items, list):
                raw_items = msg.get("symbols") or msg.get("instrument_ids") or []
            if isinstance(raw_items, list):
                ttl = msg.get("ttl_sec")
                self.sync_active_subscriptions(
                    raw_items,
                    ttl_sec=float(ttl) if isinstance(ttl, (int, float)) else None,
                )
            return

        # Protocol V2 control messages: hello_ack, ack, resume, rpc_request
        if msg_type == "hello_ack":
            if msg.get("stream_epoch") == self.stream_epoch:
                acked_map = msg.get("durable_acked_seq")
                if isinstance(acked_map, dict):
                    for inst_id, seq_val in acked_map.items():
                        if isinstance(inst_id, str) and isinstance(seq_val, int) and seq_val > 0:
                            self.journal.ack(inst_id, seq_val)
                            self._replay_backoff.pop(inst_id, None)
                            self._unacked_gap_notified.pop(inst_id, None)
            return

        if msg_type == "ack":
            try:
                ack_msg = validate_ack(msg)
            except ProtocolValidationError:
                return
            if ack_msg["stream_epoch"] == self.stream_epoch:
                inst_id = ack_msg["instrument_id"]
                prev_resolved = self.journal.resolved_seq(inst_id)
                resolved = self.journal.ack(
                    inst_id,
                    ack_msg["highest_contiguous_durable_seq"],
                    highest_delivered_seq=ack_msg.get("highest_delivered_seq"),
                    highest_resolved_seq=ack_msg.get("highest_resolved_seq"),
                )
                if resolved > prev_resolved:
                    self._replay_backoff.pop(inst_id, None)
                    prev_gap = self._unacked_gap_notified.get(inst_id)
                    if prev_gap is not None and resolved >= prev_gap[1]:
                        self._unacked_gap_notified.pop(inst_id, None)
                prev_inflight = self._inflight_sent.get(inst_id)
                if prev_inflight is not None and resolved >= prev_inflight[0]:
                    self._inflight_sent.pop(inst_id, None)
            return

        if msg_type == "resume":
            try:
                resume_msg = validate_resume(msg)
            except ProtocolValidationError:
                return
            for cur in resume_msg["cursors"]:
                inst_id = cur["instrument_id"]
                after_seq = cur["after_seq"]
                events, expired = self.journal.replay_from(inst_id, after_seq, max_items=self.config.batch_max_events)
                if expired:
                    to_seq = events[0]["seq"] - 1 if events else self.journal.latest_seq(inst_id)
                    if to_seq >= after_seq + 1:
                        self.journal.mark_unrecoverable_gap_declared(inst_id, after_seq + 1, to_seq)
                        await send_fn(
                            build_gap(
                                feed_id=self.config.feed_id,
                                stream_epoch=self.stream_epoch,
                                instrument_id=inst_id,
                                from_seq=after_seq + 1,
                                to_seq=to_seq,
                                reason="REPLAY_EXPIRED",
                                recoverable=False,
                                evidence={"verified_disk_spool": True},
                            )
                        )
                if events:
                    rec = self.catalog.entries.get(inst_id)
                    broker_sym = rec.broker_symbol if rec else inst_id.rsplit(":", 1)[-1]
                    await send_fn(
                        build_tick_batch(
                            feed_id=self.config.feed_id,
                            stream_epoch=self.stream_epoch,
                            instrument_id=inst_id,
                            provider_id=PROVIDER_ID,
                            broker_symbol=broker_sym,
                            events=events,
                            is_replay=True,
                        )
                    )
            return

        if msg_type == "rpc_request":
            await self._handle_rpc_request_v2(msg, send_fn)
            return

        # V1 commands (preserved 100% for backward compatibility)
        if msg_type == "get_quotes":
            req_id = str(msg.get("req_id") or "")
            raw_syms = msg.get("symbols") or []
            quotes: dict[str, dict[str, Any]] = {}
            if isinstance(raw_syms, list):
                for raw_sym in raw_syms[:RPC_MAX_QUOTES]:
                    canon, broker_sym = self.resolve_broker_symbol(str(raw_sym))
                    if not broker_sym:
                        continue
                    tick = await self._run_ipc_live(lambda b=broker_sym: self.adapter.get_tick(b))
                    if tick is None:
                        continue
                    bid = float(tick["bid"])
                    ask = float(tick["ask"])
                    quotes[canon] = {
                        "symbol": canon,
                        "broker_symbol": broker_sym,
                        "bid": bid,
                        "ask": ask,
                        "price": (bid + ask) / 2.0,
                        "last": float(tick["last"]),
                        "volume": float(tick["volume"]),
                        "time_msc": int(tick["time_msc"]),
                    }
            await send_fn(
                {
                    "type": "quotes_response",
                    "req_id": req_id,
                    "quotes": quotes,
                    "provider": PROVIDER_ID,
                    "instrument_type": INSTRUMENT_TYPE,
                }
            )
            return
        if msg_type == "get_bars":
            req_id = str(msg.get("req_id") or "")
            raw_sym = str(msg.get("symbol") or "")
            timeframe = str(msg.get("timeframe") or "M15").upper()
            limit = max(1, min(int(msg.get("limit") or 500), RPC_MAX_BARS))
            raw_before = msg.get("before_ts")
            before_ts = int(raw_before) if raw_before is not None and int(raw_before) > 0 else None
            canon, broker_sym = self.resolve_broker_symbol(raw_sym)
            bars: list[dict[str, Any]] = []
            error = ""
            if not broker_sym:
                error = f"symbol_not_found:{canon}"
            elif timeframe not in SUPPORTED_TIMEFRAMES:
                error = f"unsupported_timeframe:{timeframe}"
            else:
                rec_bar = self.catalog.get_by_broker_symbol(broker_sym)
                if rec_bar is not None:
                    self.bar_tracker.mark_active(rec_bar.instrument_id)
                if before_ts is not None:
                    bars = await self._run_ipc_history(
                        lambda b=broker_sym: self.adapter.copy_rates(b, timeframe, limit=limit, before_ts=before_ts)
                    )
                else:
                    bars = await self._run_ipc_history(
                        lambda b=broker_sym: self.adapter.copy_rates(b, timeframe, limit=limit)
                    )
            await send_fn(
                {
                    "type": "bars_response",
                    "req_id": req_id,
                    "symbol": canon,
                    "broker_symbol": broker_sym or "",
                    "timeframe": timeframe,
                    "bars": bars,
                    "error": error,
                    "provider": PROVIDER_ID,
                    "instrument_type": INSTRUMENT_TYPE,
                }
            )
        elif msg_type == "get_ticks":
            req_id = str(msg.get("req_id") or "")
            raw_sym = str(msg.get("symbol") or "")
            limit = max(1, min(int(msg.get("limit") or 300), RPC_MAX_TICKS))
            canon, broker_sym = self.resolve_broker_symbol(raw_sym)
            ticks: list[dict[str, Any]] = []
            error = ""
            if not broker_sym:
                error = f"symbol_not_found:{canon}"
            else:
                ticks = await self._run_ipc_history(lambda b=broker_sym: self.adapter.copy_ticks(b, limit=limit))
            await send_fn(
                {
                    "type": "ticks_response",
                    "req_id": req_id,
                    "symbol": canon,
                    "broker_symbol": broker_sym or "",
                    "ticks": ticks,
                    "error": error,
                    "provider": PROVIDER_ID,
                    "instrument_type": INSTRUMENT_TYPE,
                }
            )
        elif msg_type == "subscribe_dom":
            raw_sym = str(msg.get("symbol") or "")
            canon, broker_sym = self.resolve_broker_symbol(raw_sym)
            if broker_sym:
                await self._run_ipc_live(lambda c=canon, b=broker_sym: self._subscribe_dom_idempotent(c, b))
                if self.native_bridge is not None and self.native_bridge.connected:
                    await self.native_bridge.send_control({"type": "subscribe_dom", "symbol": broker_sym})
        elif msg_type == "unsubscribe_dom":
            raw_sym = str(msg.get("symbol") or "")
            canon = normalize_broker_symbol(raw_sym, strip_suffixes=self.config.strip_suffixes)
            broker_sym = self.symbol_map.get(canon)
            await self._run_ipc_live(lambda c=canon, b=broker_sym: self._unsubscribe_dom_idempotent(c, b))
            if broker_sym and self.native_bridge is not None and self.native_bridge.connected:
                await self.native_bridge.send_control({"type": "unsubscribe_dom", "symbol": broker_sym})
        elif msg_type == "ping":
            await send_fn({"type": "pong", "ts_ms": int(time.time() * 1000)})

    async def _handle_rpc_request_v2(self, msg: dict[str, Any], send_fn: Any) -> None:
        req_id = str(msg.get("req_id") or "unknown")
        method = str(msg.get("method") or "get_ticks")
        inst_id = msg.get("instrument_id")
        try:
            req = validate_rpc_request(msg)
        except ProtocolValidationError as exc:
            if method not in ("get_quotes", "get_bars", "get_ticks", "subscribe_dom", "unsubscribe_dom"):
                method = "get_ticks"
            await send_fn(
                build_rpc_response(
                    feed_id=self.config.feed_id,
                    stream_epoch=self.stream_epoch,
                    req_id=req_id,
                    method=method,
                    instrument_id=inst_id if isinstance(inst_id, str) else None,
                    status="error",
                    error_code=exc.error_code,
                )
            )
            return

        method = req["method"]
        inst_id = req.get("instrument_id")
        params = req["params"]
        deadline_ms = req.get("deadline_utc_ms")
        deadline_sec = self.config.history_deadline_sec
        if deadline_ms is not None:
            rem = (deadline_ms - int(time.time() * 1000)) / 1000.0
            if rem <= 0:
                await send_fn(
                    build_rpc_response(
                        feed_id=self.config.feed_id,
                        stream_epoch=self.stream_epoch,
                        req_id=req["req_id"],
                        method=method,
                        instrument_id=inst_id,
                        status="error",
                        error_code="TIMEOUT",
                    )
                )
                return
            deadline_sec = min(deadline_sec, rem)

        rec = self.catalog.entries.get(inst_id) if inst_id else None
        broker_sym = rec.broker_symbol if rec else None
        if broker_sym is None and inst_id:
            _, broker_sym = self.resolve_broker_symbol(inst_id)

        if method == "get_ticks":
            if not broker_sym:
                await send_fn(
                    build_rpc_response(
                        feed_id=self.config.feed_id,
                        stream_epoch=self.stream_epoch,
                        req_id=req["req_id"],
                        method=method,
                        instrument_id=inst_id,
                        status="error",
                        error_code="UNKNOWN_INSTRUMENT",
                    )
                )
                return
            limit = int(params.get("limit", 300))
            bounded_fn = getattr(self.adapter, "copy_ticks_bounded", None)
            if callable(bounded_fn):
                res: HistoryFetchResult = await self._run_ipc_history(
                    lambda b=broker_sym: bounded_fn(b, limit=limit, deadline_sec=deadline_sec, metrics=self.metrics),
                    deadline_sec=deadline_sec,
                )
                status = "ok" if res.complete else ("incomplete" if res.ticks else "error")
                await send_fn(
                    build_rpc_response(
                        feed_id=self.config.feed_id,
                        stream_epoch=self.stream_epoch,
                        req_id=req["req_id"],
                        method=method,
                        instrument_id=inst_id,
                        status=status,
                        data={"ticks": res.ticks, "windows_scanned": res.windows_scanned},
                        error_code=res.error_code,
                    )
                )
            else:
                ticks = await self._run_ipc_history(
                    lambda b=broker_sym: self.adapter.copy_ticks(b, limit=limit),
                    deadline_sec=deadline_sec,
                )
                await send_fn(
                    build_rpc_response(
                        feed_id=self.config.feed_id,
                        stream_epoch=self.stream_epoch,
                        req_id=req["req_id"],
                        method=method,
                        instrument_id=inst_id,
                        status="ok",
                        data={"ticks": ticks},
                        error_code=None,
                    )
                )
            return

        if method in ("subscribe_dom", "unsubscribe_dom"):
            if not broker_sym:
                await send_fn(
                    build_rpc_response(
                        feed_id=self.config.feed_id,
                        stream_epoch=self.stream_epoch,
                        req_id=req["req_id"],
                        method=method,
                        instrument_id=inst_id,
                        status="error",
                        error_code="UNKNOWN_INSTRUMENT",
                    )
                )
                return
            canon = rec.canonical_symbol if rec else normalize_broker_symbol(broker_sym, self.config.strip_suffixes)
            if method == "subscribe_dom":
                ok = await self._run_ipc_live(lambda c=canon, b=broker_sym: self._subscribe_dom_idempotent(c, b))
            else:
                ok = await self._run_ipc_live(lambda c=canon, b=broker_sym: self._unsubscribe_dom_idempotent(c, b))
            if self.native_bridge is not None and self.native_bridge.connected:
                await self.native_bridge.send_control(
                    {"type": method, "instrument_id": inst_id or broker_sym, "symbol": broker_sym}
                )
            await send_fn(
                build_rpc_response(
                    feed_id=self.config.feed_id,
                    stream_epoch=self.stream_epoch,
                    req_id=req["req_id"],
                    method=method,
                    instrument_id=inst_id,
                    status="ok" if ok else "error",
                    data={"subscribed": ok if method == "subscribe_dom" else False},
                    error_code=None if ok else "IPC_UNAVAILABLE",
                )
            )
            return

        # get_bars / get_quotes
        if method == "get_bars":
            if not broker_sym:
                await send_fn(
                    build_rpc_response(
                        feed_id=self.config.feed_id,
                        stream_epoch=self.stream_epoch,
                        req_id=req["req_id"],
                        method=method,
                        instrument_id=inst_id,
                        status="error",
                        error_code="UNKNOWN_INSTRUMENT",
                    )
                )
                return
            tf = str(params.get("timeframe", "M15")).upper()
            limit = int(params.get("limit", 500))
            before_ts = params.get("before_ts")
            bars = await self._run_ipc_history(
                lambda b=broker_sym: self.adapter.copy_rates(b, tf, limit=limit, before_ts=before_ts),
                deadline_sec=deadline_sec,
            )
            await send_fn(
                build_rpc_response(
                    feed_id=self.config.feed_id,
                    stream_epoch=self.stream_epoch,
                    req_id=req["req_id"],
                    method=method,
                    instrument_id=inst_id,
                    status="ok",
                    data={"timeframe": tf, "bars": bars},
                    error_code=None,
                )
            )
            return

        if method == "get_quotes":
            ids = params.get("instrument_ids", params.get("symbols", []))
            out_quotes: dict[str, Any] = {}
            for target in ids[:RPC_MAX_QUOTES]:
                r = self.catalog.entries.get(str(target))
                bsym = r.broker_symbol if r else self.resolve_broker_symbol(str(target))[1]
                if not bsym:
                    continue
                t = await self._run_ipc_live(lambda b=bsym: self.adapter.get_tick(b))
                if t is not None:
                    out_quotes[str(target)] = t
            await send_fn(
                build_rpc_response(
                    feed_id=self.config.feed_id,
                    stream_epoch=self.stream_epoch,
                    req_id=req["req_id"],
                    method=method,
                    instrument_id=inst_id,
                    status="ok",
                    data={"quotes": out_quotes},
                    error_code=None,
                )
            )

    @staticmethod
    def _dom_signature_v1(dom: dict[str, Any]) -> tuple[Any, ...]:
        """Full signature across ALL transmitted DOM levels (never truncated to top 5)."""
        bids = tuple((float(p), float(v)) for p, v in (dom.get("bids") or []))
        asks = tuple((float(p), float(v)) for p, v in (dom.get("asks") or []))
        return (str(dom["depth_mode"]), bids, asks)

    @staticmethod
    def _dom_signature_v2(dom: dict[str, Any]) -> tuple[Any, ...]:
        """Full signature across ALL transmitted V2 DOM levels including book_type and nullable size."""
        bids = tuple((lvl["price"], lvl["size"], lvl["book_type"]) for lvl in (dom.get("bids") or []))
        asks = tuple((lvl["price"], lvl["size"], lvl["book_type"]) for lvl in (dom.get("asks") or []))
        return (str(dom["depth_mode"]), bids, asks, tuple(dom.get("quality_flags") or ()))

    async def poll_once(self, send_fn: Any, *, include_bars: bool = True, flush_outbound: bool = True) -> int:
        """Poll all active symbols and immediately push any changed ticks and subscribed DOM snapshots."""
        if self.config.is_v2_active:
            return await self.poll_once_v2(send_fn, include_bars=include_bars, flush_outbound=flush_outbound)

        t0 = time.monotonic()
        sent = 0
        all_items = list(self.symbol_map.items())
        if len(all_items) > 32:
            pinned = [(c, b) for c, b in all_items if c in self._dom_symbols]
            bg = [(c, b) for c, b in all_items if c not in self._dom_symbols]
            if bg:
                cursor = getattr(self, "_legacy_rr_cursor", 0) % len(bg)
                bg_chunk = [bg[(cursor + i) % len(bg)] for i in range(min(16, len(bg)))]
                self._legacy_rr_cursor = (cursor + len(bg_chunk)) % len(bg)
            else:
                bg_chunk = []
            poll_items = pinned + bg_chunk
        else:
            poll_items = all_items
        for index, (canon, broker_sym) in enumerate(poll_items):
            tick = await self._run_ipc_live(lambda b=broker_sym: self.adapter.get_tick(b))
            if tick is not None:
                sig = (
                    int(tick["time_msc"]),
                    float(tick["bid"]),
                    float(tick["ask"]),
                    float(tick["last"]),
                    float(tick["volume"]),
                    tick.get("flags"),
                )
                if self._last_tick_sig.get(canon) != sig:
                    await send_fn(
                        {
                            "type": "tick",
                            "symbol": canon,
                            "broker_symbol": broker_sym,
                            "bid": tick["bid"],
                            "ask": tick["ask"],
                            "last": tick["last"],
                            "volume": tick["volume"],
                            "time_msc": tick["time_msc"],
                            "provider": PROVIDER_ID,
                            "instrument_type": INSTRUMENT_TYPE,
                        }
                    )
                    # Commit dedup state ONLY after send_fn succeeds
                    self._last_tick_sig[canon] = sig
                    self.metrics.inc("events_delivered")
                    sent += 1

            if canon in self._dom_symbols:
                dom = await self._run_ipc_live(lambda b=broker_sym: self.adapter.get_dom_snapshot(b))
                if dom is not None:
                    dom_sig = self._dom_signature_v1(dom)
                    if self._last_dom_sig.get(canon) != dom_sig:
                        await send_fn(
                            {
                                "type": "dom",
                                "symbol": canon,
                                "broker_symbol": broker_sym,
                                "depth_mode": dom["depth_mode"],
                                "bids": dom["bids"],
                                "asks": dom["asks"],
                                "best_bid": dom["best_bid"],
                                "best_ask": dom["best_ask"],
                                "spread": dom["spread"],
                                "ts_ms": dom["ts_ms"],
                                "provider": PROVIDER_ID,
                                "instrument_type": INSTRUMENT_TYPE,
                            }
                        )
                        self._last_dom_sig[canon] = dom_sig
                        self.metrics.inc("dom_snapshots_sent")
                        sent += 1
            # A send may complete synchronously; yield periodically even on quiet markets.
            if index % 16 == 15:
                await asyncio.sleep(0)

        self.metrics.full_scan_ms.observe((time.monotonic() - t0) * 1000.0)
        return sent

    async def _flush_native_control_frames_v2(self, send_fn: Any, *, max_frames: int = 256) -> int:
        async with self._native_flush_lock:
            return await self._flush_native_control_frames_v2_locked(send_fn, max_frames=max_frames)

    async def _flush_native_control_frames_v2_locked(self, send_fn: Any, *, max_frames: int = 256) -> int:
        """Reliably flush pending native catalog, DOM, and gap frames; remove ONLY after send_fn succeeds."""
        sent = 0

        # 1. Latest catalog_snapshot (state-based)
        if self._pending_native_catalog is not None and sent < max_frames:
            cat_frame = self._pending_native_catalog
            if cat_frame.get("stream_epoch") != self.stream_epoch:
                cat_frame = {**cat_frame, "stream_epoch": self.stream_epoch}
            await send_fn(cat_frame)
            if self._pending_native_catalog is cat_frame or (
                self._pending_native_catalog is not None
                and self._pending_native_catalog.get("catalog_revision") == cat_frame.get("catalog_revision")
            ):
                self._pending_native_catalog = None
            sent += 1

        # 2. Latest DOM snapshot per instrument (state-based coalescing, never dropped on queue overflow)
        for inst_id in list(self._pending_native_dom.keys()):
            if sent >= max_frames:
                break
            dom_frame = self._pending_native_dom.get(inst_id)
            if dom_frame is None:
                continue
            wire_dom = (
                {**dom_frame, "stream_epoch": self.stream_epoch}
                if dom_frame.get("stream_epoch") != self.stream_epoch
                else dom_frame
            )
            await send_fn(wire_dom)
            if self._pending_native_dom.get(inst_id) is dom_frame:
                self._pending_native_dom.pop(inst_id, None)
            self.metrics.inc("dom_snapshots_sent")
            sent += 1

        # 3. Ordered gap frames (event-based; popleft ONLY after send_fn succeeds)
        while self._pending_native_gaps and sent < max_frames:
            gap_frame = self._pending_native_gaps[0]
            wire_gap = (
                {**gap_frame, "stream_epoch": self.stream_epoch}
                if gap_frame.get("stream_epoch") != self.stream_epoch
                else gap_frame
            )
            await send_fn(wire_gap)
            # Remove only the frame we actually sent (queue may have been purged/replaced during the await).
            if self._pending_native_gaps and self._pending_native_gaps[0] is gap_frame:
                self._pending_native_gaps.popleft()
            sent += 1

        # 4. Any remaining items in _native_outbound_queue matching current epoch
        while sent < max_frames:
            try:
                frame = self._native_outbound_queue.get_nowait()
            except asyncio.QueueEmpty:
                break
            if frame.get("stream_epoch") != self.stream_epoch:
                continue
            await send_fn(frame)
            if frame.get("type") == "tick_batch":
                self.metrics.inc("events_delivered", len(frame.get("events") or []))
            elif frame.get("type") == "dom_snapshot":
                self.metrics.inc("dom_snapshots_sent")
            sent += 1

        return sent

    def _active_priority_instrument_ids(self) -> set[str]:
        active_ids: set[str] = set(self._active_subscriptions.keys())
        if self._dom_symbols or self._dom_broker_symbols:
            for iid, rec in self.catalog.entries.items():
                if rec.canonical_symbol in self._dom_symbols or rec.broker_symbol in self._dom_broker_symbols:
                    active_ids.add(iid)
        return active_ids

    async def _flush_live_journal_v2(
        self,
        send_fn: Any,
        *,
        instrument_ids: list[str] | None = None,
        max_batches: int = 256,
        now_mono: float | None = None,
    ) -> int:
        """Flush strictly fresh LIVE ticks (`seq > max(live_sent_seq, resolved_seq)` and `not is_replay`).

        Serialized via `_live_flush_lock` to eliminate concurrent duplicate sends between
        `_run_urgent_flusher` and `_streamer`. Prioritizes active instruments with bounded
        mid-loop preemption and round-robin background fairness (zero starvation).
        """
        async with self._live_flush_lock:
            return await self._flush_live_journal_v2_locked(
                send_fn,
                instrument_ids=instrument_ids,
                max_batches=max_batches,
                now_mono=now_mono,
            )

    async def _flush_live_journal_v2_locked(
        self,
        send_fn: Any,
        *,
        instrument_ids: list[str] | None = None,
        max_batches: int = 256,
        now_mono: float | None = None,
    ) -> int:
        mono = now_mono if now_mono is not None else time.monotonic()
        targets = instrument_ids if instrument_ids is not None else self.journal.instruments_with_live_pending()
        if not targets:
            return 0

        active_keys = self._active_priority_instrument_ids() if instrument_ids is None else set()
        if instrument_ids is None and active_keys:
            active_targets = [iid for iid in targets if iid in active_keys]
            bg_targets = [iid for iid in targets if iid not in active_keys]
        else:
            active_targets = []
            bg_targets = list(targets)

        if instrument_ids is None and len(bg_targets) > 1:
            start = self._live_bg_rr_idx % len(bg_targets)
            bg_targets = bg_targets[start:] + bg_targets[:start]
            self._live_bg_rr_idx = (start + 1) % len(bg_targets)

        async def _send_one_live(inst_id: str) -> bool:
            fresh = self.journal.live_events(inst_id, max_items=self.config.batch_max_events)
            if not fresh:
                return False
            top_seq = int(fresh[-1]["seq"])
            rec = self.catalog.entries.get(inst_id)
            broker_sym = rec.broker_symbol if rec is not None else inst_id.rsplit(":", 1)[-1]
            batch_msg = build_tick_batch(
                feed_id=self.config.feed_id,
                stream_epoch=self.stream_epoch,
                instrument_id=inst_id,
                provider_id=PROVIDER_ID,
                broker_symbol=broker_sym,
                events=fresh,
                is_replay=False,
            )
            send_t0 = time.monotonic()
            await send_fn(batch_msg)
            self.journal.mark_live_sent(inst_id, top_seq)
            if inst_id not in self._inflight_sent:
                self._inflight_sent[inst_id] = (top_seq, mono)
            if self.shadow_reporter is not None:
                self.shadow_reporter.record_python_frame(batch_msg)
            elif self.shadow_comparator is not None:
                self.shadow_comparator.record_python_frame(batch_msg)
            self.metrics.capture_to_send_ms.observe((time.monotonic() - send_t0) * 1000.0)
            self.metrics.inc("live_batches_sent")
            self.metrics.inc("live_events_sent", len(fresh))
            self.metrics.inc("events_delivered", len(fresh))
            return True

        sent = 0
        for inst_id in active_targets:
            if sent >= max_batches:
                return sent
            if await _send_one_live(inst_id):
                sent += 1

        # Interleave bounded active preemption while draining background batches so active symbols
        # never sit behind a large background wave and background symbols never starve.
        preempt_cap = max(1, max_batches // 2)
        preempt_used = 0
        bg_since_check = 0
        for inst_id in bg_targets:
            if sent >= max_batches:
                break
            if active_keys and bg_since_check >= 4 and preempt_used < preempt_cap:
                bg_since_check = 0
                for aid in active_keys:
                    if sent >= max_batches or preempt_used >= preempt_cap:
                        break
                    if self.journal.has_live_pending(aid) and await _send_one_live(aid):
                        sent += 1
                        preempt_used += 1
                if sent >= max_batches:
                    break
            if await _send_one_live(inst_id):
                sent += 1
                bg_since_check += 1
        return sent

    async def _flush_replay_journal_v2(
        self,
        send_fn: Any,
        *,
        instrument_ids: list[str] | None = None,
        max_batches: int = 8,
        time_budget_ms: float = 15.0,
        now_mono: float | None = None,
        force_replay: bool = False,
    ) -> int:
        """Flush unacked Replay/Recovery/RTX ticks with guaranteed bounded budget, exponential backoff,
        disk-verified unrecoverable gap reporting, and strict `is_replay=True` labeling."""
        async with self._replay_flush_lock:
            return await self._flush_replay_journal_v2_locked(
                send_fn,
                instrument_ids=instrument_ids,
                max_batches=max_batches,
                time_budget_ms=time_budget_ms,
                now_mono=now_mono,
                force_replay=force_replay,
            )

    async def _flush_replay_journal_v2_locked(
        self,
        send_fn: Any,
        *,
        instrument_ids: list[str] | None = None,
        max_batches: int = 8,
        time_budget_ms: float = 15.0,
        now_mono: float | None = None,
        force_replay: bool = False,
    ) -> int:
        mono = now_mono if now_mono is not None else time.monotonic()
        deadline = time.monotonic() + max(0.001, float(time_budget_ms) / 1000.0)
        base_retry = max(0.0, float(self.config.unacked_retry_sec))
        targets = instrument_ids if instrument_ids is not None else self.journal.instruments_with_replay_pending()
        if not targets:
            return 0
        if instrument_ids is None and len(targets) > 1:
            start = self._replay_rr_idx % len(targets)
            targets = targets[start:] + targets[:start]
            self._replay_rr_idx = (start + 1) % len(targets)

        sent = 0
        for inst_id in targets:
            if sent >= max_batches:
                break
            if sent > 0 and time.monotonic() >= deadline:
                break

            # Brand-new Recovery/RTX records (`is_replay=True` never sent yet) bypass the retry backoff
            # for their first transmission without resending any in-flight LIVE events.
            if not force_replay and self.journal.has_unsent_replay_only(inst_id):
                fresh_replay = self.journal.replay_only_events(inst_id, max_items=self.config.batch_max_events)
                if fresh_replay:
                    top_seq = int(fresh_replay[-1]["seq"])
                    rec = self.catalog.entries.get(inst_id)
                    broker_sym = rec.broker_symbol if rec is not None else inst_id.rsplit(":", 1)[-1]
                    batch_msg = build_tick_batch(
                        feed_id=self.config.feed_id,
                        stream_epoch=self.stream_epoch,
                        instrument_id=inst_id,
                        provider_id=PROVIDER_ID,
                        broker_symbol=broker_sym,
                        events=fresh_replay,
                        is_replay=True,
                    )
                    await send_fn(batch_msg)
                    self.journal.mark_replay_only_sent(inst_id, top_seq)
                    prev_inf = self._inflight_sent.get(inst_id)
                    if prev_inf is None or top_seq > prev_inf[0]:
                        self._inflight_sent[inst_id] = (top_seq, mono)
                    if self.shadow_reporter is not None:
                        self.shadow_reporter.record_python_frame(batch_msg)
                    elif self.shadow_comparator is not None:
                        self.shadow_comparator.record_python_frame(batch_msg)
                    self.metrics.inc("replay_batches_sent")
                    self.metrics.inc("replay_events_sent", len(fresh_replay))
                    self.metrics.inc("events_delivered", len(fresh_replay))
                    sent += 1
                    continue

            # Respect exponential retry backoff unless force_replay=True
            prev_inflight = self._inflight_sent.get(inst_id)
            backoff_state = self._replay_backoff.get(inst_id)
            if not force_replay:
                if backoff_state is not None and mono < backoff_state[1]:
                    continue
                if backoff_state is None and prev_inflight is not None and (mono - prev_inflight[1]) < base_retry:
                    continue

            rslice = self.journal.replay_unacked_events(inst_id, max_items=self.config.batch_max_events)
            if not rslice.events and rslice.missing_range is None:
                self._inflight_sent.pop(inst_id, None)
                self._replay_backoff.pop(inst_id, None)
                self._unacked_gap_notified.pop(inst_id, None)
                continue

            # If a verified missing range exists (absent from both RAM and ALL disk segments),
            # emit an idempotent `gap(recoverable=False)` frame so Ingest can register the gap
            # and advance resolved_seq without falsely confirming lost events as delivered.
            if rslice.missing_range is not None:
                from_s, to_s = rslice.missing_range
                prev_gap = self._unacked_gap_notified.get(inst_id)
                should_emit_gap = (
                    force_replay
                    or prev_gap is None
                    or prev_gap[0] != from_s
                    or prev_gap[1] != to_s
                    or (mono - prev_gap[2]) >= max(base_retry, 2.0)
                )
                if should_emit_gap:
                    self.journal.mark_unrecoverable_gap_declared(inst_id, from_s, to_s)
                    gap_msg = build_gap(
                        feed_id=self.config.feed_id,
                        stream_epoch=self.stream_epoch,
                        instrument_id=inst_id,
                        from_seq=from_s,
                        to_seq=to_s,
                        reason="JOURNAL_SEQ_GAP",
                        recoverable=False,
                        evidence={"verified_disk_spool": True, "from_disk": rslice.from_disk},
                    )
                    await send_fn(gap_msg)
                    self._unacked_gap_notified[inst_id] = (from_s, to_s, mono)
                    self.metrics.inc("unrecoverable_gaps_emitted")
                    sent += 1

            if rslice.events and sent < max_batches:
                top_seq = int(rslice.events[-1]["seq"])
                rec = self.catalog.entries.get(inst_id)
                broker_sym = rec.broker_symbol if rec is not None else inst_id.rsplit(":", 1)[-1]
                batch_msg = build_tick_batch(
                    feed_id=self.config.feed_id,
                    stream_epoch=self.stream_epoch,
                    instrument_id=inst_id,
                    provider_id=PROVIDER_ID,
                    broker_symbol=broker_sym,
                    events=rslice.events,
                    is_replay=True,
                )
                await send_fn(batch_msg)
                self.journal.mark_replay_only_sent(inst_id, top_seq)
                self._inflight_sent[inst_id] = (top_seq, mono)
                attempts = (backoff_state[0] + 1) if backoff_state is not None else 1
                delay = min(30.0, max(base_retry, 0.25) * (2 ** min(attempts - 1, 4)))
                self._replay_backoff[inst_id] = (attempts, mono + delay)
                if self.shadow_reporter is not None:
                    self.shadow_reporter.record_python_frame(batch_msg)
                elif self.shadow_comparator is not None:
                    self.shadow_comparator.record_python_frame(batch_msg)
                self.metrics.inc("replay_batches_sent")
                self.metrics.inc("replay_events_sent", len(rslice.events))
                self.metrics.inc("retry_batches_sent")
                self.metrics.inc("events_delivered", len(rslice.events))
                sent += 1
        return sent

    async def _flush_unacked_journal_v2(
        self,
        send_fn: Any,
        *,
        instrument_ids: list[str] | None = None,
        max_batches: int = 256,
        now_mono: float | None = None,
        force_replay: bool = False,
        replay_max_batches: int = 8,
        replay_time_budget_ms: float = 15.0,
    ) -> int:
        """Flush LIVE lane first (zero HOL blocking), then bounded Replay lane.

        Cold-epoch safety: if an instrument has `resolved_seq == 0` and carried-over/recovered
        replay-only events (e.g. immediately after `rotate_epoch`), flush that replay prefix
        first so Market Ingest initializes its epoch watermark at the earliest seq instead of
        falsely ACKing past unsent carried-over sequences.
        """
        mono = now_mono if now_mono is not None else time.monotonic()
        sent = 0
        if not force_replay:
            cold_replay_ids = [
                iid
                for iid in (
                    instrument_ids if instrument_ids is not None else self.journal.instruments_with_replay_pending()
                )
                if self.journal.resolved_seq(iid) == 0 and self.journal.has_unsent_replay_only(iid)
            ]
            if cold_replay_ids:
                sent += await self._flush_replay_journal_v2(
                    send_fn,
                    instrument_ids=cold_replay_ids,
                    max_batches=min(max_batches, replay_max_batches),
                    time_budget_ms=replay_time_budget_ms,
                    now_mono=mono,
                    force_replay=False,
                )
            rem_live = max(0, max_batches - sent)
            if rem_live > 0:
                sent += await self._flush_live_journal_v2(
                    send_fn,
                    instrument_ids=instrument_ids,
                    max_batches=rem_live,
                    now_mono=mono,
                )
        rem_budget = max(0, max_batches - sent)
        if rem_budget > 0:
            rep_cap = rem_budget if force_replay else min(rem_budget, replay_max_batches)
            sent += await self._flush_replay_journal_v2(
                send_fn,
                instrument_ids=instrument_ids,
                max_batches=rep_cap,
                time_budget_ms=replay_time_budget_ms,
                now_mono=mono,
                force_replay=force_replay,
            )
        return sent

    async def _poll_single_active_record_v2(
        self,
        rec: Any,
        send_fn: Any,
        *,
        copy_range_fn: Any,
        get_raw_fn: Any,
        get_dom_raw_fn: Any,
    ) -> int:
        """Poll a single ACTIVE instrument via ACTIVE_LIVE IPC queue and flush immediately (zero chunk wait)."""
        sent = 0
        inst_id = rec.instrument_id
        broker_sym = rec.broker_symbol
        t_now = time.monotonic()
        accepted_cnt = 0
        latest_src_utc_ms: int | None = None
        cap_ms = int(time.time() * 1000)

        if callable(copy_range_fn):
            use_active_precheck = bool(
                getattr(self.adapter, "supports_tick_change_precheck", False)
                and callable(get_raw_fn)
            )
            cur = self.cursor_engine._cursors.get(inst_id)
            cursor_initialized = cur is not None and cur.last_committed_time_msc is not None
            start_dt = self.cursor_engine.suggested_overlap_start_utc(inst_id)
            end_dt = datetime.now(UTC) + timedelta(seconds=1)

            def _fetch_active(
                b: str = broker_sym,
                s: datetime = start_dt,
                e: datetime = end_dt,
                do_precheck: bool = bool(use_active_precheck and cursor_initialized),
            ) -> tuple[bool, Any, tuple[Any, ...] | None]:
                prev_sig = self._last_active_tick_sig.get(inst_id)
                probe_sig: tuple[Any, ...] | None = None
                if do_precheck and prev_sig is not None:
                    probe = get_raw_fn(b)
                    if probe is not None:
                        probe_sig = (
                            probe.get("time_msc"),
                            probe.get("bid"),
                            probe.get("ask"),
                            probe.get("last_raw", probe.get("last")),
                            probe.get("volume_real"),
                            probe.get("flags"),
                        )
                        if prev_sig == probe_sig:
                            return True, None, probe_sig
                rows = copy_range_fn(b, s, e)
                new_sig: tuple[Any, ...] | None = probe_sig
                if use_active_precheck and rows:
                    last_r = rows[-1]
                    new_sig = (
                        last_r.get("time_msc"),
                        last_r.get("bid"),
                        last_r.get("ask"),
                        last_r.get("last_raw", last_r.get("last")),
                        last_r.get("volume_real"),
                        last_r.get("flags"),
                    )
                return False, rows, new_sig

            active_res = await self._run_ipc_active(_fetch_active)
            skipped_unchanged = False
            raw_rows: Any = None
            new_active_sig: tuple[Any, ...] | None = None
            if isinstance(active_res, tuple) and len(active_res) == 3:
                skipped_unchanged, raw_rows, new_active_sig = active_res
            cap_ms = int(time.time() * 1000)
            if skipped_unchanged:
                self.metrics.inc("active_copyticks_skipped_unchanged")
            elif new_active_sig is not None:
                self._last_active_tick_sig[inst_id] = new_active_sig
            if raw_rows:
                _tmp_seq = itertools.count(1)
                adv = self.cursor_engine.ingest_raw_ticks(
                    inst_id,
                    raw_rows,
                    seq_allocator=lambda _iid, _c=_tmp_seq: next(_c),
                    capture_time_utc_ms=cap_ms,
                )
                for gap in adv.gaps:
                    gap_msg = build_gap(
                        feed_id=self.config.feed_id,
                        stream_epoch=self.stream_epoch,
                        instrument_id=inst_id,
                        from_source_time_ms=gap.from_source_time_ms,
                        to_source_time_ms=gap.to_source_time_ms,
                        reason=gap.reason,
                        recoverable=gap.recoverable,
                        evidence=gap.evidence,
                    )
                    await send_fn(gap_msg)
                    if self.shadow_reporter is not None:
                        self.shadow_reporter.record_python_frame(gap_msg)
                    sent += 1
                accepted = adv.accepted_events
                if self.source_controller is not None:
                    accepted = self.source_controller.filter_and_record_events(
                        inst_id, accepted, source=self.source_controller.active_source
                    )
                if accepted:
                    staged = [{k: v for k, v in ev.items() if k != "seq"} for ev in accepted]
                    seqs = self.journal.append_batch(inst_id, staged, now_utc_ms=cap_ms)
                    if self.source_controller is not None and seqs:
                        self.source_controller.record_published_seq(inst_id, seqs[-1])
                    self.metrics.inc("events_durable", len(accepted))
                    self.bar_tracker.note_tick_activity(inst_id)
                    accepted_cnt = len(accepted)
                    last_ev = accepted[-1]
                    if isinstance(last_ev.get("source_time_utc_ms"), int):
                        latest_src_utc_ms = int(last_ev["source_time_utc_ms"])
        elif callable(get_raw_fn):
            raw_tick = await self._run_ipc_active(lambda b=broker_sym: get_raw_fn(b))
            cap_ms = int(time.time() * 1000)
            if raw_tick is not None:
                sig = (
                    raw_tick.get("time_msc"),
                    raw_tick.get("bid"),
                    raw_tick.get("ask"),
                    raw_tick.get("last_raw"),
                    raw_tick.get("volume_integer"),
                    raw_tick.get("volume_real"),
                    raw_tick.get("flags"),
                )
                if self._last_tick_sig.get(inst_id) != sig:
                    ev = normalize_raw_tick(
                        seq=1,
                        capture_time_utc_ms=cap_ms,
                        bid=raw_tick.get("bid"),
                        ask=raw_tick.get("ask"),
                        last=raw_tick.get("last_raw", raw_tick.get("last")),
                        volume_integer=raw_tick.get("volume_integer"),
                        volume_real=raw_tick.get("volume_real"),
                        flags=raw_tick.get("flags"),
                        source_time_ms_raw=raw_tick.get("time_msc"),
                    )
                    filtered_single = (
                        self.source_controller.filter_and_record_events(
                            inst_id, [ev], source=self.source_controller.active_source
                        )
                        if self.source_controller is not None
                        else [ev]
                    )
                    if filtered_single:
                        ev_clean = {k: v for k, v in filtered_single[0].items() if k != "seq"}
                        seq = self.journal.append(inst_id, ev_clean, now_utc_ms=cap_ms)
                        if self.source_controller is not None:
                            self.source_controller.record_published_seq(inst_id, seq)
                        self.metrics.inc("events_captured")
                        self.metrics.inc("events_durable")
                        self.metrics.mark_symbol_received(inst_id)
                        self.bar_tracker.note_tick_activity(inst_id)
                        accepted_cnt = 1
                        if isinstance(filtered_single[0].get("source_time_utc_ms"), int):
                            latest_src_utc_ms = int(filtered_single[0]["source_time_utc_ms"])
                    self._last_tick_sig[inst_id] = sig

        # Immediately flush active instrument ticks (zero wait for background chunks)
        if accepted_cnt > 0:
            flushed = await self._flush_unacked_journal_v2(
                send_fn,
                instrument_ids=[inst_id],
                max_batches=1,
                now_mono=t_now,
            )
            sent += flushed
            if flushed > 0:
                send_ms = max(0.0, (time.time() * 1000.0) - cap_ms)
                self.metrics.active_capture_to_send_ms.observe(send_ms)

        # DOM snapshot for active instrument via dedicated DOM tier
        if callable(get_dom_raw_fn) and (
            broker_sym in self._dom_broker_symbols or rec.canonical_symbol in self._dom_symbols
        ):
            dom_raw = await self._run_ipc_dom(lambda b=broker_sym: get_dom_raw_fn(b))
            if dom_raw is not None:
                dom_sig = self._dom_signature_v2(dom_raw)
                if self._last_dom_sig.get(inst_id) != dom_sig:
                    dseq = self._dom_seq.get(inst_id, 0) + 1
                    dom_msg = build_dom_snapshot(
                        feed_id=self.config.feed_id,
                        stream_epoch=self.stream_epoch,
                        instrument_id=inst_id,
                        provider_id=PROVIDER_ID,
                        broker_symbol=broker_sym,
                        seq=dseq,
                        capture_time_utc_ms=dom_raw["capture_time_utc_ms"],
                        source_time_ms_raw=dom_raw.get("source_time_ms_raw"),
                        source_time_utc_ms=dom_raw.get("source_time_utc_ms"),
                        depth_mode=dom_raw["depth_mode"],
                        bids=dom_raw["bids"],
                        asks=dom_raw["asks"],
                        complete_snapshot=dom_raw.get("complete_snapshot", True),
                        quality_flags=dom_raw.get("quality_flags", []),
                    )
                    await send_fn(dom_msg)
                    self._dom_seq[inst_id] = dseq
                    self._last_dom_sig[inst_id] = dom_sig
                    self.metrics.inc("dom_snapshots_sent")
                    sent += 1

        poll_done_mono = time.monotonic()
        actual_iv_ms, missed = self.active_scheduler.record_poll(inst_id, now_mono=poll_done_mono)
        self.scheduler.record_poll(inst_id, accepted_cnt, now_mono=poll_done_mono, is_active=True)
        self.metrics.inc("active_polls")
        if actual_iv_ms is not None:
            self.metrics.active_poll_interval_ms.observe(actual_iv_ms)
        if missed:
            self.metrics.inc("active_deadline_misses")

        # Classify honest per-active-instrument status (preserve signed quote_age without clamping!)
        ipc_st = self.ipc_owner.ipc_state if self.ipc_owner is not None else "CONNECTED"
        quote_age: float | None = None
        if latest_src_utc_ms is not None:
            quote_age = float(cap_ms - latest_src_utc_ms)
        if ipc_st == "IPC_DOWN":
            inst_status = "IPC_DOWN"
        elif ipc_st == "RECOVERING":
            inst_status = "RECOVERING"
        elif accepted_cnt > 0:
            inst_status = "LIVE" if (quote_age is None or quote_age <= 1500.0) else "DELAYED"
        else:
            inst_status = "NO_NEW_TICKS"

        self.metrics.update_active_instrument(
            inst_id,
            actual_poll_interval_ms=actual_iv_ms,
            deadline_missed=missed,
            source_time_utc_ms=latest_src_utc_ms,
            capture_time_utc_ms=cap_ms if accepted_cnt > 0 else None,
            quote_age_ms=quote_age,
            status=inst_status,
        )
        return sent

    async def _drain_due_active_v2(
        self,
        rec_by_id: dict[str, Any],
        send_fn: Any,
        *,
        copy_range_fn: Any,
        get_raw_fn: Any,
        get_dom_raw_fn: Any,
    ) -> int:
        """Immediately poll all ACTIVE instruments whose deadline is due."""
        sent = 0
        due_active = self.active_scheduler.due_now()
        for iid in due_active:
            rec = rec_by_id.get(iid)
            if rec is None:
                continue
            sent += await self._poll_single_active_record_v2(
                rec,
                send_fn,
                copy_range_fn=copy_range_fn,
                get_raw_fn=get_raw_fn,
                get_dom_raw_fn=get_dom_raw_fn,
            )
        if self.ipc_owner is not None:
            self.ipc_owner.set_next_active_deadline(self.active_scheduler.next_deadline_mono())
        return sent

    async def poll_once_v2(
        self,
        send_fn: Any,
        *,
        now_mono: float | None = None,
        include_bars: bool = True,
        flush_outbound: bool = True,
    ) -> int:
        """Protocol V2 capture cycle: independent ACTIVE Hot Lane interleaved with background scan + DOM + bars."""
        t0 = time.monotonic()
        mono = now_mono if now_mono is not None else t0
        self.metrics.set_gauge("capture_state", "RUNNING")
        sent = 0

        # Evaluate Native MQ5 <-> Python Capture source state & epoch fencing
        if self.source_controller is not None:
            self._sync_native_source_state(now_mono=mono)
            if flush_outbound and self.source_controller.consume_epoch_changed():
                await send_fn(
                    build_hello(
                        feed_id=self.config.feed_id,
                        stream_epoch=self.stream_epoch,
                        catalog_revision=self.catalog.revision,
                        implementation_version=self.config.implementation_version,
                    )
                )
                sent += 1

            # Single Active Publisher invariant: when Native MQ5 is active, keep active subscriptions
            # synced to MQ5, flush native control frames, LIVE ticks first, bounded Replay, and CopyRates bars.
            if self.config.capture_mode == "native" and self.source_controller.active_source == "native":
                self.metrics.inc("native_primary_python_poll_skipped")
                records_native = list(self.catalog.entries.values())
                if records_native:
                    self._effective_active_instrument_ids(records_native, now_mono=mono)
                if flush_outbound:
                    sent += await self._flush_native_control_frames_v2(send_fn, max_frames=256)
                    sent += await self._flush_unacked_journal_v2(send_fn, max_batches=256, now_mono=mono)
                    if include_bars:
                        sent += await self.poll_authoritative_bars_v2(send_fn, now_mono=mono)

                q_depth, q_age = self.journal.queue_stats()
                self.metrics.set_gauge("queue_depth", q_depth)
                self.metrics.set_gauge("queue_oldest_age_ms", q_age)
                self.metrics.full_scan_ms.observe((time.monotonic() - t0) * 1000.0)
                return sent

        copy_range_fn = getattr(self.adapter, "copy_ticks_range_raw", None)
        get_raw_fn = getattr(self.adapter, "get_tick_raw", None)
        get_dom_raw_fn = getattr(self.adapter, "get_dom_snapshot_raw", None)
        use_bg_precheck = bool(
            getattr(self.adapter, "supports_tick_change_precheck", False)
            and callable(get_raw_fn)
            and callable(copy_range_fn)
        )

        records = list(self.catalog.entries.values())
        if not records and self.symbol_map:
            # Fallback if caller mutated symbol_map directly without init_symbols
            self.catalog = InstrumentCatalog.build(
                list(self.symbol_map.values()),
                provider_id=PROVIDER_ID,
                server_id=self.config.mt5_server or "default",
                account_type=self.config.account_type,
                strip_suffixes=self.config.strip_suffixes,
                selected_symbols=list(self.symbol_map.values()),
                revision=1,
            )
            records = list(self.catalog.entries.values())

        rec_by_id = {rec.instrument_id: rec for rec in records}
        active_ids = self._effective_active_instrument_ids(records, now_mono=mono)

        # 1. Service all due ACTIVE instruments FIRST (independent of background cycle)
        sent += await self._drain_due_active_v2(
            rec_by_id,
            send_fn,
            copy_range_fn=copy_range_fn,
            get_raw_fn=get_raw_fn,
            get_dom_raw_fn=get_dom_raw_fn,
        )

        # 2. Select background due instruments (excluding ACTIVE instruments handled above)
        due_ids = self.scheduler.select_due(
            [rec.instrument_id for rec in records],
            now_mono=mono,
            exclude_ids=active_ids or None,
        )
        due_records = [rec_by_id[iid] for iid in due_ids if iid in rec_by_id]

        # Batched single-threaded background IPC capture (<=4 symbols per hop; ACTIVE preempts between every hop)
        ipc_chunk_size = 4
        for chunk_start in range(0, len(due_records), ipc_chunk_size):
            # Interleave due ACTIVE instruments before each background IPC hop
            if active_ids:
                sent += await self._drain_due_active_v2(
                    rec_by_id,
                    send_fn,
                    copy_range_fn=copy_range_fn,
                    get_raw_fn=get_raw_fn,
                    get_dom_raw_fn=get_dom_raw_fn,
                )

            chunk = due_records[chunk_start : chunk_start + ipc_chunk_size]
            end_dt = datetime.now(UTC) + timedelta(seconds=1)

            if callable(copy_range_fn):
                reqs = [
                    (rec, self.cursor_engine.suggested_overlap_start_utc(rec.instrument_id))
                    for rec in chunk
                ]

                def _fetch_chunk(
                    batch_reqs: list[tuple[Any, datetime]] = reqs,
                    end: datetime = end_dt,
                    precheck: bool = use_bg_precheck,
                ) -> list[tuple[Any, Any]]:
                    out: list[tuple[Any, Any]] = []
                    for r, start_dt in batch_reqs:
                        if precheck and self._last_tick_sig.get(r.instrument_id) is not None:
                            probe = get_raw_fn(r.broker_symbol)
                            if probe is not None:
                                sig = (
                                    probe.get("time_msc"),
                                    probe.get("bid"),
                                    probe.get("ask"),
                                    probe.get("last_raw"),
                                    probe.get("volume_integer"),
                                    probe.get("volume_real"),
                                    probe.get("flags"),
                                )
                                if self._last_tick_sig.get(r.instrument_id) == sig:
                                    self.metrics.inc("bg_copyticks_skipped_unchanged")
                                    out.append((r, []))
                                    continue
                                self._last_tick_sig[r.instrument_id] = sig
                        rows = copy_range_fn(r.broker_symbol, start_dt, end)
                        if precheck and rows:
                            last_r = rows[-1]
                            self._last_tick_sig[r.instrument_id] = (
                                last_r.get("time_msc"),
                                last_r.get("bid"),
                                last_r.get("ask"),
                                last_r.get("last_raw", last_r.get("last")),
                                last_r.get("volume_integer"),
                                last_r.get("volume_real"),
                                last_r.get("flags"),
                            )
                        out.append((r, rows))
                    return out

                chunk_results = await self._run_ipc_live(_fetch_chunk)
                cap_ms = int(time.time() * 1000)

                for rec, raw_rows in chunk_results or []:
                    inst_id = rec.instrument_id
                    accepted_cnt = 0
                    if raw_rows:
                        _tmp_bg_seq = itertools.count(1)
                        adv = self.cursor_engine.ingest_raw_ticks(
                            inst_id,
                            raw_rows,
                            seq_allocator=lambda _iid, _c=_tmp_bg_seq: next(_c),
                            capture_time_utc_ms=cap_ms,
                        )
                        for gap in adv.gaps:
                            gap_msg = build_gap(
                                feed_id=self.config.feed_id,
                                stream_epoch=self.stream_epoch,
                                instrument_id=inst_id,
                                from_source_time_ms=gap.from_source_time_ms,
                                to_source_time_ms=gap.to_source_time_ms,
                                reason=gap.reason,
                                recoverable=gap.recoverable,
                                evidence=gap.evidence,
                            )
                            if flush_outbound:
                                await send_fn(gap_msg)
                            if self.shadow_reporter is not None:
                                self.shadow_reporter.record_python_frame(gap_msg)
                            sent += 1
                        accepted = adv.accepted_events
                        if self.source_controller is not None:
                            accepted = self.source_controller.filter_and_record_events(
                                inst_id, accepted, source=self.source_controller.active_source
                            )
                        if accepted:
                            staged = [{k: v for k, v in ev.items() if k != "seq"} for ev in accepted]
                            seqs = self.journal.append_batch(inst_id, staged, now_utc_ms=cap_ms)
                            if self.source_controller is not None and seqs:
                                self.source_controller.record_published_seq(inst_id, seqs[-1])
                            self.metrics.inc("events_durable", len(accepted))
                            self.bar_tracker.note_tick_activity(inst_id)
                            accepted_cnt = len(accepted)
                    self.scheduler.record_poll(inst_id, accepted_cnt, now_mono=mono)
                    self.metrics.inc("background_polls")

                    if flush_outbound:
                        flushed = await self._flush_live_journal_v2(
                            send_fn,
                            instrument_ids=[inst_id],
                            max_batches=1,
                            now_mono=mono,
                        )
                        sent += flushed
                        if flushed > 0:
                            self.metrics.background_capture_to_send_ms.observe(
                                max(0.0, (time.time() * 1000.0) - cap_ms)
                            )
            elif callable(get_raw_fn):
                def _fetch_raw_chunk(batch_recs: list[Any] = chunk) -> list[tuple[Any, Any]]:
                    return [(r, get_raw_fn(r.broker_symbol)) for r in batch_recs]

                chunk_results = await self._run_ipc_live(_fetch_raw_chunk)
                cap_ms = int(time.time() * 1000)

                for rec, raw_tick in chunk_results or []:
                    inst_id = rec.instrument_id
                    accepted_cnt = 0
                    if raw_tick is not None:
                        sig = (
                            raw_tick.get("time_msc"),
                            raw_tick.get("bid"),
                            raw_tick.get("ask"),
                            raw_tick.get("last_raw"),
                            raw_tick.get("volume_integer"),
                            raw_tick.get("volume_real"),
                            raw_tick.get("flags"),
                        )
                        if self._last_tick_sig.get(inst_id) != sig:
                            ev = normalize_raw_tick(
                                seq=1,
                                capture_time_utc_ms=cap_ms,
                                bid=raw_tick.get("bid"),
                                ask=raw_tick.get("ask"),
                                last=raw_tick.get("last_raw", raw_tick.get("last")),
                                volume_integer=raw_tick.get("volume_integer"),
                                volume_real=raw_tick.get("volume_real"),
                                flags=raw_tick.get("flags"),
                                source_time_ms_raw=raw_tick.get("time_msc"),
                            )
                            filtered_single = (
                                self.source_controller.filter_and_record_events(
                                    inst_id, [ev], source=self.source_controller.active_source
                                )
                                if self.source_controller is not None
                                else [ev]
                            )
                            if filtered_single:
                                ev_clean = {k: v for k, v in filtered_single[0].items() if k != "seq"}
                                seq = self.journal.append(inst_id, ev_clean, now_utc_ms=cap_ms)
                                if self.source_controller is not None:
                                    self.source_controller.record_published_seq(inst_id, seq)
                                self.metrics.inc("events_captured")
                                self.metrics.inc("events_durable")
                                self.metrics.mark_symbol_received(inst_id)
                                self.bar_tracker.note_tick_activity(inst_id)
                                accepted_cnt = 1
                            self._last_tick_sig[inst_id] = sig
                    self.scheduler.record_poll(inst_id, accepted_cnt, now_mono=mono)
                    self.metrics.inc("background_polls")

                    if flush_outbound:
                        flushed = await self._flush_live_journal_v2(
                            send_fn,
                            instrument_ids=[inst_id],
                            max_batches=1,
                            now_mono=mono,
                        )
                        sent += flushed
                        if flushed > 0:
                            self.metrics.background_capture_to_send_ms.observe(
                                max(0.0, (time.time() * 1000.0) - cap_ms)
                            )

            await asyncio.sleep(0)

        # Interleave due ACTIVE instruments before authoritative bars & unacked flush
        if active_ids:
            sent += await self._drain_due_active_v2(
                rec_by_id,
                send_fn,
                copy_range_fn=copy_range_fn,
                get_raw_fn=get_raw_fn,
                get_dom_raw_fn=get_dom_raw_fn,
            )

        # Flush any remaining unacked journal instruments (LIVE first, then bounded Replay)
        if flush_outbound:
            sent += await self._flush_unacked_journal_v2(send_fn, max_batches=64, now_mono=mono)

        # 3. Bounded authoritative OHLCV bar_update reconciliation (CopyRates)
        if flush_outbound and include_bars:
            sent += await self.poll_authoritative_bars_v2(send_fn, now_mono=mono)

        # Final ACTIVE check if bar polling pushed past an active deadline
        if flush_outbound and active_ids:
            sent += await self._drain_due_active_v2(
                rec_by_id,
                send_fn,
                copy_range_fn=copy_range_fn,
                get_raw_fn=get_raw_fn,
                get_dom_raw_fn=get_dom_raw_fn,
            )

        q_depth, q_age = self.journal.queue_stats()
        self.metrics.set_gauge("queue_depth", q_depth)
        self.metrics.set_gauge("queue_oldest_age_ms", q_age)
        self.metrics.set_gauge("spool_rotations", self.journal.spool_rotations)
        self.metrics.full_scan_ms.observe((time.monotonic() - t0) * 1000.0)
        return sent

    async def poll_authoritative_bars_v2(
        self,
        send_fn: Any,
        *,
        now_utc_ms: int | None = None,
        now_mono: float | None = None,
        budget: int | None = None,
    ) -> int:
        """Fetch due authoritative CopyRates bars within bounded IPC budget and emit `bar_update` frames."""
        copy_v2_fn = getattr(self.adapter, "copy_rates_v2", None)
        copy_v1_fn = getattr(self.adapter, "copy_rates", None)
        if not callable(copy_v2_fn) and not callable(copy_v1_fn):
            return 0

        utc_ms = now_utc_ms if now_utc_ms is not None else int(time.time() * 1000)
        tasks = self.bar_tracker.collect_due_tasks(now_utc_ms=utc_ms, now_mono=now_mono, budget=budget)
        if not tasks:
            return 0

        sent = 0
        for task in tasks:
            rec = self.catalog.entries.get(task.instrument_id)
            if rec is None:
                continue
            broker_sym = rec.broker_symbol
            if callable(copy_v2_fn):
                raw_rates = await self._run_ipc_history(
                    lambda b=broker_sym, tf=task.timeframe, c=task.count: copy_v2_fn(b, tf, limit=c)
                )
            else:
                raw_rates = await self._run_ipc_history(
                    lambda b=broker_sym, tf=task.timeframe, c=task.count: copy_v1_fn(b, tf, limit=c)
                )
            if not raw_rates:
                continue
            through_seq = self.journal.latest_seq(rec.instrument_id)
            updates = self.bar_tracker.build_updates_from_rates(
                rec,
                task.timeframe,
                raw_rates,
                feed_id=self.config.feed_id,
                stream_epoch=self.stream_epoch,
                through_seq=through_seq if through_seq > 0 else None,
                now_utc_ms=utc_ms,
            )
            for bar_msg in updates:
                await send_fn(bar_msg)
                self.metrics.inc("bar_updates_sent")
                sent += 1
        return sent

    @staticmethod
    def _read_process_rss_mb() -> float | None:
        """Cross-platform RSS sampler (Linux /proc, Windows/Wine Win32 API, Unix resource). Never raises."""
        # 1. Windows / Wine native Win32 WorkingSetSize via ctypes
        if os.name == "nt" or sys.platform == "win32":
            with contextlib.suppress(Exception):
                import ctypes
                from ctypes import wintypes

                class _ProcessMemoryCounters(ctypes.Structure):
                    _fields_ = [
                        ("cb", wintypes.DWORD),
                        ("PageFaultCount", wintypes.DWORD),
                        ("PeakWorkingSetSize", ctypes.c_size_t),
                        ("WorkingSetSize", ctypes.c_size_t),
                        ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
                        ("QuotaPagedPoolUsage", ctypes.c_size_t),
                        ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
                        ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                        ("PagefileUsage", ctypes.c_size_t),
                        ("PeakPagefileUsage", ctypes.c_size_t),
                    ]

                counters = _ProcessMemoryCounters()
                counters.cb = ctypes.sizeof(counters)
                kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
                get_curr = kernel32.GetCurrentProcess
                get_curr.restype = ctypes.c_void_p
                hproc = get_curr()
                get_mem_info = getattr(kernel32, "K32GetProcessMemoryInfo", None)
                if get_mem_info is None:
                    get_mem_info = ctypes.windll.psapi.GetProcessMemoryInfo  # type: ignore[attr-defined]
                get_mem_info.argtypes = [ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD]
                get_mem_info.restype = wintypes.BOOL
                ok = get_mem_info(hproc, ctypes.byref(counters), counters.cb)
                if ok and counters.WorkingSetSize > 0:
                    return round(counters.WorkingSetSize / (1024.0 * 1024.0), 2)

        # 2. Linux /proc/self/statm (never assumes os.sysconf exists — e.g. Windows Python under Wine)
        with contextlib.suppress(Exception), open("/proc/self/statm", encoding="utf-8") as fh:
            parts = fh.read().split()
            if len(parts) >= 2:
                sysconf_fn = getattr(os, "sysconf", None)
                if callable(sysconf_fn):
                    page_size = int(sysconf_fn("SC_PAGE_SIZE"))
                else:
                    import mmap

                    page_size = int(getattr(mmap, "PAGESIZE", 4096))
                return round((int(parts[1]) * page_size) / (1024.0 * 1024.0), 2)

        # 3. POSIX resource fallback
        with contextlib.suppress(Exception):
            import resource

            ru = resource.getrusage(resource.RUSAGE_SELF)
            if ru.ru_maxrss > 0:
                divisor = (1024.0 * 1024.0) if sys.platform == "darwin" else 1024.0
                return round(float(ru.ru_maxrss) / divisor, 2)
        return None

    def _sample_process_telemetry(self) -> dict[str, Any]:
        """Collect process CPU/RAM/threads/tasks safely; telemetry errors NEVER disrupt the pipeline."""
        with contextlib.suppress(Exception):
            now_mono = time.monotonic()
            cpu_now = time.process_time()
            dt_mono = now_mono - self._last_proc_cpu_mono
            if dt_mono >= 0.25:
                dt_cpu = max(0.0, cpu_now - self._last_proc_cpu_sec)
                self._last_proc_cpu_pct = round((dt_cpu / dt_mono) * 100.0, 2)
                self._last_proc_cpu_sec = cpu_now
                self._last_proc_cpu_mono = now_mono

        rss_mb = self._read_process_rss_mb()

        active_tasks = 0
        with contextlib.suppress(Exception):
            active_tasks = len(asyncio.all_tasks())

        py_threads = 0
        with contextlib.suppress(Exception):
            py_threads = threading.active_count()

        return {
            "process_cpu_pct": self._last_proc_cpu_pct,
            "process_rss_mb": rss_mb,
            "python_threads": py_threads,
            "active_asyncio_tasks": active_tasks,
        }

    def build_heartbeat_v2(self) -> dict[str, Any]:
        q_depth, q_age = self.journal.queue_stats()
        ipc_state = (
            self.ipc_owner.ipc_state
            if self.ipc_owner
            else str(self.metrics.gauges.get("ipc_state", "CONNECTED"))
        )
        last_ipc = (
            self.ipc_owner.last_successful_ipc_utc_ms
            if self.ipc_owner
            else self.metrics.gauges.get("last_successful_ipc_utc_ms")
        )
        snap = self.metrics.snapshot()
        snap["journal_diagnostics"] = self.journal.diagnostic_snapshot()
        if self.native_bridge is not None:
            snap["native_bridge_diagnostics"] = self.native_bridge.diagnostic_snapshot()
        snap["process"] = self._sample_process_telemetry()
        return build_heartbeat(
            feed_id=self.config.feed_id,
            stream_epoch=self.stream_epoch,
            capture_state=str(self.metrics.gauges.get("capture_state", "RUNNING")),
            ipc_state=ipc_state,
            catalog_count=self.catalog.raw_count,
            last_successful_ipc_utc_ms=last_ipc,
            queue_depth=q_depth,
            queue_oldest_age_ms=q_age,
            latest_acked_seq=self.journal.latest_global_acked_seq(),
            metrics=snap,
        )

    async def _run_urgent_flusher(self, send_fn: Any) -> None:
        """Event-driven immediate push loop: wakes instantly on native tick/DOM arrival.

        Flushes ONLY control frames and strictly fresh LIVE ticks (zero Replay HOL blocking).
        """
        while not self._stop_event.is_set():
            await self._urgent_flush_event.wait()
            self._urgent_flush_event.clear()
            if self._stop_event.is_set():
                break
            if not self.config.is_v2_active:
                continue
            if (
                self.config.capture_mode == "native"
                and self.source_controller is not None
                and self.source_controller.active_source != "native"
            ):
                continue
            await self._flush_live_journal_v2(send_fn, max_batches=256)
            await self._flush_native_control_frames_v2(send_fn, max_frames=256)
            await self._flush_replay_journal_v2(send_fn, max_batches=8, time_budget_ms=10.0)

    async def run_forever(self) -> None:
        """Maintain a persistent WebSocket connection with exponential backoff and micro-loop streaming."""
        import websockets

        if self.native_bridge is not None:
            await self.native_bridge.start()

        backoff = self.config.reconnect_min_sec
        headers = {"X-MT5-Feeder-Key": self.config.api_key} if self.config.api_key else {}
        poll_interval_sec = max(0.005, self.config.poll_ms / 1000.0)

        try:
            while not self._stop_event.is_set():
                try:
                    async with websockets.connect(
                        self.config.ws_url,
                        additional_headers=headers,
                        ping_interval=self.config.heartbeat_sec,
                        ping_timeout=self.config.heartbeat_sec,
                        max_size=4 * 1024 * 1024,
                        compression=None,
                    ) as ws:
                        with contextlib.suppress(Exception):
                            transport = getattr(ws, "transport", None)
                            sock = transport.get_extra_info("socket") if transport is not None else None
                            if sock is not None:
                                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)

                        backoff = self.config.reconnect_min_sec
                        self._last_tick_sig.clear()
                        self._last_active_tick_sig.clear()
                        self._last_dom_sig.clear()
                        self._inflight_sent.clear()
                        self._replay_backoff.clear()
                        self._unacked_gap_notified.clear()
                        self.journal.reset_live_cursors()
                        self.bar_tracker.mark_reconnect()
                        logger.info(
                            "mt5_feeder: connected to %s (v2=%s, mode=%s)",
                            self.config.ws_url,
                            self.config.is_v2_active,
                            self.config.capture_mode,
                        )

                        send_lock = asyncio.Lock()

                        async def _send(
                            payload: dict[str, Any],
                            _lock: asyncio.Lock = send_lock,
                            _ws: Any = ws,
                        ) -> None:
                            raw = (
                                dumps_strict(payload)
                                if self.config.is_v2_active
                                else json.dumps(payload, allow_nan=False)
                            )
                            async with _lock:
                                await _ws.send(raw)

                        if self.config.is_v2_active:
                            await _send(
                                build_hello(
                                    feed_id=self.config.feed_id,
                                    stream_epoch=self.stream_epoch,
                                    catalog_revision=self.catalog.revision,
                                    implementation_version=self.config.implementation_version,
                                )
                            )
                            snap = self.catalog.to_snapshot_payload()
                            await _send(
                                build_catalog_snapshot(
                                    feed_id=self.config.feed_id,
                                    stream_epoch=self.stream_epoch,
                                    catalog_revision=snap["catalog_revision"],
                                    entries=snap["entries"],
                                    collisions=snap["collisions"],
                                    subscription_failures=snap["subscription_failures"],
                                    discovered_new_symbols=snap["discovered_new_symbols"],
                                )
                            )
                        else:
                            await _send(
                                {
                                    "type": "hello",
                                    "provider": PROVIDER_ID,
                                    "instrument_type": INSTRUMENT_TYPE,
                                    "read_only": True,
                                    "symbols": sorted(self.symbol_map.keys()),
                                    "symbol_map": self.symbol_map,
                                    "ts_ms": int(time.time() * 1000),
                                }
                            )

                        rpc_tasks: set[asyncio.Task[Any]] = set()
                        rpc_sem = asyncio.Semaphore(self._rpc_max_concurrent)
                        fast_cmds = frozenset(
                            {
                                "hello_ack",
                                "ack",
                                "subscribe_dom",
                                "unsubscribe_dom",
                                "subscribe_active",
                                "unsubscribe_active",
                                "active_subscriptions_sync",
                                "ping",
                                "pong",
                            }
                        )

                        async def _run_rpc_bg(
                            cmd_data: dict[str, Any],
                            send_cb: Any = _send,
                            _sem: asyncio.Semaphore = rpc_sem,
                        ) -> None:
                            async with _sem:
                                try:
                                    await self.handle_command(cmd_data, send_cb)
                                except asyncio.CancelledError:
                                    raise
                                except Exception as exc:  # noqa: BLE001
                                    logger.warning("mt5_feeder: background command error (%s)", exc)

                        async def _reader(
                            _fast_cmds: frozenset[str] = fast_cmds,
                            _rpc_tasks: set[asyncio.Task[Any]] = rpc_tasks,
                            _send_cb: Any = _send,
                        ) -> None:
                            async for raw in ws:
                                try:
                                    data = json.loads(raw)
                                except json.JSONDecodeError:
                                    continue
                                if not isinstance(data, dict):
                                    continue
                                cmd_type = str(data.get("type") or "").strip().lower()
                                if cmd_type in _fast_cmds:
                                    await self.handle_command(data, _send_cb)
                                else:
                                    if len(_rpc_tasks) >= self._rpc_max_concurrent * 4:
                                        self.metrics.inc("queue_overloaded_count")
                                        continue
                                    t = asyncio.create_task(_run_rpc_bg(data, _send_cb))
                                    _rpc_tasks.add(t)
                                    t.add_done_callback(_rpc_tasks.discard)

                        async def _urgent_flusher(_send_cb: Any = _send) -> None:
                            await self._run_urgent_flusher(_send_cb)

                        async def _bars_poller(_send_cb: Any = _send) -> None:
                            while not self._stop_event.is_set():
                                try:
                                    if self.config.is_v2_active:
                                        await self.poll_authoritative_bars_v2(_send_cb)
                                except asyncio.CancelledError:
                                    raise
                                except Exception as exc:
                                    if _is_connection_error(exc):
                                        # Socket is gone (e.g. 1012 service restart): fail the connection so the
                                        # supervisor loop reconnects, instead of spinning on a dead socket.
                                        raise
                                    logger.warning("mt5_feeder: background bars poller error (%s)", exc)
                                await asyncio.sleep(0.25)

                        async def _checkpoint_saver() -> None:
                            """Single bounded background writer for periodic journal checkpoints (zero polling loop wait)."""
                            while not self._stop_event.is_set():
                                await asyncio.sleep(15.0)
                                if self._stop_event.is_set():
                                    break
                                try:
                                    await asyncio.to_thread(self.journal.save_checkpoints)
                                except asyncio.CancelledError:
                                    raise
                                except (OSError, RuntimeError, ValueError) as exc:
                                    logger.warning("mt5_feeder: background checkpoint save error (%s)", exc)

                        async def _streamer() -> None:
                            last_hb = time.monotonic()
                            while not self._stop_event.is_set():
                                cycle_start = time.monotonic()
                                await self.poll_once(_send, include_bars=False)
                                now_m = time.monotonic()
                                if self.config.is_v2_active and (now_m - last_hb) >= self.config.heartbeat_sec:
                                    await _send(self.build_heartbeat_v2())
                                    last_hb = now_m
                                self.maybe_emit_shadow_report(now_mono=now_m)

                                # Cooperative deadline-driven sleep:
                                # - With active instruments: honor next_active_due with a 4ms cooperative floor so
                                #   Wine/MT5 IPC never enters a 0ms busy-loop (prevents 150k ctx/s & p99 spikes).
                                # - Without active instruments: always enforce at least 5ms pacing between cycles.
                                next_active_due = self.active_scheduler.time_until_next_due(now_mono=now_m)
                                elapsed = now_m - cycle_start
                                bg_rem = max(0.0, poll_interval_sec - elapsed)
                                if next_active_due is not None:
                                    sleep_for = max(0.004, min(poll_interval_sec, next_active_due))
                                else:
                                    sleep_for = max(0.005, bg_rem)
                                await asyncio.sleep(sleep_for)

                        reader_task = asyncio.create_task(_reader())
                        streamer_task = asyncio.create_task(_streamer())
                        checkpoint_task = asyncio.create_task(_checkpoint_saver())
                        active_tasks: set[asyncio.Task[Any]] = {reader_task, streamer_task, checkpoint_task}
                        if self.config.is_v2_active:
                            active_tasks.add(asyncio.create_task(_urgent_flusher()))
                            active_tasks.add(asyncio.create_task(_bars_poller()))
                        try:
                            done, _pending = await asyncio.wait(
                                active_tasks,
                                return_when=asyncio.FIRST_COMPLETED,
                            )
                        finally:
                            # Always (also on shutdown/cancel/error) cancel and DRAIN every task of this
                            # connection, retrieving exceptions, so no stale task keeps using a dead socket.
                            leftovers = [t for t in (*active_tasks, *rpc_tasks) if not t.done()]
                            for task in leftovers:
                                task.cancel()
                            await asyncio.gather(*active_tasks, *rpc_tasks, return_exceptions=True)
                        for task in done:
                            if not task.cancelled() and task.exception() is not None:
                                raise task.exception()  # type: ignore[misc]
                        # A task finished without error (e.g. reader saw clean close): reconnect.
                        raise ConnectionError("mt5_feeder: websocket session ended")
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # noqa: BLE001
                    self.journal.save_checkpoints()
                    jittered = backoff * (0.8 + 0.4 * random.random())
                    logger.warning("mt5_feeder: connection error (%s); reconnecting in %.2fs", exc, jittered)
                    # Continue capturing live MT5 ticks into OrderedJournal + persistent disk spool while offline
                    offline_deadline = time.monotonic() + jittered

                    async def _offline_noop_send(_payload: dict[str, Any]) -> None:
                        return None

                    while not self._stop_event.is_set():
                        rem = offline_deadline - time.monotonic()
                        if rem <= 0:
                            break
                        if self.config.is_v2_active:
                            with contextlib.suppress(Exception):
                                await self.poll_once(_offline_noop_send, include_bars=False, flush_outbound=False)
                        with contextlib.suppress(TimeoutError):
                            await asyncio.wait_for(
                                self._stop_event.wait(),
                                timeout=min(rem, max(0.05, poll_interval_sec)),
                            )
                    self.journal.save_checkpoints()
                    backoff = min(self.config.reconnect_max_sec, backoff * 2.0)
        finally:
            for t in list(self._bg_tasks):
                if not t.done():
                    t.cancel()
            if self._bg_tasks:
                await asyncio.gather(*list(self._bg_tasks), return_exceptions=True)
                self._bg_tasks.clear()
            self.journal.close()
            if self.native_bridge is not None:
                await self.native_bridge.stop()

    def stop(self) -> None:
        self._stop_event.set()
        self._urgent_flush_event.set()
        if self.ipc_owner is not None:
            self.ipc_owner.stop()


def main() -> None:
    logging.basicConfig(
        level=os.getenv("MT5_FEEDER_LOG_LEVEL", "INFO").upper(),
        format="%(asctime)s %(levelname)s [%(name)s] %(message)s",
        stream=sys.stdout,
    )
    cfg = FeederConfig.from_env()
    adapter = MT5ReadOnlyAdapter(cfg)
    if not adapter.connect():
        raise SystemExit(1)

    feeder = MT5MarketFeeder(cfg, adapter)
    feeder.init_symbols()

    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    for sig in (signal.SIGINT, signal.SIGTERM):
        with contextlib.suppress(NotImplementedError):
            loop.add_signal_handler(sig, feeder.stop)

    try:
        loop.run_until_complete(feeder.run_forever())
    finally:
        feeder.stop()
        adapter.shutdown()
        loop.close()


if __name__ == "__main__":
    main()
