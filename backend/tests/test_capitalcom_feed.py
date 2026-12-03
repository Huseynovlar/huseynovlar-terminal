from __future__ import annotations

import json
from types import SimpleNamespace

import httpx
import pytest

from app.core import capitalcom_feed as cap
from app.core.capitalcom_feed import CapitalComManager


def _settings(**kw: str) -> SimpleNamespace:
    base = {
        "capitalcom_api_key": "k",
        "capitalcom_identifier": "me@example.com",
        "capitalcom_api_password": "pw",
        "capitalcom_env": "demo",
    }
    base.update(kw)
    return SimpleNamespace(**base)


def test_unconfigured_is_graceful_noop() -> None:
    mgr = CapitalComManager()
    mgr.configure(_settings(capitalcom_api_key=""))
    st = mgr.get_status()
    assert st["configured"] is False
    assert st["provider_status"] == "unconfigured"
    assert st["instrument_type"] == "broker_cfd"


@pytest.mark.asyncio
async def test_unconfigured_start_and_fetch_do_nothing() -> None:
    mgr = CapitalComManager()
    await mgr.start(_settings(capitalcom_identifier=""))
    assert mgr._tasks == []
    assert await mgr.fetch_bars("US10Y", "H1") == []
    assert await mgr.resolve_epic("US10Y") is None
    await mgr.stop()


def test_environment_hosts() -> None:
    assert "demo-api-capital" in cap.rest_base_for("demo")
    assert "demo" not in cap.rest_base_for("live")
    assert cap.rest_base_for("garbage") == cap.REST_HOSTS["demo"]


def test_candles_bid_ask_to_mid_sanitized() -> None:
    payload = {
        "prices": [
            {
                "snapshotTimeUTC": "2024-05-01T10:01:00",
                "openPrice": {"bid": 99.0, "ask": 101.0},
                "highPrice": {"bid": 103.0, "ask": 105.0},
                "lowPrice": {"bid": 97.0, "ask": 99.0},
                "closePrice": {"bid": 100.0, "ask": 102.0},
                "lastTradedVolume": 12,
            },
            {  # earlier timestamp, out of order
                "snapshotTimeUTC": "2024-05-01T10:00:00",
                "openPrice": {"bid": 1.0, "ask": 3.0},
                "highPrice": {"bid": 4.0, "ask": 4.0},
                "lowPrice": {"bid": 1.0, "ask": 1.0},
                "closePrice": {"bid": 2.0, "ask": 2.0},
            },
            {  # duplicate of the first (last wins), then an invalid zero price
                "snapshotTimeUTC": "2024-05-01T10:01:00",
                "openPrice": {"bid": 99.0, "ask": 101.0},
                "highPrice": {"bid": 103.0, "ask": 105.0},
                "lowPrice": {"bid": 97.0, "ask": 99.0},
                "closePrice": {"bid": 100.0, "ask": 102.0},
            },
            {
                "snapshotTimeUTC": "2024-05-01T10:02:00",
                "openPrice": {"bid": 0, "ask": 0},
                "highPrice": {"bid": 1, "ask": 1},
                "lowPrice": {"bid": 0, "ask": 0},
                "closePrice": {"bid": 1, "ask": 1},
            },
        ]
    }
    bars = cap.decode_candles(payload)
    assert [b["time"] for b in bars] == sorted({b["time"] for b in bars})
    assert len(bars) == 2
    b = bars[-1]
    assert (b["open"], b["high"], b["low"], b["close"]) == (100.0, 104.0, 98.0, 101.0)
    assert bars[0]["time"] == 1714557600


def test_quote_parse_and_mid() -> None:
    q = cap.parse_quote_message(
        {"destination": "quote", "payload": {"epic": "US100", "bid": 100.0, "ofr": 101.0, "timestamp": 1714557600000}}
    )
    assert q == ("US100", 100.0, 101.0, 1714557600000)
    assert cap.parse_quote_message({"destination": "ping"}) is None
    assert cap.parse_quote_message({"destination": "quote", "payload": {"epic": "X", "bid": 0, "ofr": 1}}) is None


