from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import time
from collections import deque
from typing import Any

import httpx

from app.core.config import Settings
from app.core.symbols import canonical_asset_code
from app.core.ws_hub import ws_hub

logger = logging.getLogger(__name__)

# Binance Vision public endpoint (port 443, never geo-blocked on cloud VPS IPs)
BINANCE_VISION_WS_BASE = "wss://data-stream.binance.vision/stream?streams="
OKX_PUBLIC_WS_URL = "wss://ws.okx.com/ws/v5/public"
ALPACA_IEX_WS_URL = "wss://stream.data.alpaca.markets/v2/iex"
ITICK_FX_WS_URL = "wss://api-free.itick.org/forex"
ITICK_REST_BASE = "https://api-free.itick.org"
TIINGO_FX_WS_URL = "wss://api.tiingo.com/fx"
SIFTINGIO_WS_URL = "wss://ws.sifting.io/v1/stream"

BINANCE_STREAMS: dict[str, str] = {
    "btcusdt": "BTCUSD",
    "ethusdt": "ETHUSD",
    "solusdt": "SOLUSD",
    "bnbusdt": "BNBUSD",
    "xrpusdt": "XRPUSD",
    "adausdt": "ADAUSD",
    "dogeusdt": "DOGEUSD",
    "tonusdt": "TONUSD",
    "ltcusdt": "LTCUSD",
    "avaxusdt": "AVAXUSD",
    "linkusdt": "LINKUSD",
    "dotusdt": "DOTUSD",
    "suiusdt": "SUIUSD",
    "paxgusdt": "PAXGUSD",
}

OKX_SPOT_INSTS: dict[str, str] = {
    "BTC-USDT": "BTCUSD",
    "ETH-USDT": "ETHUSD",
    "SOL-USDT": "SOLUSD",
    "AVAX-USDT": "AVAXUSD",
    "XRP-USDT": "XRPUSD",
    "DOGE-USDT": "DOGEUSD",
}

TIINGO_FX_TICKERS: dict[str, str] = {
    "xauusd": "XAUUSD",
    "xagusd": "XAGUSD",
    "eurusd": "EURUSD",
    "gbpusd": "GBPUSD",
    "usdjpy": "USDJPY",
    "usdchf": "USDCHF",
    "usdcad": "USDCAD",
    "audusd": "AUDUSD",
    "nzdusd": "NZDUSD",
    "eurgbp": "EURGBP",
    "eurjpy": "EURJPY",
    "gbpjpy": "GBPJPY",
    "audjpy": "AUDJPY",
    "euraud": "EURAUD",
    "eurchf": "EURCHF",
}

ITICK_FX_CODES: dict[str, str] = {
    "XAUUSD": "XAUUSD",
    "XAGUSD": "XAGUSD",
    "USOIL": "USOIL",
    "UKOIL": "UKOIL",
    "NATGAS": "NGAS",
    "EURUSD": "EURUSD",
    "GBPUSD": "GBPUSD",
    "USDJPY": "USDJPY",
    "USDCHF": "USDCHF",
    "USDCAD": "USDCAD",
    "AUDUSD": "AUDUSD",
    "NZDUSD": "NZDUSD",
}

SIFTINGIO_SYMBOL_MAP: dict[str, str] = {
    "XAUUSD": "XAUUSD",
    "XAGUSD": "XAGUSD",
    "WTIUSD": "USOIL",
    "UKOUSD": "UKOIL",
    "NATGAS": "NGAS",
}

_KNOWN_ETFS: set[str] = {
    "SPY",
    "QQQ",
    "VOO",
    "VTI",
    "IWM",
    "DIA",
    "SCHD",
    "VYM",
    "JEPI",
    "JEPQ",
    "TLT",
    "IEF",
    "HYG",
    "GLD",
    "SLV",
    "USO",
    "XLF",
    "XLK",
    "XLE",
    "XLV",
    "SMH",
    "VNQ",
    "EEM",
}

_COMMODITY_SET: set[str] = {"XAUUSD", "XAGUSD", "USOIL", "UKOIL", "NGAS", "NATGAS", "COPPER", "PLATINUM", "PALLADIUM"}
_CASH_INDEX_SET: set[str] = {
    "USTEC",
    "US500",
    "US30",
    "DE40",
    "UK100",
    "JP225",
    "FR40",
    "EU50",
    "HK50",
    "DXY",
    "US10Y",
    "VIX",
    "GVZ",
    "OVX",
}

_YAHOO_QUOTE_MAP: dict[str, str] = {
    "XAUUSD": "GC=F",
    "XAGUSD": "SI=F",
    "USTEC": "^NDX",
    "US500": "^GSPC",
    "US30": "^DJI",
    "DE40": "^GDAXI",
    "UK100": "^FTSE",
    "JP225": "^N225",
    "DXY": "DX-Y.NYB",
    "US10Y": "^TNX",
    "VIX": "^VIX",
    "USOIL": "CL=F",
    "UKOIL": "BZ=F",
    "NGAS": "NG=F",
    "EURUSD": "EURUSD=X",
    "GBPUSD": "GBPUSD=X",
    "USDJPY": "JPY=X",
    "USDCHF": "CHF=X",
    "AUDUSD": "AUDUSD=X",
    "USDCAD": "CAD=X",
    "NZDUSD": "NZDUSD=X",
}

_CRYPTO_CANON_SET = set(BINANCE_STREAMS.values())
_FX_METAL_SET = set(TIINGO_FX_TICKERS.values())
_INDEX_COMMODITY_SET = _COMMODITY_SET | _CASH_INDEX_SET

_HTTP_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    )
}


def classify_instrument_type(sym: str) -> str:
    """Classify canonical symbol into normalized instrument_type."""
    s = (sym or "").strip().upper()
    if s in _COMMODITY_SET:
        return "commodity"
    if s in _CASH_INDEX_SET:
        return "cash_index"
    if s in _FX_METAL_SET:
        return "forex"
    if s in _KNOWN_ETFS:
        return "etf"
    if s in _CRYPTO_CANON_SET or (s.endswith(("USD", "USDT", "USDC")) and len(s) > 4):
        return "spot"
    return "spot"


def _is_us_equity_symbol(sym: str) -> bool:
    if sym in _CRYPTO_CANON_SET or sym in _FX_METAL_SET or sym in _INDEX_COMMODITY_SET:
        return False
    if sym.endswith("USD") or sym.endswith("USDT") or sym.endswith("USDC"):
        return False
    return 1 <= len(sym) <= 5 and sym.isalpha()


def _estimate_half_spread(sym: str, price: float) -> float:
    if price <= 0:
        return 0.0
    if sym in ("XAUUSD", "XAGUSD"):
        return max(0.01, round(price * 0.00004, 4))
    if sym in _INDEX_COMMODITY_SET:
        return max(0.01, round(price * 0.00005, 4))
    if price < 10:
        return 0.00005
    return max(0.01, round(price * 0.0001, 4))


SYMBOL_STATUS_TRANSPORT_DOWN = "TRANSPORT_DOWN"
SYMBOL_STATUS_IPC_DOWN = "IPC_DOWN"
SYMBOL_STATUS_UNKNOWN = "UNKNOWN"
SYMBOL_STATUS_LIVE = "LIVE"
SYMBOL_STATUS_STALE = "STALE"
SYMBOL_STATUS_CLOSED = "CLOSED"
SYMBOL_STATUS_DELAYED = "DELAYED"

_MIN_VALID_EPOCH_MS = 946_684_800_000  # 2000-01-01T00:00:00Z
_MAX_FUTURE_SKEW_MS = 60_000  # 60s clock skew tolerance
_TICK_FLAG_BUY = 32
_TICK_FLAG_SELL = 64


def _normalize_provider_key(provider: str | None) -> str:
    p = (provider or "").strip().lower()
    if p in ("mt5", "mt5_exness", "exness"):
        return "mt5_exness"
    if p in ("binance", "binance_vision", "binance_ws"):
        return "binance_vision"
    if p in ("okx", "okx_public"):
        return "okx_public"
    if p in ("capital", "capital_com", "capitalcom"):
        return "capital_com"
    if p in ("tiingo", "tiingo_fx"):
        return "tiingo_fx"
    if p in ("alpaca", "alpaca_iex"):
        return "alpaca_iex"
    return p


