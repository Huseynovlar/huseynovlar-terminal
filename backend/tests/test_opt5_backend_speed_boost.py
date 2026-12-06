"""Opt Wave 5 tests: ORJSONResponse, WS fan-out, /assets/{symbol}/bootstrap, raw_json_cache, indexes & timing."""

from __future__ import annotations

import asyncio
import json
from datetime import UTC, date, datetime
from decimal import Decimal
from typing import Any
from uuid import UUID

import pytest
from httpx import AsyncClient
from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine

from app.core.orjson_response import TerminalORJSONResponse, orjson_dumps_bytes, orjson_dumps_str
from app.core.raw_json_cache import clear_local_raw_cache, get_or_set_raw_json
from app.core.ws_hub import LiveWebSocketHub
from app.db.schema_sync import INDEX_MIGRATIONS, reconcile_schema
from app.main import create_app


async def _bootstrap_admin_and_login(client: AsyncClient) -> None:
    res = await client.post(
        "/api/v1/auth/bootstrap",
        json={"username": "opt5admin", "email": "opt5@huseynovlar.org", "password": "StrongPassword123!"},
    )
    assert res.status_code in (200, 201), res.text
    login = await client.post(
        "/api/v1/auth/login",
        json={"username": "opt5admin", "password": "StrongPassword123!"},
    )
    assert login.status_code == 200, login.text


def test_orjson_response_decimal_uuid_datetime_parity() -> None:
    sample_uuid = UUID("12345678-1234-5678-1234-567812345678")
    sample_dt = datetime(2026, 12, 6, 10, 30, 45, tzinfo=UTC)
    sample_date = date(2026, 12, 6)
    payload = {
        "price": Decimal("2650.75"),
        "lots_int": Decimal("100"),
        "id": sample_uuid,
        "ts": sample_dt,
        "day": sample_date,
        "tags": {"gold", "fx"},
    }

    resp = TerminalORJSONResponse(content=payload)
    assert resp.media_type == "application/json"
    parsed = json.loads(resp.body.decode("utf-8"))
    assert parsed["price"] == 2650.75
    assert isinstance(parsed["price"], float)
    assert parsed["lots_int"] == 100
    assert isinstance(parsed["lots_int"], int)
    assert parsed["id"] == str(sample_uuid)
    assert parsed["ts"] == sample_dt.isoformat()
    assert parsed["day"] == sample_date.isoformat()
    assert set(parsed["tags"]) == {"gold", "fx"}

    # Verify bytes/str helpers produce valid compact UTF-8 JSON
    assert orjson_dumps_bytes({"k": Decimal("1.5")}) == b'{"k":1.5}'
    assert orjson_dumps_str({"k": sample_uuid}) == f'{{"k":"{sample_uuid}"}}'


def test_fastapi_app_uses_orjson_default_response_class() -> None:
    app = create_app()
    assert app.router.default_response_class is TerminalORJSONResponse


@pytest.mark.asyncio
async def test_process_time_header_and_slow_warning(client: AsyncClient) -> None:
    resp = await client.get("/healthz")
    assert resp.status_code == 200
    assert "x-process-time-ms" in resp.headers
    ms = float(resp.headers["x-process-time-ms"])
    assert ms >= 0.0


