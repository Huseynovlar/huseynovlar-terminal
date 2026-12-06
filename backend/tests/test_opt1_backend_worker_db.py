from __future__ import annotations

import asyncio
import time
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException
from sqlalchemy import event, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.core.config import Settings
from app.core.database import Base, build_engine
from app.core.feed_runtime import (
    _CONDITIONAL_CACHE,
    _CONDITIONAL_CACHE_MAX_SIZE,
    _conditional_cache_set,
    _ConditionalEntry,
)
from app.core.http_pool import (
    close_shared_http_client,
    gather_bounded,
    get_shared_http_client,
    get_with_retry,
)
from app.core.market_ws_hub import ServerMarketWsHub
from app.db.models import EconomicEvent, NewsSource
from app.modules.intelligence import router as intel_router
from app.modules.ops import router as ops_router
from app.modules.stat_arb import router as stat_arb_router


@pytest.mark.asyncio
async def test_shared_http_pool_singleton_retry_and_bounded_gather() -> None:
    await close_shared_http_client()
    c1 = get_shared_http_client()
    c2 = get_shared_http_client()
    assert c1 is c2

    # 429 + Retry-After honored and retried
    resp_429 = MagicMock()
    resp_429.status_code = 429
    resp_429.headers = {"Retry-After": "0.01"}
    resp_200 = MagicMock()
    resp_200.status_code = 200
    resp_200.headers = {}

    fake_http = AsyncMock()
    fake_http.get = AsyncMock(side_effect=[resp_429, resp_200])
    resp = await get_with_retry("https://example.org/test", client=fake_http, max_retries=2, base_delay=0.01)
    assert resp.status_code == 200
    assert fake_http.get.await_count == 2

    # Bounded gather enforces semaphore concurrency limit
    in_flight = 0
    peak = 0

    async def _work(i: int) -> int:
        nonlocal in_flight, peak
        in_flight += 1
        peak = max(peak, in_flight)
        await asyncio.sleep(0.02)
        in_flight -= 1
        if i == 3:
            raise ValueError("boom")
        return i * 2

    out = await gather_bounded((_work(i) for i in range(6)), limit=2, return_exceptions=True)
    assert peak <= 2
    assert out[0] == 0 and out[2] == 4
    assert isinstance(out[3], ValueError)
    await close_shared_http_client()


@pytest.mark.asyncio
async def test_async_dns_ssrf_blocks_private_ipv6_mapped_and_mixed_records() -> None:
    # Literal blocked IPs including IPv4-mapped IPv6
    for bad in (
        "http://127.0.0.1/feed.xml",
        "http://169.254.169.254/latest/meta-data/",
        "http://[::ffff:127.0.0.1]/feed.xml",
        "http://[::ffff:169.254.169.254]/meta",
        "file:///etc/passwd",
    ):
        with pytest.raises(HTTPException) as exc_info:
            await intel_router.validate_safe_external_url_async(bad)
        assert exc_info.value.status_code == 400

    # Mixed A/AAAA DNS response (one public + one private IP) MUST be blocked
    loop = asyncio.get_running_loop()
    mixed_dns = [
        (2, 1, 6, "", ("93.184.216.34", 443)),
        (10, 1, 6, "", ("::1", 443, 0, 0)),
    ]
    with patch.object(loop, "getaddrinfo", new=AsyncMock(return_value=mixed_dns)):
        with pytest.raises(HTTPException) as exc_info:
            await intel_router.validate_safe_external_url_async("https://dualstack.example.org/rss.xml")
        assert exc_info.value.status_code == 400

    # Pure public A/AAAA response passes
    public_dns = [
        (2, 1, 6, "", ("93.184.216.34", 443)),
        (10, 1, 6, "", ("2606:2800:220:1:248:1893:25c8:1946", 443, 0, 0)),
    ]
    with patch.object(loop, "getaddrinfo", new=AsyncMock(return_value=public_dns)):
        safe = await intel_router.validate_safe_external_url_async("https://public.example.org/rss.xml")
        assert safe == "https://public.example.org/rss.xml"