class ServerMarketWsHub:
    """Subscription-aware multi-asset real-time WebSocket & on-demand market hub:
    - Streams ONLY symbols with active /ws/market subscribers (zero all-market flood)
    - Provider-isolated state & rings keyed by `(provider_id, instrument_id)` (WP3)
    - Monotonic latest guard (backfill/replay never rolls back fresher state)
    - Separate `quote_direction` vs confirmed `trade_side`, truthful per-symbol statuses
    - Binance Vision WS (:443) + OKX Public WS (:443) + Futures Liquidations -> Crypto (ticks, L2 DOM, liquidations)
    - iTick Free WS (`wss://api-free.itick.org/forex`) -> Gold, Silver, Forex, Commodities (env-configured)
    - Tiingo FX WS (`wss://api.tiingo.com/fx`) -> In-memory live Forex Top-of-Book quotes ONLY (never archived to DB)
    - Alpaca IEX WS (`wss://stream.data.alpaca.markets/v2/iex`) -> Up to 30 real US Equities/ETFs (NO proxies)
    - Optional SiftingIO WS -> 5-symbol LRU pool (XAUUSD, XAGUSD, WTIUSD->USOIL, UKOUSD->UKOIL, NATGAS)
    """

    _MAX_SYMBOL_CACHE = 512
    _MAX_EMIT_CACHE = 1024
    _MAX_PROVIDER_KEYS = 2048
    _EMIT_TTL_SEC = 600.0
    _TICK_STATE_TTL_SEC = 3600.0
    _ORDERBOOK_TTL_SEC = 600.0
    _PRUNE_INTERVAL_SEC = 60.0

    def __init__(self) -> None:
        self._tasks: list[asyncio.Task[None]] = []
        self._stop_event = asyncio.Event()
        self._last_emit: dict[str, float] = {}
        self._pending_emit: dict[str, tuple[str, str, dict[str, Any]]] = {}
        self._pending_emit_timers: dict[str, asyncio.TimerHandle] = {}
        self._last_ring: dict[str, float] = {}
        self._last_live_tick_at: dict[str, float] = {}
        self._prev_mid: dict[str, float] = {}
        self._tick_ring: dict[str, deque[dict[str, Any]]] = {}
        self._orderbook_cache: dict[str, dict[str, Any]] = {}
        self._orderbook_updated_at: dict[str, float] = {}
        self._writer_prio: dict[str, tuple[int, float]] = {}
        self._pending_outlier: dict[str, tuple[float, int]] = {}
        # WP3: Provider-isolated state keyed strictly by (provider_id, instrument_id)
        self._provider_tick_rings: dict[tuple[str, str], deque[dict[str, Any]]] = {}
        self._provider_latest: dict[tuple[str, str], dict[str, Any]] = {}
        self._provider_latest_watermark: dict[tuple[str, str], tuple[str, int | None, int | None]] = {}
        self._provider_prev_mid: dict[tuple[str, str], float] = {}
        self._provider_orderbook: dict[tuple[str, str], dict[str, Any]] = {}
        self._provider_orderbook_updated_at: dict[tuple[str, str], float] = {}
        self._provider_last_mono: dict[tuple[str, str], float] = {}
        self._provider_canon_to_inst: dict[tuple[str, str], str] = {}
        self._last_prune_at: float = 0.0
        self._tiingo_key: str = ""
        self._tiingo_fx_ws_url: str = TIINGO_FX_WS_URL
        self._alpaca_key: str = ""
        self._alpaca_secret: str = ""
        self._alpaca_iex_ws_url: str = ALPACA_IEX_WS_URL
        self._alpaca_endpoint: str = "https://paper-api.alpaca.markets/v2"
        self._itick_key: str = ""
        self._itick_rest_base: str = ITICK_REST_BASE
        self._itick_fx_ws_url: str = ITICK_FX_WS_URL
        self._siftingio_key: str = ""
        self._siftingio_ws_url: str = SIFTINGIO_WS_URL
        self._okx_public_ws_url: str = OKX_PUBLIC_WS_URL
        self._finnhub_key: str = ""
        self._provider_telemetry: dict[str, dict[str, Any]] = {}

    def reset_provider_state_for_tests(self) -> None:
        """Clear provider-isolated and legacy caches for deterministic unit tests."""
        self._provider_tick_rings.clear()
        self._provider_latest.clear()
        self._provider_latest_watermark.clear()
        self._provider_prev_mid.clear()
        self._provider_orderbook.clear()
        self._provider_orderbook_updated_at.clear()
        self._provider_last_mono.clear()
        self._provider_canon_to_inst.clear()
        self._tick_ring.clear()
        self._orderbook_cache.clear()
        self._orderbook_updated_at.clear()
        self._prev_mid.clear()
        self._last_live_tick_at.clear()
        self._writer_prio.clear()
        self._pending_outlier.clear()
        self._last_emit.clear()
        for handle in self._pending_emit_timers.values():
            handle.cancel()
        self._pending_emit_timers.clear()
        self._pending_emit.clear()
        self._last_ring.clear()

    def prune_caches(self, now_mono: float | None = None) -> int:
        """Evict expired/unsubscribed entries and enforce bounded max sizes without touching active/MT5 symbols."""
        now = time.monotonic() if now_mono is None else now_mono
        self._last_prune_at = now
        active_syms = set(ws_hub.active_market_symbols())
        evicted = 0

        # 1. TTL eviction on emit/ring throttle maps
        for m in (self._last_emit, self._last_ring):
            stale_keys = [k for k, ts in m.items() if (now - ts) > self._EMIT_TTL_SEC]
            for k in stale_keys:
                m.pop(k, None)
                evicted += 1
            if len(m) > self._MAX_EMIT_CACHE:
                excess = len(m) - self._MAX_EMIT_CACHE
                for k, _ in sorted(m.items(), key=lambda kv: kv[1])[:excess]:
                    m.pop(k, None)
                    evicted += 1

        # 2. TTL + max-size eviction on orderbook cache (skip active subscribed symbols)
        stale_ob = [
            sym
            for sym, ts in self._orderbook_updated_at.items()
            if sym not in active_syms and (now - ts) > self._ORDERBOOK_TTL_SEC
        ]
        for sym in stale_ob:
            self._orderbook_updated_at.pop(sym, None)
            self._orderbook_cache.pop(sym, None)
            evicted += 1
        if len(self._orderbook_cache) > self._MAX_SYMBOL_CACHE:
            candidates = sorted(
                (
                    (sym, self._orderbook_updated_at.get(sym, 0.0))
                    for sym in self._orderbook_cache
                    if sym not in active_syms
                ),
                key=lambda kv: kv[1],
            )
            excess = len(self._orderbook_cache) - self._MAX_SYMBOL_CACHE
            for sym, _ in candidates[:excess]:
                self._orderbook_cache.pop(sym, None)
                self._orderbook_updated_at.pop(sym, None)
                evicted += 1

        # 3. TTL + max-size eviction on per-symbol tick state (_last_live_tick_at, _prev_mid, _tick_ring, _writer_prio)
        stale_syms = [
            sym
            for sym, ts in self._last_live_tick_at.items()
            if sym not in active_syms and (now - ts) > self._TICK_STATE_TTL_SEC
        ]
        for sym in stale_syms:
            self._last_live_tick_at.pop(sym, None)
            self._prev_mid.pop(sym, None)
            self._tick_ring.pop(sym, None)
            self._writer_prio.pop(sym, None)
            self._pending_outlier.pop(sym, None)
            evicted += 1

        if len(self._last_live_tick_at) > self._MAX_SYMBOL_CACHE:
            candidates = sorted(
                ((sym, ts) for sym, ts in self._last_live_tick_at.items() if sym not in active_syms),
                key=lambda kv: kv[1],
            )
            excess = len(self._last_live_tick_at) - self._MAX_SYMBOL_CACHE
            for sym, _ in candidates[:excess]:
                self._last_live_tick_at.pop(sym, None)
                self._prev_mid.pop(sym, None)
                self._tick_ring.pop(sym, None)
                self._writer_prio.pop(sym, None)
                self._pending_outlier.pop(sym, None)
                evicted += 1

        # Keep _prev_mid / _tick_ring bounded even if populated directly
        for sym_map in (self._prev_mid, self._tick_ring):
            if len(sym_map) > self._MAX_SYMBOL_CACHE:
                candidates = sorted(
                    ((sym, self._last_live_tick_at.get(sym, 0.0)) for sym in sym_map if sym not in active_syms),
                    key=lambda kv: kv[1],
                )
                excess = len(sym_map) - self._MAX_SYMBOL_CACHE
                for sym, _ in candidates[:excess]:
                    sym_map.pop(sym, None)
                    evicted += 1

        return evicted

    def _maybe_prune_caches(self, now_mono: float) -> None:
        if (
            (now_mono - self._last_prune_at) >= self._PRUNE_INTERVAL_SEC
            or len(self._last_emit) > self._MAX_EMIT_CACHE
            or len(self._orderbook_cache) > self._MAX_SYMBOL_CACHE
            or len(self._last_live_tick_at) > self._MAX_SYMBOL_CACHE
        ):
            self.prune_caches(now_mono)

    def _update_provider_telemetry(
        self,
        provider: str,
        *,
        status: str | None = None,
        inc_reconnect: bool = False,
        latency_ms: int | None = None,
        got_message: bool = False,
    ) -> None:
        rec = self._provider_telemetry.setdefault(
            provider,
            {
                "provider_status": "idle",
                "last_message_at": None,
                "reconnect_count": 0,
                "latency_ms": None,
            },
        )
        if status is not None:
            rec["provider_status"] = status
        if inc_reconnect:
            rec["reconnect_count"] = int(rec.get("reconnect_count") or 0) + 1
        if got_message:
            rec["last_message_at"] = int(time.time() * 1000)
            rec["provider_status"] = "connected"
        if latency_ms is not None and latency_ms >= 0:
            rec["latency_ms"] = int(latency_ms)

    _TICK_EMIT_INTERVAL_SEC = 0.016       # 60 FPS cap for live subscribed ticks
    _ORDERBOOK_EMIT_INTERVAL_SEC = 0.033  # 30 FPS cap for live subscribed L2 orderbook

    def _cancel_pending_emits(self) -> None:
        for handle in self._pending_emit_timers.values():
            handle.cancel()
        self._pending_emit_timers.clear()
        self._pending_emit.clear()

    def _flush_pending_emit(self, key: str) -> None:
        self._pending_emit_timers.pop(key, None)
        item = self._pending_emit.pop(key, None)
        if item is None:
            return
        symbol, event_type, payload = item
        if not ws_hub.has_market_subscriber(symbol):
            return
        self._last_emit[key] = time.monotonic()
        try:
            loop = asyncio.get_running_loop()
            loop.create_task(ws_hub.broadcast(event_type, payload))
        except RuntimeError:
            pass

    async def _emit_throttled(
        self,
        key: str,
        symbol: str,
        event_type: str,
        payload: dict[str, Any],
        min_interval: float = _TICK_EMIT_INTERVAL_SEC,
    ) -> None:
        """60 FPS trailing-edge coalesced broadcast: immediate on leading edge, never drops the latest frame."""
        if not ws_hub.has_market_subscriber(symbol):
            return
        now = time.monotonic()
        prev = self._last_emit.get(key, 0.0)
        elapsed = now - prev
        if elapsed >= min_interval:
            pending_handle = self._pending_emit_timers.pop(key, None)
            if pending_handle is not None:
                pending_handle.cancel()
            self._pending_emit.pop(key, None)
            self._last_emit[key] = now
            await ws_hub.broadcast(event_type, payload)
            return
        # Store exact latest frame and schedule trailing-edge flush at end of the 16ms/33ms frame
        self._pending_emit[key] = (symbol, event_type, payload)
        if key not in self._pending_emit_timers:
            delay = max(0.001, min_interval - elapsed)
            try:
                loop = asyncio.get_running_loop()
                self._pending_emit_timers[key] = loop.call_later(delay, self._flush_pending_emit, key)
            except RuntimeError:
                pass

    async def publish_tick(self, entry: dict[str, Any] | None, min_interval: float = 0.016) -> None:
        """Broadcast an already recorded tick entry to /ws/market subscribers (used by external adapters)."""
        if not entry:
            return
        canon = str(entry.get("symbol") or "")
        if canon:
            await self._emit_throttled(f"tk:{canon}", canon, "tick", entry, min_interval)

    def get_provider_telemetry(self) -> dict[str, dict[str, Any]]:
        return {k: dict(v) for k, v in self._provider_telemetry.items()}

    def _allow_emit(self, key: str, symbol: str, min_interval: float = 0.016) -> bool:
        if not ws_hub.has_market_subscriber(symbol):
            return False
        now = time.monotonic()
        prev = self._last_emit.get(key, 0.0)
        if now - prev < min_interval:
            return False
        self._last_emit[key] = now
        return True

    @staticmethod
    def _source_priority(source: str) -> int:
        s = (source or "").lower()
        if s == "mt5_exness":
            return 0
        if s in ("binance_vision", "binance"):
            return 1
        if s == "bybit":
            return 2
        if s in ("okx_public", "okx"):
            return 3
        if s == "capital_com":
            return 4
        if s in (
            "itick_free",
            "tiingo_fx",
            "tiingo",
            "alpaca_iex",
            "siftingio",
            "kraken",
            "finnhub",
            "live",
        ):
            return 5
        return 9

    def _is_older_than_watermark(
        self,
        key: tuple[str, str],
        *,
        stream_epoch: str,
        seq: int | None,
        source_time_ms: int | None,
        is_replay: bool,
    ) -> bool:
        """Return True if an incoming event must NOT roll back the latest state for `(provider_id, instrument_id)`."""
        cur = self._provider_latest_watermark.get(key)
        if cur is None:
            return False
        cur_epoch, cur_seq, cur_src_ms = cur
        if is_replay:
            # Replay/backfill NEVER rolls back fresher live state
            if (
                stream_epoch
                and cur_epoch
                and stream_epoch == cur_epoch
                and seq is not None
                and cur_seq is not None
                and seq <= cur_seq
            ):
                return True
            if source_time_ms is not None and cur_src_ms is not None and source_time_ms <= cur_src_ms:
                return True
            # Even if timestamps are missing on replay, do not overwrite an existing live watermark
            if cur_src_ms is not None:
                return True
        if stream_epoch and cur_epoch and stream_epoch == cur_epoch:
            if seq is not None and cur_seq is not None and seq < cur_seq:
                return True
        elif seq is None and source_time_ms is not None and cur_src_ms is not None and source_time_ms < cur_src_ms:
            return True
        return False

    def record_tick(
        self,
        symbol: str,
        bid: float,
        ask: float,
        *,
        bid_size: float | None = 1.0,
        ask_size: float | None = 1.0,
        source: str = "live",
        min_interval: float = 0.22,
        ts_ms: int | None = None,
        instrument_type: str | None = None,
        instrument_id: str | None = None,
        stream_epoch: str = "",
        seq: int | None = None,
        is_replay: bool = False,
        trade_side: str | None = None,
        flags: int | None = None,
        last: float | None = None,
        last_raw: float | None = None,
        volume_integer: int | None = None,
        volume_real: float | None = None,
        quality_flags: list[str] | None = None,
        size_available: bool | None = None,
        source_time_utc_ms: int | None = None,
        received_time_utc_ms: int | None = None,
    ) -> dict[str, Any] | None:
        canon = canonical_asset_code(symbol) or symbol.strip().upper()
        if not canon or bid <= 0:
            return None
        eff_ask = ask if ask >= bid else bid
        now_mono = time.monotonic()

        prov_key = _normalize_provider_key(source) or "live"
        inst_key = (instrument_id or canon).strip() or canon
        state_key = (prov_key, inst_key)

        mid = (bid + eff_ask) / 2.0
        received_ms = int(received_time_utc_ms) if received_time_utc_ms else int(time.time() * 1000)

        # Preserve raw source timestamp without ever fabricating `now()` on missing/invalid timestamps
        raw_src_ms: int | None = int(ts_ms) if ts_ms is not None and int(ts_ms) > 0 else None
        qflags = list(quality_flags or [])
        timestamp_valid = False
        if raw_src_ms is not None:
            if _MIN_VALID_EPOCH_MS <= raw_src_ms <= (received_ms + _MAX_FUTURE_SKEW_MS):
                timestamp_valid = True
            else:
                if "invalid_timestamp" not in qflags:
                    qflags.append("invalid_timestamp")
        else:
            if "missing_timestamp" not in qflags:
                qflags.append("missing_timestamp")

        eff_src_utc_ms = (
            source_time_utc_ms
            if source_time_utc_ms is not None
            else (raw_src_ms if timestamp_valid else None)
        )
        age_ms = (received_ms - eff_src_utc_ms) if eff_src_utc_ms is not None else None
        latency_est = age_ms if (age_ms is not None and 0 <= age_ms <= 600_000) else None
        is_stale = bool((not timestamp_valid) or (age_ms is not None and age_ms > 15_000))
        is_delayed = bool(source in ("stooq_live", "history_seed", "cache") or not timestamp_valid)

        # Derive quote_direction strictly from this provider's previous mid (never cross-provider!)
        prov_prev = self._provider_prev_mid.get(state_key)
        if prov_prev is None:
            quote_direction: str | None = None
        elif mid > prov_prev:
            quote_direction = "up"
        elif mid < prov_prev:
            quote_direction = "down"
        else:
            quote_direction = "unchanged"

        # Confirmed trade_side ONLY from explicit parameter or broker trade flags (NEVER inferred from mid)
        confirmed_trade_side: str | None = trade_side if trade_side in ("buy", "sell") else None
        if confirmed_trade_side is None and flags is not None:
            has_buy = bool(int(flags) & _TICK_FLAG_BUY)
            has_sell = bool(int(flags) & _TICK_FLAG_SELL)
            if has_buy and not has_sell:
                confirmed_trade_side = "buy"
            elif has_sell and not has_buy:
                confirmed_trade_side = "sell"

        # Legacy V1 `side` preserved for backwards compatibility with existing V1 consumers
        legacy_side = confirmed_trade_side or ("sell" if quote_direction == "down" else "buy")

        # Truthful sizes: never fabricate 1.0 when size_available is explicitly False
        eff_bid_size = None if size_available is False else bid_size
        eff_ask_size = None if size_available is False else ask_size

        older_than_latest = self._is_older_than_watermark(
            state_key,
            stream_epoch=stream_epoch,
            seq=seq,
            source_time_ms=raw_src_ms,
            is_replay=is_replay,
        )

        entry: dict[str, Any] = {
            "ts_ms": raw_src_ms if raw_src_ms is not None else received_ms,
            "symbol": canon,
            "instrument_id": inst_key,
            "bid": bid,
            "ask": eff_ask,
            "price": mid,
            "bid_size": eff_bid_size,
            "ask_size": eff_ask_size,
            "size_available": size_available if size_available is not None else (eff_bid_size is not None),
            "side": legacy_side,
            "quote_direction": quote_direction,
            "trade_side": confirmed_trade_side,
            "source": source,
            "provider": source,
            "provider_id": prov_key,
            "instrument_type": instrument_type or classify_instrument_type(canon),
            "source_timestamp": raw_src_ms,
            "source_time_ms_raw": raw_src_ms,
            "source_time_utc_ms": eff_src_utc_ms,
            "received_timestamp": received_ms,
            "received_time_utc_ms": received_ms,
            "timestamp_valid": timestamp_valid,
            "is_delayed": is_delayed,
            "is_stale": is_stale,
            "is_replay": is_replay,
            "quality_flags": qflags,
        }
        if stream_epoch:
            entry["stream_epoch"] = stream_epoch
        if seq is not None:
            entry["seq"] = int(seq)
        if flags is not None:
            entry["flags"] = int(flags)
        if last is not None:
            entry["last"] = last
        if last_raw is not None:
            entry["last_raw"] = last_raw
        if volume_integer is not None:
            entry["volume_integer"] = int(volume_integer)
        if volume_real is not None:
            entry["volume_real"] = float(volume_real)

        # Always update provider-isolated ring & latest (respecting monotonic latest guard)
        if source != "mt5_live":
            prov_ring = self._provider_tick_rings.get(state_key)
            if prov_ring is None:
                prov_ring = deque(maxlen=500)
                self._provider_tick_rings[state_key] = prov_ring
            prov_ring.append(entry)
            self._provider_canon_to_inst[(prov_key, canon)] = inst_key
            self._provider_last_mono[state_key] = now_mono
            if not older_than_latest:
                self._provider_latest[state_key] = entry
                self._provider_latest_watermark[state_key] = (stream_epoch, seq, raw_src_ms)
                self._provider_prev_mid[state_key] = mid

        # Auto/Legacy canonical ring & sticky primary logic (never rolls back on replay/older events)
        prev = self._prev_mid.get(canon)
        if source != "mt5_live":
            prio = self._source_priority(source)
            primary_map: dict[str, tuple[int, float]] = getattr(self, "_writer_prio", {})
            if not hasattr(self, "_writer_prio"):
                self._writer_prio = primary_map
            last_prio_entry = primary_map.get(canon)
            if last_prio_entry is not None:
                last_prio, last_ts = last_prio_entry
                if prio > last_prio and (now_mono - last_ts) < 15.0:
                    return None

            # Smart Outlier Guard: reject single-tick >15% spike from non-primary source;
            # accept immediately if 2 consecutive ticks confirm the new level
            outlier_map: dict[str, tuple[float, int]] = getattr(self, "_pending_outlier", {})
            if not hasattr(self, "_pending_outlier"):
                self._pending_outlier = outlier_map
            if not older_than_latest and prev is not None and prev > 0 and prio > 1:
                jump = abs(mid - prev) / prev
                if jump > 0.15:
                    pending = outlier_map.get(canon)
                    if pending is not None and abs(mid - pending[0]) / max(pending[0], 1e-9) <= 0.05:
                        outlier_map.pop(canon, None)
                    else:
                        outlier_map[canon] = (mid, 1)
                        return None
                else:
                    outlier_map.pop(canon, None)

            if min_interval > 0:
                eff_ring_interval = (
                    min(min_interval, self._TICK_EMIT_INTERVAL_SEC)
                    if ws_hub.has_market_subscriber(canon)
                    else min_interval
                )
                if now_mono - self._last_ring.get(canon, 0.0) < eff_ring_interval:
                    return None
                self._last_ring[canon] = now_mono

            if not older_than_latest:
                if (
                    last_prio_entry is None
                    or prio <= last_prio_entry[0]
                    or (now_mono - last_prio_entry[1]) >= 15.0
                ):
                    primary_map[canon] = (prio, now_mono)
                self._last_live_tick_at[canon] = now_mono
                self._prev_mid[canon] = mid
            self._update_provider_telemetry(source, got_message=True, latency_ms=latency_est)
            buf = self._tick_ring.get(canon)
            if buf is None:
                buf = deque(maxlen=500)
                self._tick_ring[canon] = buf
            buf.append(entry)
        else:
            if min_interval > 0:
                if now_mono - self._last_ring.get(f"mt5:{canon}", 0.0) < min_interval:
                    return None
                self._last_ring[f"mt5:{canon}"] = now_mono
            mt5_rings: dict[str, deque[dict[str, Any]]] = getattr(self, "_mt5_live_tick_ring", {})
            if not hasattr(self, "_mt5_live_tick_ring"):
                self._mt5_live_tick_ring = mt5_rings
            mt5_buf = mt5_rings.get(canon)
            if mt5_buf is None:
                mt5_buf = deque(maxlen=300)
                mt5_rings[canon] = mt5_buf
            mt5_buf.append(entry)
            mt5_last: dict[str, float] = getattr(self, "_mt5_live_last_at", {})
            if not hasattr(self, "_mt5_live_last_at"):
                self._mt5_live_last_at = mt5_last
            mt5_last[canon] = now_mono
        self._maybe_prune_caches(now_mono)
        return entry

    def get_latest_quote(
        self,
        provider_id: str,
        instrument_or_symbol: str,
    ) -> dict[str, Any] | None:
        """Return monotonic latest tick for an explicit `(provider_id, instrument_id)` without cross-provider bleed."""
        prov_key = _normalize_provider_key(provider_id)
        if not prov_key:
            return None
        raw = instrument_or_symbol.strip()
        if (prov_key, raw) in self._provider_latest:
            return self._provider_latest[(prov_key, raw)]
        canon = canonical_asset_code(raw) or raw.upper()
        inst_id = self._provider_canon_to_inst.get((prov_key, canon), canon)
        return self._provider_latest.get((prov_key, inst_id))

    def get_symbol_status(
        self,
        provider_id: str,
        instrument_or_symbol: str,
        *,
        transport_up: bool = True,
        ipc_up: bool = True,
        stale_sec: int = 15,
        market_closed: bool = False,
        now_ms: int | None = None,
    ) -> dict[str, Any]:
        """Compute honest per-symbol status separating transport, IPC, timestamp validity, and market freshness."""
        cur_ms = int(now_ms) if now_ms is not None else int(time.time() * 1000)
        latest = self.get_latest_quote(provider_id, instrument_or_symbol)

        if not transport_up:
            transport_state = SYMBOL_STATUS_TRANSPORT_DOWN
        elif not ipc_up:
            transport_state = SYMBOL_STATUS_IPC_DOWN
        else:
            transport_state = "UP"

        if latest is None:
            market_state = SYMBOL_STATUS_CLOSED if market_closed else SYMBOL_STATUS_UNKNOWN
            effective = transport_state if transport_state != "UP" else market_state
            return {
                "status": effective,
                "transport_status": transport_state,
                "market_status": market_state,
                "last_source_time_ms": None,
                "last_received_time_ms": None,
                "age_ms": None,
                "timestamp_valid": False,
            }

        ts_valid = bool(latest.get("timestamp_valid", False))
        src_ms = latest.get("source_time_ms_raw")
        rx_ms = latest.get("received_time_utc_ms")
        age_ms = (cur_ms - int(src_ms)) if (ts_valid and src_ms is not None) else None

        if not ts_valid:
            market_state = SYMBOL_STATUS_STALE
        elif market_closed:
            market_state = SYMBOL_STATUS_CLOSED
        elif age_ms is not None and age_ms > max(3, int(stale_sec)) * 1000:
            market_state = SYMBOL_STATUS_STALE
        elif latest.get("is_delayed"):
            market_state = SYMBOL_STATUS_DELAYED
        else:
            market_state = SYMBOL_STATUS_LIVE

        effective = transport_state if transport_state != "UP" else market_state
        return {
            "status": effective,
            "transport_status": transport_state,
            "market_status": market_state,
            "last_source_time_ms": src_ms,
            "last_received_time_ms": rx_ms,
            "age_ms": age_ms,
            "timestamp_valid": ts_valid,
        }

    def get_recent_ticks(
        self,
        symbol: str,
        limit: int = 160,
        *,
        provider: str | None = None,
        instrument_id: str | None = None,
    ) -> list[dict[str, Any]]:
        """Provider-first tick history query (filters by provider BEFORE applying limit)."""
        canon = canonical_asset_code(symbol) or symbol.strip().upper()
        prov_key = _normalize_provider_key(provider)
        if prov_key and prov_key != "auto":
            inst = (instrument_id or "").strip()
            if inst and (prov_key, inst) in self._provider_tick_rings:
                return list(self._provider_tick_rings[(prov_key, inst)])[-limit:]
            mapped_inst = self._provider_canon_to_inst.get((prov_key, canon), canon)
            buf = self._provider_tick_rings.get((prov_key, mapped_inst))
            if not buf:
                return []
            return list(buf)[-limit:]
        buf = self._tick_ring.get(canon)
        if not buf:
            return []
        return list(buf)[-limit:]

    def get_mt5_live_recent_ticks(self, symbol: str, limit: int = 160) -> list[dict[str, Any]]:
        canon = canonical_asset_code(symbol) or symbol.strip().upper()
        mt5_rings: dict[str, deque[dict[str, Any]]] = getattr(self, "_mt5_live_tick_ring", {})
        buf = mt5_rings.get(canon)
        if not buf:
            return []
        return list(buf)[-limit:]

    def has_fresh_mt5_live(self, symbol: str | None = None, max_age_sec: float = 120.0) -> bool:
        """Return True if ExnessPanelBridge (mt5_live) delivered a tick within max_age_sec."""
        mt5_last: dict[str, float] = getattr(self, "_mt5_live_last_at", {})
        if not mt5_last:
            return False
        now_mono = time.monotonic()
        if symbol is None:
            return any((now_mono - ts) <= max_age_sec for ts in mt5_last.values())
        canon = canonical_asset_code(symbol) or symbol.strip().upper()
        ts = mt5_last.get(canon)
        return bool(ts is not None and (now_mono - ts) <= max_age_sec)

    def get_latest_orderbook(
        self,
        symbol: str,
        *,
        provider: str | None = None,
        instrument_id: str | None = None,
    ) -> dict[str, Any] | None:
        canon = canonical_asset_code(symbol) or symbol.strip().upper()
        prov_key = _normalize_provider_key(provider)
        if prov_key and prov_key != "auto":
            inst = (instrument_id or "").strip()
            if inst and (prov_key, inst) in self._provider_orderbook:
                return self._provider_orderbook[(prov_key, inst)]
            mapped_inst = self._provider_canon_to_inst.get((prov_key, canon), canon)
            return self._provider_orderbook.get((prov_key, mapped_inst))
        return self._orderbook_cache.get(canon)

    def set_orderbook(
        self,
        symbol: str,
        payload: dict[str, Any],
        *,
        provider: str | None = None,
        instrument_id: str | None = None,
    ) -> None:
        canon = canonical_asset_code(symbol) or symbol.strip().upper()
        if canon:
            now_mono = time.monotonic()
            prov_key = _normalize_provider_key(provider or str(payload.get("provider") or payload.get("source") or ""))
            inst_key = (instrument_id or str(payload.get("instrument_id") or "") or canon).strip() or canon
            if prov_key:
                self._provider_orderbook[(prov_key, inst_key)] = payload
                self._provider_orderbook_updated_at[(prov_key, inst_key)] = now_mono
                self._provider_canon_to_inst[(prov_key, canon)] = inst_key
            self._orderbook_cache[canon] = payload
            self._orderbook_updated_at[canon] = now_mono
            self._maybe_prune_caches(now_mono)

    def is_mt5_primary_for(self, symbol: str) -> bool:
        """Return True ONLY if MT5 Exness Feeder actually delivered a live tick for this symbol within the last 20s."""
        canon = canonical_asset_code(symbol) or symbol.strip().upper()
        if not canon:
            return False
        primary_map: dict[str, tuple[int, float]] = getattr(self, "_writer_prio", {})
        entry = primary_map.get(canon)
        return bool(entry is not None and entry[0] == 0 and (time.monotonic() - entry[1]) < 20.0)

    async def start(self, settings: Settings | None = None) -> None:
        if self._tasks:
            return
        self._tiingo_key = (settings.tiingo_api_key if settings else "").strip()
        self._tiingo_fx_ws_url = (
            settings.tiingo_fx_ws_url if settings else TIINGO_FX_WS_URL
        ).strip() or TIINGO_FX_WS_URL
        self._alpaca_key = (settings.alpaca_api_key if settings else "").strip()
        self._alpaca_secret = (settings.alpaca_api_secret if settings else "").strip()
        self._alpaca_endpoint = (
            settings.alpaca_endpoint if settings else "https://paper-api.alpaca.markets/v2"
        ).strip() or "https://paper-api.alpaca.markets/v2"
        self._alpaca_iex_ws_url = (
            settings.alpaca_iex_ws_url if settings else ALPACA_IEX_WS_URL
        ).strip() or ALPACA_IEX_WS_URL
        # Strictly enforce port 443 for OKX public WSS (strip any deprecated :8443)
        raw_okx = (settings.okx_public_ws_url if settings else OKX_PUBLIC_WS_URL).strip() or OKX_PUBLIC_WS_URL
        self._okx_public_ws_url = raw_okx.replace(":8443", "")
        self._finnhub_key = (settings.finnhub_api_key if settings else "").strip()
        self._stop_event.clear()
        self._tasks = [
            asyncio.create_task(self._run_binance_vision_loop()),
            asyncio.create_task(self._run_okx_public_loop()),
            asyncio.create_task(self._run_binance_liquidations_loop()),
            asyncio.create_task(self._run_on_demand_quote_loop()),
        ]
        if self._tiingo_key:
            self._tasks.append(asyncio.create_task(self._run_tiingo_fx_loop(self._tiingo_key)))
        if self._alpaca_key and self._alpaca_secret:
            self._tasks.append(asyncio.create_task(self._run_alpaca_iex_ws_loop(self._alpaca_key, self._alpaca_secret)))
        logger.info(
            "market_ws_hub: started collectors (binance=on, okx=on, tiingo=%s, alpaca=%s)",
            bool(self._tiingo_key),
            bool(self._alpaca_key and self._alpaca_secret),
        )

    async def stop(self) -> None:
        self._stop_event.set()
        self._cancel_pending_emits()
        tasks = list(self._tasks)
        self._tasks.clear()
        for t in tasks:
            t.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await t

    async def _run_binance_vision_loop(self) -> None:
        import websockets

        stream_parts: list[str] = []
        for s in BINANCE_STREAMS:
            stream_parts.append(f"{s}@bookTicker")
            stream_parts.append(f"{s}@depth10@100ms")
        url = f"{BINANCE_VISION_WS_BASE}{'/'.join(stream_parts)}"

        backoff = 2.0
        while not self._stop_event.is_set():
            try:
                async with websockets.connect(url, ping_interval=20, ping_timeout=20) as ws:
                    logger.info("market_ws_hub: connected to Binance Vision WS (%d symbols)", len(BINANCE_STREAMS))
                    backoff = 2.0
                    async for raw in ws:
                        if self._stop_event.is_set():
                            break
                        if not isinstance(raw, str):
                            continue
                        try:
                            msg = json.loads(raw)
                        except json.JSONDecodeError:
                            continue
                        stream = str(msg.get("stream") or "")
                        data = msg.get("data")
                        if not isinstance(data, dict) or "@" not in stream:
                            continue
                        base_sym = stream.split("@", 1)[0].lower()
                        mapped = BINANCE_STREAMS.get(base_sym)
                        if not mapped:
                            continue

                        targets = [mapped]
                        if mapped == "PAXGUSD" and not self._tiingo_key:
                            targets.append("XAUUSD")

                        if stream.endswith("@bookTicker"):
                            bid = float(data.get("b") or 0.0)
                            ask = float(data.get("a") or 0.0)
                            bid_sz = float(data.get("B") or 1.0)
                            ask_sz = float(data.get("A") or 1.0)
                            if bid > 0 and ask > 0:
                                for canon in targets:
                                    entry = self.record_tick(
                                        canon,
                                        bid,
                                        ask,
                                        bid_size=bid_sz,
                                        ask_size=ask_sz,
                                        source="binance_vision",
                                    )
                                    if entry:
                                        await self._emit_throttled(
                                            f"tk:{canon}", canon, "tick", entry, self._TICK_EMIT_INTERVAL_SEC
                                        )
                                    elif ws_hub.has_provider_subscriber(canon, "binance"):
                                        eff_ask = ask if ask >= bid else bid
                                        mid = (bid + eff_ask) / 2.0
                                        now_ms = int(time.time() * 1000)
                                        await self._emit_throttled(
                                            f"tk:binance:{canon}",
                                            canon,
                                            "tick",
                                            {
                                                "ts_ms": now_ms,
                                                "symbol": canon,
                                                "bid": bid,
                                                "ask": eff_ask,
                                                "price": round(mid, 5),
                                                "bid_size": bid_sz,
                                                "ask_size": ask_sz,
                                                "side": "buy",
                                                "source": "binance_vision",
                                                "provider": "binance_vision",
                                                "instrument_type": "crypto_spot",
                                                "is_delayed": False,
                                            },
                                            self._TICK_EMIT_INTERVAL_SEC,
                                        )
                        elif "@depth" in stream:
                            raw_bids = data.get("bids") or []
                            raw_asks = data.get("asks") or []
                            if raw_bids or raw_asks:
                                bids_list = [[float(p), float(q)] for p, q in raw_bids[:8]]
                                asks_list = [[float(p), float(q)] for p, q in raw_asks[:8]]
                                for canon in targets:
                                    mt5_primary = self.is_mt5_primary_for(canon)
                                    if mt5_primary and not ws_hub.has_provider_subscriber(canon, "binance"):
                                        continue
                                    ob_payload = {
                                        "symbol": canon,
                                        "bids": bids_list,
                                        "asks": asks_list,
                                        "source": "binance_vision",
                                    }
                                    if not mt5_primary:
                                        self._orderbook_cache[canon] = ob_payload
                                    emit_key = f"ob:binance:{canon}" if mt5_primary else f"ob:{canon}"
                                    await self._emit_throttled(
                                        emit_key, canon, "orderbook", ob_payload, self._ORDERBOOK_EMIT_INTERVAL_SEC
                                    )
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self._update_provider_telemetry("binance_vision", status="reconnecting", inc_reconnect=True)
                logger.warning("market_ws_hub: Binance Vision WS error (%s); reconnecting in %.0fs", exc, backoff)
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(self._stop_event.wait(), timeout=backoff)
                backoff = min(30.0, backoff * 2.0)

    async def _run_okx_public_loop(self) -> None:
        """OKX public crypto WebSocket strictly on standard port 443 (`wss://ws.okx.com/ws/v5/public`)."""
        import websockets

        backoff = 3.0
        args = [{"channel": "tickers", "instId": inst} for inst in OKX_SPOT_INSTS]
        while not self._stop_event.is_set():
            try:
                ws_url = self._okx_public_ws_url.replace(":8443", "")
                async with websockets.connect(ws_url, ping_interval=20, ping_timeout=20) as ws:
                    await ws.send(json.dumps({"op": "subscribe", "args": args}))
                    self._update_provider_telemetry("okx_public", status="connected")
                    logger.info("market_ws_hub: connected to OKX Public WS (%s, %d symbols)", ws_url, len(args))
                    backoff = 3.0
                    async for raw in ws:
                        if self._stop_event.is_set():
                            break
                        if not isinstance(raw, str):
                            continue
                        try:
                            msg = json.loads(raw)
                        except json.JSONDecodeError:
                            continue
                        rows = msg.get("data")
                        if not isinstance(rows, list):
                            continue
                        for row in rows:
                            if not isinstance(row, dict):
                                continue
                            inst_id = str(row.get("instId") or "")
                            canon = OKX_SPOT_INSTS.get(inst_id)
                            if not canon:
                                continue
                            bid = float(row.get("bidPx") or row.get("last") or 0.0)
                            ask = float(row.get("askPx") or bid)
                            bid_sz = float(row.get("bidSz") or 1.0)
                            ask_sz = float(row.get("askSz") or 1.0)
                            ts_ms = int(row.get("ts") or 0) or None
                            if bid > 0:
                                entry = self.record_tick(
                                    canon,
                                    bid,
                                    ask if ask >= bid else bid,
                                    bid_size=bid_sz,
                                    ask_size=ask_sz,
                                    source="okx_public",
                                    min_interval=0.25,
                                    ts_ms=ts_ms,
                                )
                                if entry:
                                    await self._emit_throttled(
                                        f"tk:{canon}", canon, "tick", entry, self._TICK_EMIT_INTERVAL_SEC
                                    )
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self._update_provider_telemetry("okx_public", status="reconnecting", inc_reconnect=True)
                logger.warning("market_ws_hub: OKX Public WS error (%s); reconnecting in %.0fs", exc, backoff)
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(self._stop_event.wait(), timeout=backoff)
                backoff = min(30.0, backoff * 2.0)

    async def _run_itick_fx_loop(self, api_key: str) -> None:
        """iTick Free WebSocket (`wss://api-free.itick.org/forex`) for live Gold, Silver, Forex & Commodities."""
        import websockets

        backoff = 3.0
        params_str = ",".join(f"{code}$GB" for code in ITICK_FX_CODES)
        while not self._stop_event.is_set():
            try:
                async with websockets.connect(
                    self._itick_fx_ws_url,
                    additional_headers={"token": api_key},
                    ping_interval=25,
                    ping_timeout=20,
                ) as ws:
                    await ws.send(json.dumps({"ac": "subscribe", "params": params_str, "types": "quote"}))
                    self._update_provider_telemetry("itick_free", status="connected")
                    logger.info("market_ws_hub: connected to iTick Free FX WS (%s)", self._itick_fx_ws_url)
                    backoff = 3.0
                    async for raw in ws:
                        if self._stop_event.is_set():
                            break
                        if not isinstance(raw, str):
                            continue
                        try:
                            msg = json.loads(raw)
                        except json.JSONDecodeError:
                            continue
                        if not isinstance(msg, dict):
                            continue
                        # Automatic graceful backoff if free quota is exhausted
                        if msg.get("code") in (429, 403) or "limit" in str(msg.get("msg") or "").lower():
                            self._update_provider_telemetry("itick_free", status="quota_limited")
                            raise RuntimeError(f"iTick quota/auth response: {msg.get('msg') or msg.get('code')}")
                        data = msg.get("data")
                        if not isinstance(data, dict):
                            continue
                        raw_code = str(data.get("s") or data.get("code") or "").split("$", 1)[0].upper()
                        canon = ITICK_FX_CODES.get(raw_code)
                        if not canon:
                            continue
                        bid = float(data.get("bp") or data.get("ld") or data.get("p") or 0.0)
                        ask = float(data.get("ap") or bid)
                        ts_raw = int(data.get("t") or 0)
                        ts_ms = ts_raw if ts_raw > 1_000_000_000_000 else (ts_raw * 1000 if ts_raw > 0 else None)
                        if bid > 0:
                            entry = self.record_tick(
                                canon,
                                bid,
                                ask if ask >= bid else bid,
                                bid_size=float(data.get("bv") or 1.0),
                                ask_size=float(data.get("av") or 1.0),
                                source="itick_free",
                                min_interval=0.2,
                                ts_ms=ts_ms,
                            )
                            if entry:
                                await self._emit_throttled(
                                    f"tk:{canon}", canon, "tick", entry, self._TICK_EMIT_INTERVAL_SEC
                                )
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self._update_provider_telemetry("itick_free", status="reconnecting", inc_reconnect=True)
                logger.warning("market_ws_hub: iTick Free WS error (%s); reconnecting in %.0fs", exc, backoff)
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(self._stop_event.wait(), timeout=backoff)
                backoff = min(60.0, backoff * 2.0)

    async def _run_siftingio_loop(self, api_key: str) -> None:
        """Optional SiftingIO WS adapter with 5-symbol LRU pool (XAUUSD, XAGUSD, WTIUSD, UKOUSD, NATGAS)."""
        import websockets

        backoff = 4.0
        lru_pool = list(SIFTINGIO_SYMBOL_MAP.keys())[:5]
        while not self._stop_event.is_set():
            try:
                async with websockets.connect(
                    self._siftingio_ws_url,
                    additional_headers={"Authorization": f"Bearer {api_key}"},
                    ping_interval=25,
                    ping_timeout=20,
                ) as ws:
                    await ws.send(json.dumps({"action": "subscribe", "symbols": lru_pool}))
                    self._update_provider_telemetry("siftingio", status="connected")
                    backoff = 4.0
                    async for raw in ws:
                        if self._stop_event.is_set():
                            break
                        if not isinstance(raw, str):
                            continue
                        try:
                            msg = json.loads(raw)
                        except json.JSONDecodeError:
                            continue
                        if not isinstance(msg, dict):
                            continue
                        sym_in = str(msg.get("symbol") or "").upper()
                        canon = SIFTINGIO_SYMBOL_MAP.get(sym_in)
                        if not canon:
                            continue
                        bid = float(msg.get("bid") or msg.get("price") or 0.0)
                        ask = float(msg.get("ask") or bid)
                        if bid > 0:
                            entry = self.record_tick(
                                canon,
                                bid,
                                ask if ask >= bid else bid,
                                source="siftingio",
                                min_interval=0.25,
                            )
                            if entry:
                                await self._emit_throttled(
                                    f"tk:{canon}", canon, "tick", entry, self._TICK_EMIT_INTERVAL_SEC
                                )
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self._update_provider_telemetry("siftingio", status="reconnecting", inc_reconnect=True)
                logger.warning("market_ws_hub: SiftingIO WS error (%s); reconnecting in %.0fs", exc, backoff)
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(self._stop_event.wait(), timeout=backoff)
                backoff = min(60.0, backoff * 2.0)

    async def _run_tiingo_fx_loop(self, api_key: str) -> None:
        """Tiingo FX Firehose WS (`wss://api.tiingo.com/fx`) strictly in-memory for live quotes only."""
        import websockets

        backoff = 2.0
        tickers = list(TIINGO_FX_TICKERS.keys())
        while not self._stop_event.is_set():
            try:
                async with websockets.connect(self._tiingo_fx_ws_url, ping_interval=25, ping_timeout=20) as ws:
                    await ws.send(
                        json.dumps(
                            {
                                "eventName": "subscribe",
                                "authorization": api_key,
                                "eventData": {"thresholdLevel": 5, "tickers": tickers},
                            }
                        )
                    )
                    self._update_provider_telemetry("tiingo_fx", status="connected")
                    logger.info("market_ws_hub: connected to Tiingo FX Live WS (%d FX/Metals symbols)", len(tickers))
                    backoff = 2.0
                    async for raw in ws:
                        if self._stop_event.is_set():
                            break
                        if not isinstance(raw, str):
                            continue
                        try:
                            msg = json.loads(raw)
                        except json.JSONDecodeError:
                            continue
                        if msg.get("messageType") != "A":
                            continue
                        arr = msg.get("data")
                        if not isinstance(arr, list) or len(arr) < 8 or arr[0] != "Q":
                            continue
                        tk_sym = str(arr[1] or "").lower()
                        canon = TIINGO_FX_TICKERS.get(tk_sym)
                        if not canon:
                            continue
                        bid_sz = float(arr[3] or 1.0)
                        bid = float(arr[4] or 0.0)
                        ask_sz = float(arr[6] or 1.0)
                        ask = float(arr[7] or 0.0)
                        if bid > 0 and ask > 0:
                            entry = self.record_tick(
                                canon,
                                bid,
                                ask,
                                bid_size=bid_sz,
                                ask_size=ask_sz,
                                source="tiingo_fx",
                                min_interval=0.18,
                            )
                            if entry:
                                await self._emit_throttled(
                                    f"tk:{canon}", canon, "tick", entry, self._TICK_EMIT_INTERVAL_SEC
                                )
                            elif ws_hub.has_provider_subscriber(canon, "tiingo"):
                                eff_ask = ask if ask >= bid else bid
                                await self._emit_throttled(
                                    f"tk:tiingo:{canon}",
                                    canon,
                                    "tick",
                                    {
                                        "ts_ms": int(time.time() * 1000),
                                        "symbol": canon,
                                        "bid": bid,
                                        "ask": eff_ask,
                                        "price": round((bid + eff_ask) / 2.0, 5),
                                        "bid_size": bid_sz,
                                        "ask_size": ask_sz,
                                        "side": "buy",
                                        "source": "tiingo_fx",
                                        "provider": "tiingo_fx",
                                        "instrument_type": "fx_spot",
                                        "is_delayed": False,
                                    },
                                    self._TICK_EMIT_INTERVAL_SEC,
                                )
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self._update_provider_telemetry("tiingo_fx", status="reconnecting", inc_reconnect=True)
                logger.warning("market_ws_hub: Tiingo FX WS error (%s); reconnecting in %.0fs", exc, backoff)
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(self._stop_event.wait(), timeout=backoff)
                backoff = min(30.0, backoff * 2.0)

    async def _run_alpaca_iex_ws_loop(self, api_key: str, api_secret: str) -> None:
        """Single backend owner of Alpaca IEX WebSocket strictly for up to 30 genuine US Equities / ETFs.

        Alpaca Free plan allows only 1 concurrent WebSocket connection per API key; `equity_ws_bridge`
        never connects to Alpaca IEX when this loop is active.
        """
        from datetime import datetime

        import websockets

        def _iso_to_sec(raw_ts: Any) -> int:
            if isinstance(raw_ts, (int, float)):
                return int(raw_ts // 1000 if raw_ts > 1e12 else raw_ts)
            if isinstance(raw_ts, str) and raw_ts:
                with contextlib.suppress(ValueError):
                    return int(datetime.fromisoformat(raw_ts.replace("Z", "+00:00")).timestamp())
            return int(time.time())

        backoff = 3.0
        while not self._stop_event.is_set():
            # Only connect to Alpaca WS while at least one genuine US equity/ETF symbol is actively subscribed
            active_eq = {s for s in ws_hub.active_market_symbols() if _is_us_equity_symbol(s)}
            if not active_eq:
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(self._stop_event.wait(), timeout=1.5)
                continue

            try:
                async with websockets.connect(self._alpaca_iex_ws_url, ping_interval=20, ping_timeout=20) as ws:
                    # 1. Read welcome message
                    _ = await asyncio.wait_for(ws.recv(), timeout=10.0)
                    # 2. Authenticate and verify response
                    await ws.send(json.dumps({"action": "auth", "key": api_key, "secret": api_secret}))
                    auth_raw = await asyncio.wait_for(ws.recv(), timeout=10.0)
                    auth_msgs = json.loads(auth_raw) if isinstance(auth_raw, str) else []
                    if isinstance(auth_msgs, list) and any(
                        isinstance(m, dict) and m.get("T") == "error" for m in auth_msgs
                    ):
                        raise RuntimeError(f"Alpaca auth/connection error: {auth_msgs}")

                    self._update_provider_telemetry("alpaca_iex", status="connected")
                    subscribed: set[str] = set()
                    backoff = 3.0

                    async def _sync_subs(sock: Any, subs: set[str]) -> None:
                        while not self._stop_event.is_set():
                            # Enforce Alpaca Basic/IEX 30-symbol cap on genuine US stocks & ETFs only
                            eq_syms = sorted(s for s in ws_hub.active_market_symbols() if _is_us_equity_symbol(s))
                            wanted = set(eq_syms[:30])
                            to_add = sorted(wanted - subs)
                            to_rem = sorted(subs - wanted)
                            if to_add:
                                await sock.send(
                                    json.dumps(
                                        {
                                            "action": "subscribe",
                                            "quotes": to_add,
                                            "trades": to_add,
                                            "bars": to_add,
                                            "updatedBars": to_add,
                                        }
                                    )
                                )
                                subs.update(to_add)
                            if to_rem:
                                await sock.send(
                                    json.dumps(
                                        {
                                            "action": "unsubscribe",
                                            "quotes": to_rem,
                                            "trades": to_rem,
                                            "bars": to_rem,
                                            "updatedBars": to_rem,
                                        }
                                    )
                                )
                                subs.difference_update(to_rem)
                            await asyncio.sleep(1.0)

                    sync_task = asyncio.create_task(_sync_subs(ws, subscribed))
                    try:
                        async for raw in ws:
                            if self._stop_event.is_set():
                                break
                            if not isinstance(raw, str):
                                continue
                            try:
                                frames = json.loads(raw)
                            except json.JSONDecodeError:
                                continue
                            if not isinstance(frames, list):
                                continue
                            for item in frames:
                                if not isinstance(item, dict):
                                    continue
                                t_type = item.get("T")
                                if t_type == "error":
                                    raise RuntimeError(f"Alpaca stream error: {item}")
                                sym = str(item.get("S") or "").strip().upper()
                                if not sym or not _is_us_equity_symbol(sym):
                                    continue
                                if self.is_mt5_primary_for(sym):
                                    continue
                                if t_type == "q":
                                    bid = float(item.get("bp") or 0.0)
                                    ask = float(item.get("ap") or bid)
                                    bsz = float(item.get("bs") or 1.0)
                                    asz = float(item.get("as") or 1.0)
                                    if bid > 0:
                                        entry = self.record_tick(
                                            sym,
                                            bid,
                                            ask if ask >= bid else bid,
                                            bid_size=bsz,
                                            ask_size=asz,
                                            source="alpaca_iex",
                                            min_interval=0.15,
                                        )
                                        if entry:
                                            await self._emit_throttled(
                                                f"tk:{sym}", sym, "tick", entry, self._TICK_EMIT_INTERVAL_SEC
                                            )
                                elif t_type == "t":
                                    px = float(item.get("p") or 0.0)
                                    sz = float(item.get("s") or 1.0)
                                    if px > 0:
                                        hs = _estimate_half_spread(sym, px)
                                        entry = self.record_tick(
                                            sym,
                                            round(px - hs, 4),
                                            round(px + hs, 4),
                                            bid_size=sz,
                                            ask_size=sz,
                                            source="alpaca_iex",
                                            min_interval=0.15,
                                        )
                                        if entry:
                                            await self._emit_throttled(
                                                f"tk:{sym}", sym, "tick", entry, self._TICK_EMIT_INTERVAL_SEC
                                            )
                                elif t_type in ("b", "u"):
                                    close = float(item.get("c") or 0.0)
                                    if close > 0:
                                        await ws_hub.broadcast(
                                            "bar_update",
                                            {
                                                "symbol": sym,
                                                "time": _iso_to_sec(item.get("t")),
                                                "open": float(item.get("o") or close),
                                                "high": float(item.get("h") or close),
                                                "low": float(item.get("l") or close),
                                                "close": close,
                                                "volume": float(item.get("v") or 0.0),
                                                "source": "alpaca_iex",
                                            },
                                        )
                    finally:
                        sync_task.cancel()
                        with contextlib.suppress(asyncio.CancelledError):
                            await sync_task
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self._update_provider_telemetry("alpaca_iex", status="reconnecting", inc_reconnect=True)
                logger.warning("market_ws_hub: Alpaca IEX WS error (%s); reconnecting in %.0fs", exc, backoff)
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(self._stop_event.wait(), timeout=backoff)
                backoff = min(30.0, backoff * 2.0)

    async def _fetch_on_demand_quote(
        self,
        http: httpx.AsyncClient,
        sym: str,
    ) -> tuple[float, float, float, float, str] | None:
        """Fetch latest Bid/Ask for subscribed symbol (NO Alpaca ETF substitution for indices/commodities)."""
        # 1. US Equities & ETFs via Alpaca Latest Quote REST (strictly genuine equities/ETFs only)
        if _is_us_equity_symbol(sym) and self._alpaca_key and self._alpaca_secret:
            try:
                r = await http.get(
                    f"https://data.alpaca.markets/v2/stocks/{sym}/quotes/latest",
                    params={"feed": "iex"},
                    headers={
                        "APCA-API-KEY-ID": self._alpaca_key,
                        "APCA-API-SECRET-KEY": self._alpaca_secret,
                    },
                )
                if r.status_code == 200:
                    q = r.json().get("quote") or {}
                    bp = float(q.get("bp") or 0.0)
                    ap = float(q.get("ap") or bp)
                    if bp > 0:
                        return bp, max(bp, ap), float(q.get("bs") or 1.0), float(q.get("as") or 1.0), "alpaca_iex"
            except Exception:
                pass

        # 2. US Equities via Finnhub REST quote
        if _is_us_equity_symbol(sym) and self._finnhub_key:
            try:
                r = await http.get(
                    "https://finnhub.io/api/v1/quote",
                    params={"symbol": sym, "token": self._finnhub_key},
                )
                if r.status_code == 200:
                    px = float(r.json().get("c") or 0.0)
                    if px > 0:
                        hs = _estimate_half_spread(sym, px)
                        return round(px - hs, 4), round(px + hs, 4), 1.0, 1.0, "finnhub"
            except Exception:
                pass

        # 3. Any Crypto pair via Binance Vision bookTicker REST
        if sym.endswith("USD") and sym not in _FX_METAL_SET and sym not in _COMMODITY_SET:
            pair = f"{sym[:-3]}USDT"
            try:
                r = await http.get("https://data-api.binance.vision/api/v3/ticker/bookTicker", params={"symbol": pair})
                if r.status_code == 200:
                    d = r.json()
                    bp = float(d.get("bidPrice") or 0.0)
                    ap = float(d.get("askPrice") or bp)
                    if bp > 0:
                        return (
                            bp,
                            max(bp, ap),
                            float(d.get("bidQty") or 1.0),
                            float(d.get("askQty") or 1.0),
                            "binance_vision",
                        )
            except Exception:
                pass

        return None

    async def _run_on_demand_quote_loop(self) -> None:
        """Streams live ticks ONLY for currently subscribed symbols that have no active WS tick in last 2s."""
        from app.core.http_pool import get_shared_http_client

        http = get_shared_http_client()
        while not self._stop_event.is_set():
            now_mono = time.monotonic()
            self._maybe_prune_caches(now_mono)
            active_syms = ws_hub.active_market_symbols()
            if not active_syms:
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(self._stop_event.wait(), timeout=1.0)
                continue

            for sym in list(active_syms):
                if self._stop_event.is_set():
                    break
                # Skip if a direct WS stream (Binance / Tiingo / Alpaca WS) already delivered a tick < 2.2s ago
                if now_mono - self._last_live_tick_at.get(sym, 0.0) < 2.2:
                    continue
                quote = await self._fetch_on_demand_quote(http, sym)
                if quote is not None:
                    bid, ask, bsz, asz, src = quote
                    entry = self.record_tick(
                        sym,
                        bid,
                        ask,
                        bid_size=bsz,
                        ask_size=asz,
                        source=src,
                        min_interval=0.5,
                    )
                    if entry and ws_hub.has_market_subscriber(sym):
                        await ws_hub.broadcast("tick", entry)

            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(self._stop_event.wait(), timeout=2.0)

    async def _run_binance_liquidations_loop(self) -> None:
        import websockets

        url = "wss://fstream.binance.com/ws/!forceOrder@arr"
        backoff = 3.0
        while not self._stop_event.is_set():
            try:
                async with websockets.connect(url, ping_interval=25, ping_timeout=20) as ws:
                    logger.info("market_ws_hub: connected to Binance Futures Liquidations WS")
                    backoff = 3.0
                    async for raw in ws:
                        if self._stop_event.is_set():
                            break
                        if not isinstance(raw, str):
                            continue
                        try:
                            msg = json.loads(raw)
                        except json.JSONDecodeError:
                            continue
                        order = msg.get("o")
                        if not isinstance(order, dict):
                            continue
                        sym_low = str(order.get("s") or "").lower()
                        canon = BINANCE_STREAMS.get(sym_low)
                        if not canon or not ws_hub.has_market_subscriber(canon):
                            continue
                        price = float(order.get("ap") or order.get("p") or 0.0)
                        qty = float(order.get("q") or 0.0)
                        if price <= 0 or qty <= 0:
                            continue
                        side = str(order.get("S") or "SELL").upper()
                        await ws_hub.broadcast(
                            "liquidation",
                            {
                                "symbol": canon,
                                "side": "BUY" if side == "BUY" else "SELL",
                                "price": price,
                                "qty": qty,
                                "usd_value": round(price * qty, 2),
                                "source": "binance_futures",
                                "ts_ms": int(order.get("T") or time.time() * 1000),
                            },
                        )
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning("market_ws_hub: Binance Liquidations WS error (%s); reconnecting in %.0fs", exc, backoff)
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(self._stop_event.wait(), timeout=backoff)
                backoff = min(30.0, backoff * 2.0)


market_ws_hub = ServerMarketWsHub()