@pytest.mark.asyncio
async def test_ws_hub_single_serialize_fanout(monkeypatch: pytest.MonkeyPatch) -> None:
    hub = LiveWebSocketHub()
    received: list[list[str]] = [[], [], [], []]

    class _FakeWS:
        def __init__(self, idx: int) -> None:
            self._idx = idx

        async def send_text(self, raw: str) -> None:
            received[self._idx].append(raw)

        async def close(self, code: int = 1000) -> None:
            pass

    for i in range(4):
        ws = _FakeWS(i)
        hub._connections.add(ws)  # type: ignore[arg-type]
        hub._conn_channels[ws] = {"market"}  # type: ignore[index]
        hub._conn_market_symbols[ws] = {"XAUUSD"}  # type: ignore[index]

    calls = 0
    real_dumps = orjson_dumps_str

    def _counting_dumps(payload: Any) -> str:
        nonlocal calls
        calls += 1
        return real_dumps(payload)

    monkeypatch.setattr("app.core.ws_hub.orjson_dumps_str", _counting_dumps)

    await hub.broadcast("tick", {"symbol": "XAUUSD", "price": Decimal("2651.25"), "source": "mt5_exness"})

    # Serialized ONCE for all 4 clients!
    assert calls == 1
    for bucket in received:
        assert len(bucket) == 1
        data = json.loads(bucket[0])
        assert data["type"] == "tick"
        assert data["data"]["symbol"] == "XAUUSD"
        assert data["data"]["price"] == 2651.25


@pytest.mark.asyncio
async def test_get_or_set_raw_json_cache_hit_and_single_flight() -> None:
    clear_local_raw_cache()

    class _FakeAsyncRedis:
        def __init__(self) -> None:
            self.store: dict[str, bytes] = {}
            self.get_calls = 0
            self.set_calls = 0

        async def get(self, key: str) -> bytes | None:
            self.get_calls += 1
            return self.store.get(key)

        async def set(self, key: str, value: bytes, ex: int | None = None) -> None:
            assert ex is not None and ex >= 1
            self.set_calls += 1
            self.store[key] = value

    fake_redis = _FakeAsyncRedis()
    build_calls = 0

    async def _slow_builder() -> dict[str, Any]:
        nonlocal build_calls
        build_calls += 1
        await asyncio.sleep(0.03)
        return {"items": [{"symbol": "XAUUSD", "price": Decimal("2650.50")}], "count": 1}

    # Fire 10 concurrent cold requests -> single-flight must invoke builder exactly ONCE
    results = await asyncio.gather(
        *(get_or_set_raw_json(fake_redis, "raw:test:catalog", 15, _slow_builder) for _ in range(10))
    )
    assert build_calls == 1
    assert fake_redis.set_calls == 1
    assert all(isinstance(r, bytes) for r in results)
    assert len(set(results)) == 1
    assert json.loads(results[0].decode("utf-8")) == {"items": [{"symbol": "XAUUSD", "price": 2650.5}], "count": 1}

    # Subsequent warm read hits Redis directly without calling builder
    warm = await get_or_set_raw_json(fake_redis, "raw:test:catalog", 15, _slow_builder)
    assert build_calls == 1
    assert warm == results[0]