@pytest.mark.asyncio
async def test_news_due_scheduler_429_cooldown_corroboration_and_post_commit_ws() -> None:
    engine = create_async_engine("sqlite+aiosqlite:///:memory:", future=True)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    session_factory = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)

    intel_router._NEWS_SOURCE_COOLDOWN_UNTIL.clear()
    intel_router._NEWS_INFLIGHT_SOURCES.clear()

    now = datetime.now(UTC)
    async with session_factory() as db:
        # Disable default sources by seeding our own 3 controlled sources
        s_recent = NewsSource(
            id="src-recent",
            name="Recent Wire",
            url="https://recent.example.org/rss.xml",
            category="macro",
            trust_tier="tier_1",
            is_verified=True,
            is_enabled=True,
            poll_interval_sec=300,
            last_polled_at=now - timedelta(seconds=20),
        )
        s_due_1 = NewsSource(
            id="src-due-1",
            name="Central Bank Desk",
            url="https://due1.example.org/rss.xml",
            category="central_banks",
            trust_tier="tier_1",
            is_verified=True,
            is_enabled=True,
            poll_interval_sec=120,
            last_polled_at=now - timedelta(seconds=300),
        )
        s_due_2 = NewsSource(
            id="src-due-2",
            name="Global Macro Desk",
            url="https://due2.example.org/rss.xml",
            category="macro",
            trust_tier="tier_2",
            is_verified=True,
            is_enabled=True,
            poll_interval_sec=120,
            last_polled_at=None,
        )
        db.add_all([s_recent, s_due_1, s_due_2])
        await db.commit()

    rss_1 = """<?xml version="1.0"?><rss><channel>
      <item>
        <title>Federal Reserve signals emergency interest rate cut amid gold rally</title>
        <link>https://due1.example.org/fed-cut</link>
        <description>Gold surges on dovish Federal Reserve guidance.</description>
      </item>
    </channel></rss>"""
    rss_2 = """<?xml version="1.0"?><rss><channel>
      <item>
        <title>Federal Reserve signals emergency interest rate cut as bullion surges</title>
        <link>https://due2.example.org/fed-cut-2</link>
        <description>Corroborating report from second desk.</description>
      </item>
    </channel></rss>"""

    call_log: list[str] = []
    events_order: list[str] = []

    async def _fake_get(url: str, **kwargs):
        call_log.append(url)
        resp = MagicMock()
        resp.status_code = 200
        resp.headers = {}
        resp.raise_for_status = MagicMock()
        resp.text = rss_1 if "due1" in url else rss_2
        return resp

    fake_http = AsyncMock()
    fake_http.get = AsyncMock(side_effect=_fake_get)
    settings = Settings(environment="test")

    loop = asyncio.get_running_loop()
    public_dns = [(2, 1, 6, "", ("93.184.216.34", 443))]

    async def _track_broadcast(ev_type: str, payload: dict):
        events_order.append(f"ws:{ev_type}")

    async def _load_only_our_sources(d: AsyncSession, _s: Settings):
        return list((await d.execute(select(NewsSource))).scalars().all())

    async with session_factory() as db:
        orig_commit = db.commit

        async def _tracked_commit():
            await orig_commit()
            events_order.append("db:commit")

        db.commit = _tracked_commit  # type: ignore[method-assign]
        with (
            patch.object(intel_router, "ensure_default_news_sources", new=_load_only_our_sources),
            patch.object(intel_router, "get_shared_http_client", return_value=fake_http),
            patch.object(loop, "getaddrinfo", new=AsyncMock(return_value=public_dns)),
            patch.object(intel_router.ws_hub, "broadcast", new=AsyncMock(side_effect=_track_broadcast)),
        ):
            stats = await intel_router.run_news_refresh(db, settings, force=False)

    # Only the 2 due sources were polled; s_recent was skipped
    assert stats["sources_checked"] == 2
    assert stats["sources_skipped"] == 1
    assert stats["inserted"] == 1
    assert stats["corroborated"] == 1
    assert "https://recent.example.org/rss.xml" not in call_log
    # WSS broadcast MUST happen strictly after db.commit()
    assert "db:commit" in events_order
    ws_indices = [i for i, e in enumerate(events_order) if e.startswith("ws:")]
    assert ws_indices and min(ws_indices) > events_order.index("db:commit")

    # Immediately running again with force=False skips all 3 sources
    call_log.clear()
    async with session_factory() as db:
        with (
            patch.object(intel_router, "ensure_default_news_sources", new=_load_only_our_sources),
            patch.object(intel_router, "get_shared_http_client", return_value=fake_http),
            patch.object(loop, "getaddrinfo", new=AsyncMock(return_value=public_dns)),
        ):
            stats2 = await intel_router.run_news_refresh(db, settings, force=False)
    assert stats2["sources_checked"] == 0
    assert call_log == []

    # Verify HTTP 429 sets cooldown
    async with session_factory() as db:
        s1 = await db.get(NewsSource, "src-due-1")
        assert s1 is not None
        s1.last_polled_at = now - timedelta(seconds=600)
        await db.commit()

    resp_429 = MagicMock()
    resp_429.status_code = 429
    resp_429.headers = {"Retry-After": "180"}
    fake_http_429 = AsyncMock()
    fake_http_429.get = AsyncMock(return_value=resp_429)

    async with session_factory() as db:
        with (
            patch.object(intel_router, "ensure_default_news_sources", new=_load_only_our_sources),
            patch.object(intel_router, "get_shared_http_client", return_value=fake_http_429),
            patch.object(loop, "getaddrinfo", new=AsyncMock(return_value=public_dns)),
        ):
            stats_429 = await intel_router.run_news_refresh(db, settings, force=False)
    assert "src-due-1" in stats_429["failed_sources"]
    assert intel_router._NEWS_SOURCE_COOLDOWN_UNTIL.get("src-due-1", 0.0) > time.monotonic()

    await engine.dispose()


