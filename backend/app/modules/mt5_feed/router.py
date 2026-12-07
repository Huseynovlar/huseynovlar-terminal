"""Protected WebSocket ingest & bidirectional RPC bridge for Read-Only MT5 Market Data Feeder."""

from __future__ import annotations

import asyncio
import contextlib
import hmac
import json
import logging
import math
import time
import uuid
from typing import Any

from fastapi import APIRouter, Depends, WebSocket, WebSocketDisconnect
from sqlalchemy import select

from app.core.config import Settings, get_settings
from app.core.database import get_session_factory
from app.core.market_ws_hub import market_ws_hub
from app.core.symbols import canonical_asset_code
from app.core.ws_hub import ws_hub
from app.db.models import MarketBar

logger = logging.getLogger(__name__)

router = APIRouter(tags=["mt5-feed"])

PROVIDER_ID = "mt5_exness"
INSTRUMENT_TYPE = "broker_cfd"
SUPPORTED_TIMEFRAMES = {"M1", "M5", "M15", "M30", "H1", "H4", "D1"}


def _verify_feeder_auth(ws: WebSocket, settings: Settings) -> bool:
    """Validate internal feeder authentication via constant-time comparison."""
    expected = (settings.mt5_feeder_api_key or "").strip()
    if not expected:
        return False

    candidate = (ws.headers.get("x-mt5-feeder-key") or "").strip()
    if not candidate:
        auth_header = (ws.headers.get("authorization") or "").strip()
        if auth_header.lower().startswith("bearer "):
            candidate = auth_header[7:].strip()
    if not candidate:
        candidate = (ws.query_params.get("token") or "").strip()

    if not candidate:
        return False
    return hmac.compare_digest(candidate, expected)


def _normalize_bars_from_feeder(raw_bars: list[Any]) -> list[dict[str, Any]]:
    """Convert feeder OHLCV bars (`time_utc_ms`) into sanitized terminal bar dicts (`time` in epoch sec)."""
    from app.core.market_data import sanitize_ohlc_bars

    parsed: list[dict[str, Any]] = []
    for item in raw_bars:
        if not isinstance(item, dict):
            continue
        raw_ts = item.get("time_utc_ms")
        if raw_ts is None:
            raw_ts = item.get("time")
        if raw_ts is None:
            continue
        try:
            ts_int = int(raw_ts)
            ts_sec = ts_int // 1000 if ts_int >= 10_000_000_000 else ts_int
            o = float(item["open"])
            h = float(item["high"])
            lo = float(item["low"])
            c = float(item["close"])
            vol = float(item.get("volume", 0.0) or 0.0)
        except (KeyError, TypeError, ValueError):
            continue
        if ts_sec <= 0 or not all(math.isfinite(x) and x > 0 for x in (o, h, lo, c)):
            continue
        parsed.append(
            {
                "time": ts_sec,
                "open": o,
                "high": h,
                "low": lo,
                "close": c,
                "volume": max(0.0, vol) if math.isfinite(vol) else 0.0,
            }
        )
    return sanitize_ohlc_bars(parsed)


async def _persist_bars_to_db(symbol: str, timeframe: str, bars: list[dict[str, Any]]) -> None:
    """Upsert fetched MT5 feeder bars into PostgreSQL market_bars (no SPOF fallback cache)."""
    if not bars:
        return
    try:
        factory = get_session_factory()
        async with factory() as db:
            bar_times = [int(b["time"]) for b in bars]
            existing_rows = (
                (
                    await db.execute(
                        select(MarketBar).where(
                            MarketBar.symbol == symbol,
                            MarketBar.timeframe == timeframe,
                            MarketBar.bar_time.in_(bar_times),
                        )
                    )
                )
                .scalars()
                .all()
            )
            existing_map = {int(r.bar_time): r for r in existing_rows}
            for b in bars:
                bt = int(b["time"])
                row = existing_map.get(bt)
                if row is not None:
                    row.open = float(b["open"])
                    row.high = float(b["high"])
                    row.low = float(b["low"])
                    row.close = float(b["close"])
                    row.volume = int(float(b.get("volume") or 0))
                else:
                    db.add(
                        MarketBar(
                            symbol=symbol,
                            timeframe=timeframe,
                            bar_time=bt,
                            open=float(b["open"]),
                            high=float(b["high"]),
                            low=float(b["low"]),
                            close=float(b["close"]),
                            volume=int(float(b.get("volume") or 0)),
                        )
                    )
            await db.commit()
    except Exception as exc:  # noqa: BLE001
        logger.debug("mt5_feed: skipped market_bars persistence for %s/%s: %s", symbol, timeframe, exc)


