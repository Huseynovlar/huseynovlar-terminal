"""Lightweight Read-Only MT5 Market Data Feeder over persistent WebSocket.

STRICT READ-ONLY ISOLATION:
- Zero trading operations, zero order placement, zero account mutations.
- Uses ONLY MetaTrader5 read-only market data APIs:
  symbols_get, symbol_select, symbol_info_tick, copy_rates_from_pos,
  copy_ticks_range, market_book_add, market_book_get, market_book_release.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import math
import os
import signal
import time
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any

from .symbols import (
    DEFAULT_TARGET_SYMBOLS,
    normalize_broker_symbol,
    parse_strip_suffixes,
    resolve_broker_symbols,
    sanitize_ohlcv_bars,
)

logger = logging.getLogger("mt5_feeder")

PROVIDER_ID = "mt5_exness"
INSTRUMENT_TYPE = "broker_cfd"

SUPPORTED_TIMEFRAMES = ("M1", "M5", "M15", "M30", "H1", "H4", "D1")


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

    @classmethod
    def from_env(cls) -> FeederConfig:
        ws_url = os.getenv("MT5_FEEDER_WS_URL", "ws://backend:8000/ws/mt5-feed").strip()
        api_key = os.getenv("MT5_FEEDER_API_KEY", "").strip()
        strip_suffixes = parse_strip_suffixes(os.getenv("MT5_FEEDER_STRIP_SUFFIXES", "m,c"))
        try:
            poll_ms = max(5, min(100, int(os.getenv("MT5_FEEDER_POLL_MS", "15").strip())))
        except ValueError:
            poll_ms = 15
        extra_raw = os.getenv("MT5_FEEDER_EXTRA_SYMBOLS", "").strip()
        extra_symbols = tuple(s.strip() for s in extra_raw.split(",") if s.strip())
        login_raw = os.getenv("MT5_LOGIN", "").strip()
        mt5_login = int(login_raw) if login_raw.isdigit() else None
        select_all = os.getenv("MT5_FEEDER_SELECT_ALL", "true").strip().lower() not in ("0", "false", "no", "off")
        try:
            max_auto = max(50, min(2000, int(os.getenv("MT5_FEEDER_MAX_SYMBOLS", "500").strip())))
        except ValueError:
            max_auto = 500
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
        )


class MT5ReadOnlyAdapter:
    """Thin read-only wrapper around the MetaTrader5 Python library."""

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

    def list_available_symbols(self) -> list[str]:
        if self._mt5 is None:
            return []
        symbols = self._mt5.symbols_get()
        if not symbols:
            return []
        return [str(s.name) for s in symbols if getattr(s, "name", None)]

    def select_symbol(self, broker_symbol: str) -> bool:
        if self._mt5 is None:
            return False
        return bool(self._mt5.symbol_select(broker_symbol, True))

    def get_tick(self, broker_symbol: str) -> dict[str, Any] | None:
        if self._mt5 is None:
            return None
        tick = self._mt5.symbol_info_tick(broker_symbol)
        if tick is None:
            return None
        bid = float(getattr(tick, "bid", 0.0) or 0.0)
        ask = float(getattr(tick, "ask", 0.0) or 0.0)
        if not (math.isfinite(bid) and math.isfinite(ask) and 0 < bid <= ask):
            return None
        last = float(getattr(tick, "last", 0.0) or 0.0)
        vol = float(getattr(tick, "volume_real", 0.0) or getattr(tick, "volume", 0.0) or 0.0)
        if not (math.isfinite(last) and math.isfinite(vol)):
            return None
        time_msc = int(getattr(tick, "time_msc", 0) or 0)
        if time_msc <= 0:
            t_sec = int(getattr(tick, "time", 0) or 0)
            time_msc = t_sec * 1000
        if time_msc <= 0:
            return None
        return {
            "bid": bid,
            "ask": ask,
            "last": last,
            "volume": vol,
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
        count = max(1, min(int(limit), 2000))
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
            raw_bars.append(
                {
                    "time_utc_ms": t_sec * 1000,
                    "open": float(row["open"]),
                    "high": float(row["high"]),
                    "low": float(row["low"]),
                    "close": float(row["close"]),
                    "volume": float(row["tick_volume"] if "tick_volume" in row.dtype.names else 0.0),
                }
            )
        return sanitize_ohlcv_bars(raw_bars)

    def copy_ticks(self, broker_symbol: str, limit: int = 300) -> list[dict[str, Any]]:
        if self._mt5 is None:
            return []
        count = max(1, min(int(limit), 1000))
        # Work backwards from the last real broker tick, including closed sessions.
        latest = self.get_tick(broker_symbol)
        if latest is None:
            return []
        end = datetime.fromtimestamp(latest["time_msc"] / 1000, tz=UTC)
        # Python MT5 range endpoints have second granularity; filter the upper bound below.
        end_range = end.replace(microsecond=0) + timedelta(seconds=1)
        ticks = None
        for seconds in (60, 600, 3600, 21600, 86400, 604800):
            ticks = self._mt5.copy_ticks_range(
                broker_symbol, end_range - timedelta(seconds=seconds), end_range, self._mt5.COPY_TICKS_ALL
            )
            if ticks is None:
                return []
            if len(ticks) >= count:
                break
        if ticks is None or len(ticks) == 0:
            return []
        out: list[dict[str, Any]] = []
        for row in ticks:
            bid = float(row["bid"])
            ask = float(row["ask"])
            if not (math.isfinite(bid) and math.isfinite(ask) and 0 < bid <= ask):
                continue
            last = float(row["last"])
            has_vol_real = "volume_real" in row.dtype.names and float(row["volume_real"]) > 0
            vol = float(row["volume_real"]) if has_vol_real else float(row["volume"] or 0.0)
            time_msc = int(row["time_msc"]) if int(row["time_msc"]) > 0 else int(row["time"]) * 1000
            if time_msc <= 0 or time_msc > latest["time_msc"] or not (math.isfinite(last) and math.isfinite(vol)):
                continue
            out.append(
                {
                    "time_msc": time_msc,
                    "bid": bid,
                    "ask": ask,
                    "last": last,
                    "volume": vol,
                }
            )
        return out[-count:]

    def market_book_add(self, broker_symbol: str) -> bool:
        if self._mt5 is None:
            return False
        return bool(self._mt5.market_book_add(broker_symbol))

    def market_book_release(self, broker_symbol: str) -> bool:
        if self._mt5 is None:
            return False
        return bool(self._mt5.market_book_release(broker_symbol))

    def get_dom_snapshot(self, broker_symbol: str) -> dict[str, Any] | None:
        """Return real L2 depth from MarketBookGet() if broker provides it, else honest L1 Top-of-Book."""
        if self._mt5 is None:
            return None
        now_ms = int(time.time() * 1000)
        book = self._mt5.market_book_get(broker_symbol)

        bids: list[list[float]] = []
        asks: list[list[float]] = []
        if book:
            # MT5 BOOK_TYPE_SELL=1 (ask), BOOK_TYPE_BUY=2 (bid), SELL_MARKET=3, BUY_MARKET=4
            for item in book:
                price = float(getattr(item, "price", 0.0) or 0.0)
                if price <= 0:
                    continue
                vol = float(
                    getattr(item, "volume_dbl", 0.0)
                    or getattr(item, "volume_real", 0.0)
                    or getattr(item, "volume", 0.0)
                    or 0.0
                )
                btype = int(getattr(item, "type", 0) or 0)
                if btype in (2, 4):
                    bids.append([price, max(0.0, vol)])
                elif btype in (1, 3):
                    asks.append([price, max(0.0, vol)])

        if bids or asks:
            bids.sort(key=lambda x: x[0], reverse=True)
            asks.sort(key=lambda x: x[0])
            best_bid = bids[0][0] if bids else 0.0
            best_ask = asks[0][0] if asks else best_bid
            depth_mode = "L2" if (len(bids) > 1 or len(asks) > 1) else "L1"
            return {
                "depth_mode": depth_mode,
                "bids": bids[:10],
                "asks": asks[:10],
                "best_bid": best_bid,
                "best_ask": best_ask,
                "spread": round(max(0.0, best_ask - best_bid), 6) if best_bid > 0 and best_ask >= best_bid else 0.0,
                "ts_ms": now_ms,
            }

        # Honest L1 Top-of-Book fallback (never fabricate fake L2 levels)
        tick = self.get_tick(broker_symbol)
        if not tick:
            return None
        best_bid = float(tick["bid"])
        best_ask = float(tick["ask"])
        vol = 0.0  # Quote-only L1: broker did not supply resting order sizes.
        return {
            "depth_mode": "L1",
            "bids": [[best_bid, vol]],
            "asks": [[best_ask, vol]],
            "best_bid": best_bid,
            "best_ask": best_ask,
            "spread": round(max(0.0, best_ask - best_bid), 6),
            "ts_ms": int(tick["time_msc"]),
        }


class MT5MarketFeeder:
    """Persistent WebSocket client streaming live MT5 ticks & handling bidirectional RPC requests."""

    def __init__(self, config: FeederConfig, adapter: Any) -> None:
        self.config = config
        self.adapter = adapter
        self.symbol_map: dict[str, str] = {}
        self._last_tick_sig: dict[str, tuple[int, float, float, float, float]] = {}
        self._last_dom_sig: dict[str, tuple[str, Any, Any]] = {}
        self._dom_symbols: set[str] = set()
        self._stop_event = asyncio.Event()

    def init_symbols(self) -> dict[str, str]:
        """Auto-detect and select target + all available broker symbols in MT5 MarketWatch."""
        available = self.adapter.list_available_symbols()
        resolved = resolve_broker_symbols(
            available,
            targets=self.config.target_symbols,
            strip_suffixes=self.config.strip_suffixes,
            extra_symbols=self.config.extra_symbols,
        )
        selected: dict[str, str] = {}
        for canon, broker_sym in resolved.items():
            if self.adapter.select_symbol(broker_sym):
                selected[canon] = broker_sym

        if self.config.select_all_broker_symbols:
            for broker_sym in available:
                if len(selected) >= self.config.max_auto_symbols:
                    break
                canon = normalize_broker_symbol(broker_sym, strip_suffixes=self.config.strip_suffixes)
                if not canon or canon in selected:
                    continue
                if self.adapter.select_symbol(broker_sym):
                    selected[canon] = broker_sym

        self.symbol_map = selected
        logger.info(
            "mt5_feeder: selected %d broker symbols (%s)",
            len(selected),
            ", ".join(f"{c}->{b}" for c, b in sorted(selected.items())[:12]),
        )
        return selected

    def resolve_broker_symbol(self, canonical_or_raw: str) -> tuple[str, str | None]:
        canon = normalize_broker_symbol(canonical_or_raw, strip_suffixes=self.config.strip_suffixes)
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

    async def handle_command(self, msg: dict[str, Any], send_fn: Any) -> None:
        """Process a bidirectional command from the terminal backend."""
        msg_type = str(msg.get("type") or "").strip().lower()
        if msg_type == "get_quotes":
            req_id = str(msg.get("req_id") or "")
            raw_syms = msg.get("symbols") or []
            quotes: dict[str, dict[str, Any]] = {}
            if isinstance(raw_syms, list):
                for raw_sym in raw_syms[:100]:
                    canon, broker_sym = self.resolve_broker_symbol(str(raw_sym))
                    if not broker_sym:
                        continue
                    tick = self.adapter.get_tick(broker_sym)
                    if tick is None:
                        continue
                    bid = float(tick["bid"])
                    ask = float(tick["ask"])
                    quotes[canon] = {
                        "symbol": canon,
                        "broker_symbol": broker_sym,
                        "bid": bid,
                        "ask": ask,
                        "price": round((bid + ask) / 2.0, 5),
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
            limit = int(msg.get("limit") or 500)
            raw_before = msg.get("before_ts")
            before_ts = int(raw_before) if raw_before is not None and int(raw_before) > 0 else None
            canon, broker_sym = self.resolve_broker_symbol(raw_sym)
            bars: list[dict[str, Any]] = []
            error = ""
            if not broker_sym:
                error = f"symbol_not_found:{canon}"
            elif timeframe not in SUPPORTED_TIMEFRAMES:
                error = f"unsupported_timeframe:{timeframe}"
            elif before_ts is not None:
                bars = self.adapter.copy_rates(broker_sym, timeframe, limit=limit, before_ts=before_ts)
            else:
                bars = self.adapter.copy_rates(broker_sym, timeframe, limit=limit)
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
            limit = int(msg.get("limit") or 300)
            canon, broker_sym = self.resolve_broker_symbol(raw_sym)
            ticks: list[dict[str, Any]] = []
            error = ""
            if not broker_sym:
                error = f"symbol_not_found:{canon}"
            else:
                ticks = self.adapter.copy_ticks(broker_sym, limit=limit)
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
                if canon not in self._dom_symbols:
                    self.adapter.market_book_add(broker_sym)
                    self._dom_symbols.add(canon)
                self._last_dom_sig.pop(canon, None)
                self._last_tick_sig.pop(canon, None)
        elif msg_type == "unsubscribe_dom":
            raw_sym = str(msg.get("symbol") or "")
            canon = normalize_broker_symbol(raw_sym, strip_suffixes=self.config.strip_suffixes)
            subscribed = canon in self._dom_symbols
            self._dom_symbols.discard(canon)
            self._last_dom_sig.pop(canon, None)
            broker_sym = self.symbol_map.get(canon)
            if broker_sym and subscribed:
                self.adapter.market_book_release(broker_sym)
        elif msg_type == "ping":
            await send_fn({"type": "pong", "ts_ms": int(time.time() * 1000)})

    async def poll_once(self, send_fn: Any) -> int:
        """Poll all active symbols and immediately push any changed ticks and subscribed DOM snapshots."""
        sent = 0
        for index, (canon, broker_sym) in enumerate(list(self.symbol_map.items())):
            tick = self.adapter.get_tick(broker_sym)
            if tick is not None:
                sig = (
                    int(tick["time_msc"]),
                    float(tick["bid"]),
                    float(tick["ask"]),
                    float(tick["last"]),
                    float(tick["volume"]),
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
                    self._last_tick_sig[canon] = sig
                    sent += 1

            if canon in self._dom_symbols:
                dom = self.adapter.get_dom_snapshot(broker_sym)
                if dom is not None:
                    top_b = tuple((float(p), float(v)) for p, v in (dom.get("bids") or [])[:10])
                    top_a = tuple((float(p), float(v)) for p, v in (dom.get("asks") or [])[:10])
                    dom_sig = (str(dom["depth_mode"]), top_b, top_a)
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
                        sent += 1
            # A send may complete synchronously; yield periodically even on quiet markets.
            if index % 16 == 15:
                await asyncio.sleep(0)
        return sent

    async def run_forever(self) -> None:
        """Maintain a persistent WebSocket connection with exponential backoff and micro-loop streaming."""
        import websockets

        backoff = self.config.reconnect_min_sec
        headers = {"X-MT5-Feeder-Key": self.config.api_key} if self.config.api_key else {}
        poll_interval_sec = max(0.005, self.config.poll_ms / 1000.0)

        while not self._stop_event.is_set():
            try:
                async with websockets.connect(
                    self.config.ws_url,
                    additional_headers=headers,
                    ping_interval=self.config.heartbeat_sec,
                    ping_timeout=self.config.heartbeat_sec,
                    max_size=4 * 1024 * 1024,
                ) as ws:
                    backoff = self.config.reconnect_min_sec
                    self._last_tick_sig.clear()
                    self._last_dom_sig.clear()
                    logger.info("mt5_feeder: connected to %s", self.config.ws_url)

                    async def _send(payload: dict[str, Any]) -> None:
                        await ws.send(json.dumps(payload))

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

                    async def _reader() -> None:
                        async for raw in ws:
                            try:
                                data = json.loads(raw)
                            except json.JSONDecodeError:
                                continue
                            if isinstance(data, dict):
                                await self.handle_command(data, _send)

                    async def _streamer() -> None:
                        while not self._stop_event.is_set():
                            await self.poll_once(_send)
                            await asyncio.sleep(poll_interval_sec)

                    reader_task = asyncio.create_task(_reader())
                    streamer_task = asyncio.create_task(_streamer())
                    done, pending = await asyncio.wait(
                        {reader_task, streamer_task},
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    for task in pending:
                        task.cancel()
                        with contextlib.suppress(asyncio.CancelledError):
                            await task
                    for task in done:
                        if task.exception() is not None:
                            raise task.exception()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                logger.warning("mt5_feeder: connection error (%s); reconnecting in %.1fs", exc, backoff)
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(self._stop_event.wait(), timeout=backoff)
                backoff = min(self.config.reconnect_max_sec, backoff * 2.0)

    def stop(self) -> None:
        self._stop_event.set()


def main() -> None:
    logging.basicConfig(
        level=os.getenv("MT5_FEEDER_LOG_LEVEL", "INFO").upper(),
        format="%(asctime)s %(levelname)s [%(name)s] %(message)s",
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
        adapter.shutdown()
        loop.close()


if __name__ == "__main__":
    main()