@pytest.mark.asyncio
async def test_calendar_refresh_batches_queries_without_n_plus_1() -> None:
    engine = create_async_engine("sqlite+aiosqlite:///:memory:", future=True)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    session_factory = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)

    now = datetime.now(UTC)
    ff_events = [
        {
            "title": f"Macro Event {i}",
            "country": "USD",
            "date": (now + timedelta(hours=i + 1)).isoformat(),
            "impact": "High" if i % 2 == 0 else "Medium",
            "forecast": f"{i}.0%",
            "previous": f"{i - 1}.0%",
        }
        for i in range(30)
    ]

    mock_resp = MagicMock()
    mock_resp.status_code = 200
    mock_resp.headers = {}
    mock_resp.json.return_value = ff_events
    mock_resp.raise_for_status = MagicMock()

    fake_http = AsyncMock()
    fake_http.get = AsyncMock(return_value=mock_resp)
    settings = Settings(environment="production")

    select_count = 0

    @event.listens_for(engine.sync_engine, "before_cursor_execute")
    def _count_selects(_conn, _cursor, statement, _params, _ctx, _execmany):
        nonlocal select_count
        if statement.lstrip().upper().startswith("SELECT"):
            select_count += 1

    with (
        patch.object(intel_router, "get_shared_http_client", return_value=fake_http),
        patch("app.modules.intelligence.free_calendars.fetch_bls_official_calendar", new=AsyncMock(return_value=[])),
        patch("app.modules.intelligence.free_calendars.fetch_fred_release_dates", new=AsyncMock(return_value=[])),
        patch.object(intel_router.ws_hub, "broadcast", new=AsyncMock()) as mock_ws,
    ):
        async with session_factory() as db:
            res = await intel_router.run_calendar_refresh(db, settings)

    # 30 FF events + 30-day schedule events inserted with at most 2 batched SELECTs (zero N+1!)
    assert res["inserted"] >= 30
    assert select_count <= 2, f"Expected batched SELECTs (<=2), got {select_count}"
    assert mock_ws.await_count == 1
    assert mock_ws.await_args.args[0] == "calendar.updated"

    # Re-run is idempotent: updates the 30 FF events, inserts 0 duplicates
    select_count = 0
    with (
        patch.object(intel_router, "get_shared_http_client", return_value=fake_http),
        patch("app.modules.intelligence.free_calendars.fetch_bls_official_calendar", new=AsyncMock(return_value=[])),
        patch("app.modules.intelligence.free_calendars.fetch_fred_release_dates", new=AsyncMock(return_value=[])),
        patch.object(intel_router.ws_hub, "broadcast", new=AsyncMock()),
    ):
        async with session_factory() as db:
            res2 = await intel_router.run_calendar_refresh(db, settings)

    assert res2["inserted"] == 0
    assert res2["updated"] == 30
    assert select_count <= 2

    async with session_factory() as db:
        total_rows = len((await db.execute(select(EconomicEvent.id))).scalars().all())
    assert total_rows == res["inserted"]
    await engine.dispose()


def test_postgres_pool_settings_applied_in_build_engine() -> None:
    s = Settings(environment="test")
    assert s.db_pool_size == 5
    assert s.db_max_overflow == 5
    assert s.db_pool_timeout == 10
    assert s.db_pool_recycle == 1800
    assert s.db_pool_pre_ping is True

    with patch("app.core.database.create_async_engine") as mock_create:
        build_engine("postgresql+asyncpg://user:pass@localhost:5432/db")
        kwargs = mock_create.call_args.kwargs
        assert kwargs["pool_size"] == 5
        assert kwargs["max_overflow"] == 5
        assert kwargs["pool_timeout"] == 10
        assert kwargs["pool_recycle"] == 1800
        assert kwargs["pool_pre_ping"] is True