def test_epic_alias_resolution_and_picking() -> None:
    assert cap.canonical_symbol("bund") == "DE10Y"
    assert cap.canonical_symbol("J225") == "JP225"
    assert cap.is_primary_symbol("FOAT") and cap.is_primary_symbol("US10Y")
    assert not cap.is_primary_symbol("US500")
    markets = [
        {"epic": "XBUND2", "instrumentName": "Euro Bund Dec", "marketStatus": "TRADEABLE", "expiry": "DEC-24"},
        {"epic": "BUND", "instrumentName": "Euro Bund", "marketStatus": "TRADEABLE", "expiry": "-"},
        {"epic": "OTHER", "instrumentName": "Something", "marketStatus": "TRADEABLE"},
    ]
    best = cap.pick_epic("DE10Y", markets)
    assert best is not None and best["epic"] == "BUND"
    assert cap.pick_epic("DE10Y", [markets[2]]) is None


def _mock_manager(handler) -> CapitalComManager:  # type: ignore[no-untyped-def]
    mgr = CapitalComManager(transport=httpx.MockTransport(handler))
    mgr.configure(_settings())
    return mgr


@pytest.mark.asyncio
async def test_session_headers_and_relogin_on_401(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(cap, "MAX_REQ_PER_SEC", 1000.0)
    state = {"logins": 0, "tokens": []}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/session":
            body = json.loads(request.content)
            assert body == {"identifier": "me@example.com", "password": "pw", "encryptedPassword": False}
            assert request.headers["X-CAP-API-KEY"] == "k"
            state["logins"] += 1
            n = state["logins"]
            return httpx.Response(200, headers={"CST": f"cst{n}", "X-SECURITY-TOKEN": f"xst{n}"}, json={})
        state["tokens"].append((request.headers.get("CST"), request.headers.get("X-SECURITY-TOKEN")))
        if request.headers.get("CST") == "cst1":
            return httpx.Response(401, json={"errorCode": "error.invalid.session.token"})
        return httpx.Response(200, json={"status": "SUCCESS"})

    mgr = _mock_manager(handler)
    resp = await mgr.request("GET", "/api/v1/ping")
    assert resp.status_code == 200
    assert state["logins"] == 2
    assert state["tokens"] == [("cst1", "xst1"), ("cst2", "xst2")]
    assert await mgr.ping() is True  # REST keep-alive (no websocket attached)


@pytest.mark.asyncio
async def test_fetch_bars_end_to_end_with_mocked_rest(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(cap, "MAX_REQ_PER_SEC", 1000.0)
    seen: dict[str, str] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/session":
            return httpx.Response(200, headers={"CST": "c", "X-SECURITY-TOKEN": "x"}, json={})
        if request.url.path == "/api/v1/markets":
            return httpx.Response(
                200,
                json={"markets": [{"epic": "BUND", "instrumentName": "Euro Bund", "marketStatus": "TRADEABLE"}]},
            )
        if request.url.path == "/api/v1/prices/BUND":
            seen["resolution"] = request.url.params["resolution"]
            return httpx.Response(
                200,
                json={
                    "prices": [
                        {
                            "snapshotTimeUTC": "2024-05-01T10:00:00",
                            "openPrice": {"bid": 130.0, "ask": 130.2},
                            "highPrice": {"bid": 131.0, "ask": 131.2},
                            "lowPrice": {"bid": 129.0, "ask": 129.2},
                            "closePrice": {"bid": 130.5, "ask": 130.7},
                        }
                    ]
                },
            )
        return httpx.Response(404)

    mgr = _mock_manager(handler)
    persisted: list[tuple[str, str, int]] = []

    async def fake_persist(sym: str, tf: str, bars: list[dict]) -> None:  # type: ignore[type-arg]
        persisted.append((sym, tf, len(bars)))

    monkeypatch.setattr(mgr, "_persist_bars", fake_persist)
    monkeypatch.setattr(mgr, "_db_epic", lambda _c: _none())
    monkeypatch.setattr(mgr, "_db_save_epic", lambda *a: _none())
    bars = await mgr.fetch_bars("DE10Y", "H4", limit=50)
    assert seen["resolution"] == "HOUR_4"
    assert len(bars) == 1 and bars[0]["close"] == pytest.approx(130.6)
    assert persisted == [("DE10Y", "H4", 1)]
    assert mgr._epics["DE10Y"] == "BUND"


async def _none() -> None:
    return None