class MT5FeedManager:
    """Manages the active Read-Only MT5 Feeder WebSocket session, telemetry, and RPC futures."""

    def __init__(self) -> None:
        self._ws: WebSocket | None = None
        self._lock = asyncio.Lock()
        self._pending_rpc: dict[str, asyncio.Future[dict[str, Any]]] = {}
        self._connected_at: int | None = None
        self._last_message_at: int | None = None
        self._latency_ms: int | None = None
        self._active_symbols: set[str] = set()
        self._dom_modes_by_symbol: dict[str, str] = {}
        self._subscribed_dom: set[str] = set()
        self._reconnect_count: int = 0
        self._ever_connected: bool = False

    def reset_for_tests(self) -> None:
        self._ws = None
        for fut in list(self._pending_rpc.values()):
            if not fut.done():
                fut.cancel()
        self._pending_rpc.clear()
        self._connected_at = None
        self._last_message_at = None
        self._latency_ms = None
        self._active_symbols.clear()
        self._dom_modes_by_symbol.clear()
        self._subscribed_dom.clear()
        self._reconnect_count = 0
        self._ever_connected = False

    def is_connected(self) -> bool:
        return self._ws is not None

    def is_fresh(self, stale_sec: int | None = None) -> bool:
        if self._ws is None:
            return False
        limit_sec = stale_sec if stale_sec is not None else max(3, int(get_settings().mt5_feeder_stale_sec or 15))
        now_ms = int(time.time() * 1000)
        ref_ms = self._last_message_at or self._connected_at
        if ref_ms is None:
            return False
        return (now_ms - ref_ms) <= limit_sec * 1000

    def get_dom_mode(self) -> str:
        modes = set(self._dom_modes_by_symbol.values())
        if "L2" in modes:
            return "L2"
        if "L1" in modes:
            return "L1"
        return "L1" if self.is_connected() else "none"

    def get_status(self, settings: Settings | None = None) -> dict[str, Any]:
        cfg = settings or get_settings()
        configured = bool((cfg.mt5_feeder_api_key or "").strip() or cfg.mt5_feeder_enabled)
        connected = self.is_connected()
        if connected:
            prov_status = "connected"
        elif configured:
            prov_status = "waiting"
        else:
            prov_status = "unconfigured"
        return {
            "provider": PROVIDER_ID,
            "instrument_type": INSTRUMENT_TYPE,
            "configured": configured,
            "connected": connected,
            "fresh": self.is_fresh(cfg.mt5_feeder_stale_sec),
            "provider_status": prov_status,
            "active_symbols_count": len(self._active_symbols),
            "active_symbols": sorted(self._active_symbols),
            "dom_mode": self.get_dom_mode(),
            "latency_ms": self._latency_ms,
            "last_message_at": self._last_message_at,
            "connected_at": self._connected_at,
            "reconnect_count": self._reconnect_count,
        }

    async def register(self, ws: WebSocket) -> None:
        async with self._lock:
            if self._ever_connected:
                self._reconnect_count += 1
            self._ever_connected = True
            self._ws = ws
            now_ms = int(time.time() * 1000)
            self._connected_at = now_ms
            self._last_message_at = now_ms
            market_ws_hub._update_provider_telemetry(PROVIDER_ID, status="connected")

        # Re-subscribe all currently active /ws/market and DOM symbols after reconnect
        targets = set(self._subscribed_dom) | ws_hub.active_market_symbols()
        self._subscribed_dom.update(targets)
        for sym in list(targets):
            await self._send_json({"type": "subscribe_dom", "symbol": sym})

    async def unregister(self, ws: WebSocket) -> None:
        async with self._lock:
            if self._ws is ws:
                self._ws = None
                market_ws_hub._update_provider_telemetry(PROVIDER_ID, status="waiting", inc_reconnect=True)
                for req_id, fut in list(self._pending_rpc.items()):
                    if not fut.done():
                        fut.set_result({"error": "feeder_disconnected"})
                    self._pending_rpc.pop(req_id, None)

    async def _send_json(self, payload: dict[str, Any]) -> bool:
        ws = self._ws
        if ws is None:
            return False
        try:
            await ws.send_json(payload)
            return True
        except Exception as exc:  # noqa: BLE001
            logger.debug("mt5_feed: send failed: %s", exc)
            return False

    async def subscribe_dom(self, symbol: str) -> None:
        canon = canonical_asset_code(symbol) or symbol.strip().upper()
        if not canon:
            return
        self._subscribed_dom.add(canon)
        if self._ws is not None:
            await self._send_json({"type": "subscribe_dom", "symbol": canon})

    async def unsubscribe_dom(self, symbol: str) -> None:
        canon = canonical_asset_code(symbol) or symbol.strip().upper()
        if not canon:
            return
        if ws_hub.has_market_subscriber(canon):
            return
        self._subscribed_dom.discard(canon)
        if self._ws is not None:
            await self._send_json({"type": "unsubscribe_dom", "symbol": canon})

    async def handle_message(self, msg: dict[str, Any]) -> None:
        now_ms = int(time.time() * 1000)
        self._last_message_at = now_ms
        msg_type = str(msg.get("type") or "").strip().lower()

        if msg_type == "hello":
            raw_syms = msg.get("symbols") or []
            if isinstance(raw_syms, list):
                self._active_symbols = {
                    canonical_asset_code(str(s)) or str(s).strip().upper() for s in raw_syms if str(s).strip()
                }
            market_ws_hub._update_provider_telemetry(PROVIDER_ID, status="connected", got_message=True)
            return

        if msg_type == "ping":
            await self._send_json({"type": "pong", "ts_ms": now_ms})
            return

        if msg_type == "tick":
            raw_sym = str(msg.get("symbol") or "").strip()
            canon = canonical_asset_code(raw_sym) or raw_sym.upper()
            if not canon:
                return
            try:
                bid = float(msg.get("bid") or 0.0)
                ask = float(msg.get("ask") or 0.0)
                vol = float(msg.get("volume") or 0.0)
                raw_ts_ms = int(msg.get("time_msc") or 0)
            except (TypeError, ValueError):
                return
            if not (
                math.isfinite(bid)
                and math.isfinite(ask)
                and 0 < bid <= ask
                and raw_ts_ms > 0
                and math.isfinite(vol)
            ):
                return
            eff_ask = ask
            self._active_symbols.add(canon)
            # Preserve broker event time. Arrival time is a separate measurement.
            ts_ms = raw_ts_ms
            age_ms = now_ms - ts_ms
            self._latency_ms = age_ms if 0 <= age_ms <= 600_000 else None

            # Zero 250ms artificial throttle: min_interval=0.0 pushes changed ticks immediately
            entry = market_ws_hub.record_tick(
                canon,
                bid,
                eff_ask,
                bid_size=0.0,
                ask_size=0.0,
                source=PROVIDER_ID,
                min_interval=0.0,
                ts_ms=ts_ms,
                instrument_type=INSTRUMENT_TYPE,
            )
            if entry is not None:
                entry["provider"] = PROVIDER_ID
                entry["instrument_type"] = INSTRUMENT_TYPE
                entry["source_time_ms_raw"] = raw_ts_ms
                entry["received_time_utc_ms"] = now_ms
                entry["is_delayed"] = not (0 <= age_ms <= 15_000)
                entry["volume"] = max(0.0, vol)
                entry["size_available"] = False
                if msg.get("last") is not None:
                    with contextlib.suppress(TypeError, ValueError):
                        entry["last"] = float(msg["last"])
                if ws_hub.has_market_subscriber(canon):
                    await ws_hub.broadcast("tick", entry)
            return

        if msg_type == "dom":
            raw_sym = str(msg.get("symbol") or "").strip()
            canon = canonical_asset_code(raw_sym) or raw_sym.upper()
            if not canon:
                return
            depth_mode = str(msg.get("depth_mode") or "L1").upper()
            if depth_mode not in ("L1", "L2"):
                depth_mode = "L1"
            raw_bids = msg.get("bids") or []
            raw_asks = msg.get("asks") or []
            bids: list[list[float]] = []
            asks: list[list[float]] = []
            for row in raw_bids[:10]:
                if isinstance(row, list | tuple) and len(row) >= 2:
                    with contextlib.suppress(TypeError, ValueError):
                        p, q = float(row[0]), float(row[1])
                        if p > 0 and q >= 0:
                            bids.append([p, q])
            for row in raw_asks[:10]:
                if isinstance(row, list | tuple) and len(row) >= 2:
                    with contextlib.suppress(TypeError, ValueError):
                        p, q = float(row[0]), float(row[1])
                        if p > 0 and q >= 0:
                            asks.append([p, q])
            if not bids and not asks:
                return

            best_bid = float(msg.get("best_bid") or (bids[0][0] if bids else 0.0))
            best_ask = float(msg.get("best_ask") or (asks[0][0] if asks else best_bid))
            spread = float(msg.get("spread") if msg.get("spread") is not None else max(0.0, best_ask - best_bid))
            ts_ms = int(msg.get("ts_ms") or now_ms)
            self._dom_modes_by_symbol[canon] = depth_mode
            self._active_symbols.add(canon)

            ob_payload = {
                "symbol": canon,
                "bids": bids,
                "asks": asks,
                "best_bid": best_bid,
                "best_ask": best_ask,
                "spread": round(spread, 6),
                "depth_mode": depth_mode,
                "source": PROVIDER_ID,
                "provider": PROVIDER_ID,
                "instrument_type": INSTRUMENT_TYPE,
                "is_delayed": False,
                "ts_ms": ts_ms,
            }
            market_ws_hub.set_orderbook(canon, ob_payload)
            market_ws_hub._update_provider_telemetry(PROVIDER_ID, got_message=True, latency_ms=self._latency_ms)
            if canon in self._subscribed_dom or ws_hub.has_market_subscriber(canon):
                await ws_hub.broadcast("orderbook", ob_payload)
            return

        if msg_type in ("bars_response", "ticks_response", "quotes_response"):
            req_id = str(msg.get("req_id") or "")
            fut = self._pending_rpc.pop(req_id, None)
            if fut is not None and not fut.done():
                fut.set_result(msg)
            return

    async def request_quotes(
        self,
        symbols: list[str],
        timeout: float = 3.0,
    ) -> dict[str, dict[str, Any]]:
        if self._ws is None or not symbols:
            return {}
        canon_list = list(
            dict.fromkeys(
                (canonical_asset_code(s) or s.strip().upper()) for s in symbols if s and s.strip()
            )
        )[:100]
        if not canon_list:
            return {}

        req_id = uuid.uuid4().hex
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[dict[str, Any]] = loop.create_future()
        self._pending_rpc[req_id] = fut
        try:
            sent = await self._send_json({"type": "get_quotes", "req_id": req_id, "symbols": canon_list})
            if not sent:
                self._pending_rpc.pop(req_id, None)
                return {}
            resp = await asyncio.wait_for(fut, timeout=timeout)
        except (TimeoutError, asyncio.CancelledError):
            self._pending_rpc.pop(req_id, None)
            return {}

        raw_quotes = resp.get("quotes") if isinstance(resp, dict) else None
        if not isinstance(raw_quotes, dict):
            return {}
        out: dict[str, dict[str, Any]] = {}
        for sym, q in raw_quotes.items():
            if not isinstance(q, dict):
                continue
            bid = float(q.get("bid") or 0.0)
            ask = float(q.get("ask") or bid)
            if bid <= 0:
                continue
            eff_ask = ask if ask >= bid else bid
            canon = canonical_asset_code(sym) or sym.strip().upper()
            out[canon] = {
                "symbol": canon,
                "bid": bid,
                "ask": eff_ask,
                "price": float(q.get("price") or round((bid + eff_ask) / 2.0, 5)),
                "volume": float(q.get("volume") or 0.0),
                "ts_ms": int(q.get("time_msc") or int(time.time() * 1000)),
                "source": PROVIDER_ID,
                "provider": PROVIDER_ID,
                "instrument_type": INSTRUMENT_TYPE,
                "live": True,
            }
        return out

    async def request_bars(
        self,
        symbol: str,
        timeframe: str = "M15",
        limit: int = 500,
        timeout: float = 5.0,
        *,
        before_ts: int | None = None,
        persist_db: bool = True,
    ) -> list[dict[str, Any]] | None:
        if self._ws is None:
            return None
        canon = canonical_asset_code(symbol) or symbol.strip().upper()
        tf = timeframe.strip().upper()
        if not canon or tf not in SUPPORTED_TIMEFRAMES:
            return None

        req_id = uuid.uuid4().hex
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[dict[str, Any]] = loop.create_future()
        self._pending_rpc[req_id] = fut
        rpc_payload: dict[str, Any] = {
            "type": "get_bars",
            "req_id": req_id,
            "symbol": canon,
            "timeframe": tf,
            "limit": max(1, min(int(limit), 2000)),
        }
        if before_ts is not None and int(before_ts) > 0:
            rpc_payload["before_ts"] = int(before_ts)
        try:
            sent = await self._send_json(rpc_payload)
            if not sent:
                self._pending_rpc.pop(req_id, None)
                return None
            resp = await asyncio.wait_for(fut, timeout=timeout)
        except (TimeoutError, asyncio.CancelledError):
            self._pending_rpc.pop(req_id, None)
            return None

        if not isinstance(resp, dict) or resp.get("error"):
            return None
        raw_bars = resp.get("bars")
        if not isinstance(raw_bars, list) or not raw_bars:
            return None
        bars = _normalize_bars_from_feeder(raw_bars)
        if not bars:
            return None
        if persist_db:
            await _persist_bars_to_db(canon, tf, bars)
        return bars

    async def request_ticks(
        self,
        symbol: str,
        limit: int = 300,
        timeout: float = 5.0,
    ) -> list[dict[str, Any]] | None:
        if self._ws is None:
            return None
        canon = canonical_asset_code(symbol) or symbol.strip().upper()
        if not canon:
            return None

        req_id = uuid.uuid4().hex
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[dict[str, Any]] = loop.create_future()
        self._pending_rpc[req_id] = fut
        try:
            sent = await self._send_json(
                {
                    "type": "get_ticks",
                    "req_id": req_id,
                    "symbol": canon,
                    "limit": max(1, min(int(limit), 1000)),
                }
            )
            if not sent:
                self._pending_rpc.pop(req_id, None)
                return None
            resp = await asyncio.wait_for(fut, timeout=timeout)
        except (TimeoutError, asyncio.CancelledError):
            self._pending_rpc.pop(req_id, None)
            return None

        if not isinstance(resp, dict) or resp.get("error"):
            return None
        raw_ticks = resp.get("ticks")
        if not isinstance(raw_ticks, list) or not raw_ticks:
            return None

        out: list[dict[str, Any]] = []
        prev_mid: float | None = None
        for item in raw_ticks[-limit:]:
            if not isinstance(item, dict):
                continue
            try:
                bid = float(item.get("bid") or 0.0)
                ask = float(item.get("ask") or 0.0)
                ts_ms = int(item.get("time_msc") or 0)
                vol = float(item.get("volume") or 0.0)
            except (TypeError, ValueError):
                continue
            if not (math.isfinite(bid) and math.isfinite(ask) and 0 < bid <= ask and ts_ms > 0 and math.isfinite(vol)):
                continue
            eff_ask = ask
            mid = round((bid + eff_ask) / 2.0, 5)
            side = "buy" if prev_mid is None or mid >= prev_mid else "sell"
            prev_mid = mid
            out.append(
                {
                    "ts_ms": ts_ms,
                    "symbol": canon,
                    "bid": bid,
                    "ask": eff_ask,
                    "price": mid,
                    "volume": max(0.0, vol),
                    "side": side,
                    "source": PROVIDER_ID,
                    "provider": PROVIDER_ID,
                    "instrument_type": INSTRUMENT_TYPE,
                    "is_delayed": False,
                }
            )
        return out or None