@pytest.mark.asyncio
async def test_stat_arb_single_flight_and_bounded_caches() -> None:
    stat_arb_router._CACHE.clear()
    stat_arb_router._SINGLE_FLIGHT_LOCKS.clear()

    call_count = 0

    async def _slow_klines(url: str, **kwargs):
        nonlocal call_count
        call_count += 1
        await asyncio.sleep(0.05)
        resp = MagicMock()
        resp.status_code = 200
        resp.headers = {}
        resp.json.return_value = [[1700000000000 + i * 3600000, 0, 0, 0, 50000 + i] for i in range(60)]
        return resp

    fake_http = AsyncMock()
    fake_http.get = AsyncMock(side_effect=_slow_klines)

    # 5 concurrent cold calls for the same key coalesce into 1 upstream call (no cache stampede)
    results = await asyncio.gather(
        *[stat_arb_router._fetch_closes(fake_http, "BTCUSD", "H1", 60) for _ in range(5)]
    )
    assert call_count == 1
    assert all(r[2] == "binance" for r in results)

    # Conditional cache in feed_runtime enforces max size
    _CONDITIONAL_CACHE.clear()
    now_m = time.monotonic()
    for i in range(_CONDITIONAL_CACHE_MAX_SIZE + 50):
        _conditional_cache_set(f"k:{i}", _ConditionalEntry(payload=i, fetched_mono=now_m + i * 0.001))
    assert len(_CONDITIONAL_CACHE) <= _CONDITIONAL_CACHE_MAX_SIZE

    # MarketWsHub bounded cache pruning preserves XAUUSDc -> XAUUSD normalization and active symbols
    hub = ServerMarketWsHub()
    old_t = time.monotonic() - 4000.0
    for i in range(600):
        sym = f"SYM{i}"
        hub._last_live_tick_at[sym] = old_t + i
        hub._prev_mid[sym] = 100.0 + i
        hub._orderbook_cache[sym] = {"symbol": sym}
        hub._orderbook_updated_at[sym] = old_t + i
    hub.record_tick("XAUUSDc", 2650.0, 2650.5, source="mt5_exness", min_interval=0.0)
    assert "XAUUSD" in hub._prev_mid
    hub.prune_caches()
    assert len(hub._last_live_tick_at) <= hub._MAX_SYMBOL_CACHE
    assert len(hub._orderbook_cache) <= hub._MAX_SYMBOL_CACHE
    assert "XAUUSD" in hub._prev_mid


@pytest.mark.asyncio
async def test_alpaca_healthcheck_uses_data_trades_latest_and_both_auth_headers() -> None:
    ops_router._PROVIDER_PROBE_CACHE.clear()
    ops_router._PROVIDER_PROBE_REASONS.clear()

    seen: dict[str, object] = {}

    async def _fake_get(url: str, **kwargs):
        seen["url"] = url
        seen["headers"] = kwargs.get("headers") or {}
        resp = MagicMock()
        resp.status_code = 200
        return resp

    fake_http = AsyncMock()
    fake_http.get = AsyncMock(side_effect=_fake_get)
    settings = Settings(environment="test", alpaca_api_key="PKTESTKEY123", alpaca_api_secret="SKTESTSECRET456")

    with patch("app.core.http_pool.get_shared_http_client", return_value=fake_http):
        ok, latency_ms, reason = await ops_router._probe_keyed_provider(
            "alpaca",
            "PKTESTKEY123",
            settings=settings,
            env_file={"APCA_API_SECRET_KEY": "SKENVSECRET789"},
            tel={},
            force_refresh=True,
        )

    assert ok is True
    assert latency_ms is not None and latency_ms >= 1
    assert reason == "HTTP 200"
    assert seen["url"] == "https://data.alpaca.markets/v2/stocks/AAPL/trades/latest"
    assert "opra" not in str(seen["url"]).lower()
    assert "api.alpaca.markets/v2/account" not in str(seen["url"]).lower()
    hdrs = seen["headers"]
    assert isinstance(hdrs, dict)
    assert hdrs["APCA-API-KEY-ID"] == "PKTESTKEY123"
    assert hdrs["APCA-API-SECRET-KEY"] == "SKENVSECRET789"