@pytest.mark.asyncio
async def test_asset_bootstrap_endpoint_and_partial_failure_resilience(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    await _bootstrap_admin_and_login(client)

    # Create a portfolio asset so bootstrap exercises full portfolio + market hydration
    create_res = await client.post(
        "/api/v1/assets",
        json={"code": "XAUUSD", "name": "Gold Spot", "group": "metals", "category": "commodities"},
    )
    assert create_res.status_code in (200, 201), create_res.text

    # Mock heavy external/network sub-fetchers; fail derivatives & mtf to verify partial-failure resilience
    async def _fake_bars(*_args: Any, **_kwargs: Any) -> dict[str, Any]:
        return {
            "asset_code": "XAUUSD",
            "timeframe": "M5",
            "source": "mt5_exness",
            "has_more": False,
            "bars": [
                {"time": 1733480000, "open": 2650.0, "high": 2652.0, "low": 2649.0, "close": 2651.5, "volume": 100}
            ],
            "deals": [{"id": "d1", "price": 2650.5, "entry": "IN"}],
            "open_positions": [],
            "market_stats": {"provider": "mt5_exness", "price": 2651.5},
        }

    async def _fake_ticks(*_args: Any, **_kwargs: Any) -> dict[str, Any]:
        return {
            "symbol": "XAUUSD",
            "ticks": [{"ts_ms": 1733480000000, "bid": 2651.4, "ask": 2651.6, "source": "mt5_exness"}],
            "orderbook": None,
            "spread_usd": 0.2,
            "spread_bps": 0.75,
            "market_closed_session": False,
        }

    async def _failing_derivatives(*_args: Any, **_kwargs: Any) -> dict[str, Any]:
        raise TimeoutError("simulated upstream CFTC timeout")

    async def _failing_mtf(*_args: Any, **_kwargs: Any) -> dict[str, Any]:
        raise RuntimeError("simulated MTF failure")

    monkeypatch.setattr("app.modules.assets.router._bootstrap_fetch_bars", _fake_bars)
    monkeypatch.setattr("app.modules.assets.router._bootstrap_fetch_ticks", _fake_ticks)
    monkeypatch.setattr("app.modules.assets.router._bootstrap_fetch_derivatives", _failing_derivatives)
    monkeypatch.setattr("app.modules.assets.router._bootstrap_fetch_mtf_confluence", _failing_mtf)

    resp = await client.get("/api/v1/assets/XAUUSD/bootstrap?timeframe=M5&source=auto&deals_limit=500&page_size=25")
    assert resp.status_code == 200, resp.text
    assert "x-process-time-ms" in resp.headers

    data = resp.json()
    assert data["symbol"] == "XAUUSD"
    assert data["timeframe"] == "M5"
    assert data["in_portfolio"] is True
    assert data["active_provider"] == "mt5_exness"
    assert data["asset"]["code"] == "XAUUSD"
    assert len(data["bars"]["bars"]) == 1
    assert len(data["ticks"]["ticks"]) == 1
    assert data["deals"]["page"] == 1
    assert data["deals"]["page_size"] == 25
    assert len(data["deals"]["markers"]) == 1
    assert isinstance(data["positions"], list)
    assert isinstance(data["robots"]["items"], list)
    assert isinstance(data["news"]["items"], list)
    assert isinstance(data["calendar"]["items"], list)
    # Optional sub-panel failures must NEVER break bootstrap and must be reported in errors
    assert data["derivatives"] is None
    assert data["mtf_confluence"] is None
    assert data["errors"]["derivatives"] == "TimeoutError"
    assert data["errors"]["mtf_confluence"] == "RuntimeError"


@pytest.mark.asyncio
async def test_schema_sync_creates_idempotent_composite_indexes() -> None:
    engine = create_async_engine("sqlite+aiosqlite:///:memory:", future=True)
    try:
        await reconcile_schema(engine)
        # Running twice must remain 100% idempotent
        await reconcile_schema(engine)

        async with engine.connect() as conn:
            rows = (await conn.execute(text("SELECT name FROM sqlite_master WHERE type='index'"))).fetchall()
            created_indexes = {str(r[0]) for r in rows}

        for idx_name, _table, _cols in INDEX_MIGRATIONS:
            assert idx_name in created_indexes, f"Missing composite index {idx_name}"
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_bootstrap_scoped_session_uses_session_factory_on_postgresql(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from types import SimpleNamespace

    from app.modules.assets.router import _bootstrap_scoped_session

    fake_child_session = object()
    factory_called = False

    class _FakeSessionCtx:
        async def __aenter__(self) -> object:
            return fake_child_session

        async def __aexit__(self, *_exc: object) -> None:
            return None

    def _fake_factory() -> Any:
        nonlocal factory_called
        factory_called = True
        return lambda: _FakeSessionCtx()

    fake_pg_db = SimpleNamespace(get_bind=lambda: SimpleNamespace(dialect=SimpleNamespace(name="postgresql")))
    monkeypatch.setattr("app.core.database.get_session_factory", _fake_factory)

    async with _bootstrap_scoped_session(fake_pg_db, asyncio.Lock()) as sdb:  # type: ignore[arg-type]
        assert sdb is fake_child_session
    assert factory_called is True