mt5_feed_manager = MT5FeedManager()


async def request_mt5_bars(
    symbol: str,
    timeframe: str = "M15",
    limit: int = 500,
    timeout: float = 5.0,
    *,
    before_ts: int | None = None,
    persist_db: bool = True,
) -> list[dict[str, Any]] | None:
    """Request OHLCV candles from the active Read-Only MT5 Market Data Feeder."""
    return await mt5_feed_manager.request_bars(
        symbol,
        timeframe=timeframe,
        limit=limit,
        timeout=timeout,
        before_ts=before_ts,
        persist_db=persist_db,
    )


async def request_mt5_ticks(
    symbol: str,
    limit: int = 300,
    timeout: float = 5.0,
) -> list[dict[str, Any]] | None:
    """Request recent tick history from the active Read-Only MT5 Market Data Feeder."""
    return await mt5_feed_manager.request_ticks(symbol, limit=limit, timeout=timeout)


async def request_mt5_quotes(
    symbols: list[str],
    timeout: float = 3.0,
) -> dict[str, dict[str, Any]]:
    """Request batch live Bid/Ask quotes from the active Read-Only MT5 Market Data Feeder."""
    return await mt5_feed_manager.request_quotes(symbols, timeout=timeout)


@router.websocket("/ws/mt5-feed")
async def websocket_mt5_feed(
    ws: WebSocket,
    settings: Settings = Depends(get_settings),
) -> None:
    """Authenticated bidirectional WebSocket endpoint for Read-Only MT5 Market Data Feeder."""
    if not _verify_feeder_auth(ws, settings):
        with contextlib.suppress(WebSocketDisconnect, RuntimeError):
            await ws.close(code=1008, reason="unauthorized_mt5_feeder")
        return

    try:
        await ws.accept()
    except (WebSocketDisconnect, RuntimeError):
        return
    await mt5_feed_manager.register(ws)
    logger.info("mt5_feed: Read-Only MT5 Market Data Feeder connected")
    try:
        while True:
            raw = await ws.receive_text()
            try:
                data = json.loads(raw)
            except json.JSONDecodeError:
                continue
            if isinstance(data, dict):
                await mt5_feed_manager.handle_message(data)
    except WebSocketDisconnect:
        logger.info("mt5_feed: Read-Only MT5 Market Data Feeder disconnected")
    except Exception as exc:  # noqa: BLE001
        logger.warning("mt5_feed: WebSocket error: %s", exc)
    finally:
        await mt5_feed_manager.unregister(ws)
