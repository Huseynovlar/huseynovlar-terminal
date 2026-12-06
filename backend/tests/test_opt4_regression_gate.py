"""Optimization Wave 4: Backend, Worker & Database Regression Test Suite.

Covers every item in opt-4-regression-tests-gate.md Section 1:
1. News due-scheduler (`poll_interval_sec`, `HTTP 429` + `Retry-After` non-blocking
   cooldown, concurrent refresh no-double-poll, inverted token index corroboration
   parity with baseline O(N) scan).
2. SSRF protection (`127.0.0.1`, `169.254.169.254`, all RFC1918 ranges, `file://`)
   under async DNS resolution.
3. Economic Calendar batching (bounded SELECT count without N+1, identical persisted rows).
4. Stat Arb bounded concurrency under semaphore and max-size / TTL eviction on
   process-local caches.
5. Alpaca healthcheck (`data.alpaca.markets/v2/stocks/AAPL/trades/latest` with `PK` Paper
   keys) and EA telemetry (`XAUUSDc -> XAUUSD` latest snapshot ordering, auto-reconcile
   `chart_discovery -> ep_ipc`, `USC -> USD` truncation toward zero).
"""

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
from app.core.database import Base
from app.core.feed_runtime import (
    _CONDITIONAL_CACHE,
    _CONDITIONAL_CACHE_MAX_SIZE,
    _conditional_cache_set,
    _ConditionalEntry,
)
from app.core.money import account_amount_to_usd, usc_to_usd_decimal
from app.core.robot_telemetry import normalize_telemetry
from app.db.models import EconomicEvent, NewsItem, NewsSource
from app.modules.intelligence import router as intel_router
from app.modules.ops import router as ops_router
from app.modules.stat_arb import router as stat_arb_router

# ---------------------------------------------------------------------------
# 1. News Due-Scheduler, 429 Cooldown, No Double-Poll, Inverted Token Index
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_news_scheduler_300s_3600s_and_null_last_polled() -> None:
    engine = create_async_engine("sqlite+aiosqlite:///:memory:", future=True)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    session_factory = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)

    intel_router._NEWS_SOURCE_COOLDOWN_UNTIL.clear()
    intel_router._NEWS_INFLIGHT_SOURCES.clear()

    now = datetime.now(UTC)
    async with session_factory() as db:
        db.add_all(
            [
                NewsSource(
                    id="src-300s",
                    name="Wire 300s",
                    url="https://wire300.example.org/rss.xml",
                    category="macro",
                    trust_tier="tier_1",
                    is_verified=True,
                    is_enabled=True,
                    poll_interval_sec=300,
                    last_polled_at=now - timedelta(seconds=180),
                ),
                NewsSource(
                    id="src-3600s",
                    name="Wire 3600s",
                    url="https://wire3600.example.org/rss.xml",
                    category="macro",
                    trust_tier="tier_1",
                    is_verified=True,
                    is_enabled=True,
                    poll_interval_sec=3600,
                    last_polled_at=now - timedelta(seconds=1800),
                ),
                NewsSource(
                    id="src-null",
                    name="Wire Immediate",
                    url="https://wirenull.example.org/rss.xml",
                    category="macro",
                    trust_tier="tier_1",
                    is_verified=True,
                    is_enabled=True,
                    poll_interval_sec=600,
                    last_polled_at=None,
                ),
            ]
        )
        await db.commit()

    polled_urls: list[str] = []

    async def _fake_get(url: str, **kwargs):
        polled_urls.append(url)
        resp = MagicMock()
        resp.status_code = 200
        resp.headers = {}
        resp.raise_for_status = MagicMock()
        resp.text = "<?xml version='1.0'?><rss><channel></channel></rss>"
        return resp

    fake_http = AsyncMock()
    fake_http.get = AsyncMock(side_effect=_fake_get)
    settings = Settings(environment="test")
    loop = asyncio.get_running_loop()
    public_dns = [(2, 1, 6, "", ("93.184.216.34", 443))]

    async def _load_sources(d: AsyncSession, _s: Settings):
        return list((await d.execute(select(NewsSource))).scalars().all())

    # Tick 1: 300s source at 180s elapsed is NOT polled; 3600s skipped; NULL runs immediately
    async with session_factory() as db:
        with (
            patch.object(intel_router, "ensure_default_news_sources", new=_load_sources),
            patch.object(intel_router, "get_shared_http_client", return_value=fake_http),
            patch.object(loop, "getaddrinfo", new=AsyncMock(return_value=public_dns)),
            patch.object(intel_router.ws_hub, "broadcast", new=AsyncMock()),
        ):
            stats = await intel_router.run_news_refresh(db, settings, force=False)

    assert stats["sources_checked"] == 1
    assert stats["sources_skipped"] == 2
    assert polled_urls == ["https://wirenull.example.org/rss.xml"]

    # Advance 300s and 3600s past due windows -> both are now polled
    polled_urls.clear()
    async with session_factory() as db:
        s300 = await db.get(NewsSource, "src-300s")
        s3600 = await db.get(NewsSource, "src-3600s")
        assert s300 is not None and s3600 is not None
        s300.last_polled_at = now - timedelta(seconds=310)
        s3600.last_polled_at = now - timedelta(seconds=3610)
        await db.commit()

    async with session_factory() as db:
        with (
            patch.object(intel_router, "ensure_default_news_sources", new=_load_sources),
            patch.object(intel_router, "get_shared_http_client", return_value=fake_http),
            patch.object(loop, "getaddrinfo", new=AsyncMock(return_value=public_dns)),
            patch.object(intel_router.ws_hub, "broadcast", new=AsyncMock()),
        ):
            stats2 = await intel_router.run_news_refresh(db, settings, force=False)

    assert stats2["sources_checked"] == 2
    assert stats2["sources_skipped"] == 1
    assert set(polled_urls) == {
        "https://wire300.example.org/rss.xml",
        "https://wire3600.example.org/rss.xml",
    }
    await engine.dispose()


@pytest.mark.asyncio
async def test_news_scheduler_429_retry_after_shifts_window_without_blocking_others() -> None:
    engine = create_async_engine("sqlite+aiosqlite:///:memory:", future=True)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    session_factory = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)

    intel_router._NEWS_SOURCE_COOLDOWN_UNTIL.clear()
    intel_router._NEWS_INFLIGHT_SOURCES.clear()

    now = datetime.now(UTC)
    async with session_factory() as db:
        db.add_all(
            [
                NewsSource(
                    id="src-429",
                    name="Rate Limited Feed",
                    url="https://ratelimited.example.org/rss.xml",
                    category="macro",
                    trust_tier="tier_1",
                    is_verified=True,
                    is_enabled=True,
                    poll_interval_sec=60,
                    last_polled_at=now - timedelta(seconds=300),
                ),
                NewsSource(
                    id="src-ok",
                    name="Healthy Feed",
                    url="https://healthy.example.org/rss.xml",
                    category="macro",
                    trust_tier="tier_1",
                    is_verified=True,
                    is_enabled=True,
                    poll_interval_sec=60,
                    last_polled_at=now - timedelta(seconds=300),
                ),
            ]
        )
        await db.commit()

    polled: list[str] = []

    async def _fake_get(url: str, **kwargs):
        polled.append(url)
        resp = MagicMock()
        if "ratelimited" in url:
            resp.status_code = 429
            resp.headers = {"Retry-After": "180"}
            return resp
        resp.status_code = 200
        resp.headers = {}
        resp.raise_for_status = MagicMock()
        resp.text = """<?xml version="1.0"?><rss><channel>
          <item>
            <title>ECB keeps benchmark deposit rate unchanged amid cooling inflation</title>
            <link>https://healthy.example.org/ecb-hold</link>
            <description>Policy statement confirms data-dependent path.</description>
          </item>
        </channel></rss>"""
        return resp

    fake_http = AsyncMock()
    fake_http.get = AsyncMock(side_effect=_fake_get)
    settings = Settings(environment="test")
    loop = asyncio.get_running_loop()
    public_dns = [(2, 1, 6, "", ("93.184.216.34", 443))]

    async def _load_sources(d: AsyncSession, _s: Settings):
        return list((await d.execute(select(NewsSource))).scalars().all())

    async with session_factory() as db:
        with (
            patch.object(intel_router, "ensure_default_news_sources", new=_load_sources),
            patch.object(intel_router, "get_shared_http_client", return_value=fake_http),
            patch.object(loop, "getaddrinfo", new=AsyncMock(return_value=public_dns)),
            patch.object(intel_router.ws_hub, "broadcast", new=AsyncMock()),
        ):
            stats = await intel_router.run_news_refresh(db, settings, force=False)

    assert "src-429" in stats["failed_sources"]
    assert stats["inserted"] == 1
    assert intel_router._NEWS_SOURCE_COOLDOWN_UNTIL.get("src-429", 0.0) > time.monotonic() + 100.0

    # Even if both sources look overdue by last_polled_at, src-429 stays in cooldown while src-ok polls normally
    polled.clear()
    async with session_factory() as db:
        for sid in ("src-429", "src-ok"):
            src = await db.get(NewsSource, sid)
            assert src is not None
            src.last_polled_at = now - timedelta(seconds=600)
        await db.commit()

    async with session_factory() as db:
        with (
            patch.object(intel_router, "ensure_default_news_sources", new=_load_sources),
            patch.object(intel_router, "get_shared_http_client", return_value=fake_http),
            patch.object(loop, "getaddrinfo", new=AsyncMock(return_value=public_dns)),
            patch.object(intel_router.ws_hub, "broadcast", new=AsyncMock()),
        ):
            stats2 = await intel_router.run_news_refresh(db, settings, force=False)

    assert stats2["sources_checked"] == 1
    assert stats2["sources_skipped"] == 1
    assert polled == ["https://healthy.example.org/rss.xml"]
    await engine.dispose()


@pytest.mark.asyncio
async def test_news_scheduler_concurrent_refresh_prevents_double_poll() -> None:
    engine = create_async_engine("sqlite+aiosqlite:///:memory:", future=True)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    session_factory = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)

    intel_router._NEWS_SOURCE_COOLDOWN_UNTIL.clear()
    intel_router._NEWS_INFLIGHT_SOURCES.clear()

    async with session_factory() as db:
        db.add(
            NewsSource(
                id="src-concurrent",
                name="Concurrent Feed",
                url="https://concurrent.example.org/rss.xml",
                category="macro",
                trust_tier="tier_1",
                is_verified=True,
                is_enabled=True,
                poll_interval_sec=120,
                last_polled_at=None,
            )
        )
        await db.commit()

    fetch_count = 0

    async def _slow_get(url: str, **kwargs):
        nonlocal fetch_count
        fetch_count += 1
        await asyncio.sleep(0.08)
        resp = MagicMock()
        resp.status_code = 200
        resp.headers = {}
        resp.raise_for_status = MagicMock()
        resp.text = "<?xml version='1.0'?><rss><channel></channel></rss>"
        return resp

    fake_http = AsyncMock()
    fake_http.get = AsyncMock(side_effect=_slow_get)
    settings = Settings(environment="test")
    loop = asyncio.get_running_loop()
    public_dns = [(2, 1, 6, "", ("93.184.216.34", 443))]

    async def _load_sources(d: AsyncSession, _s: Settings):
        return list((await d.execute(select(NewsSource))).scalars().all())

    async def _run_once():
        async with session_factory() as db:
            return await intel_router.run_news_refresh(db, settings, force=False)

    with (
        patch.object(intel_router, "ensure_default_news_sources", new=_load_sources),
        patch.object(intel_router, "get_shared_http_client", return_value=fake_http),
        patch.object(loop, "getaddrinfo", new=AsyncMock(return_value=public_dns)),
        patch.object(intel_router.ws_hub, "broadcast", new=AsyncMock()),
    ):
        res_a, res_b = await asyncio.gather(_run_once(), _run_once())

    assert fetch_count == 1
    assert res_a["sources_checked"] + res_b["sources_checked"] == 1
    assert "src-concurrent" not in intel_router._NEWS_INFLIGHT_SOURCES
    await engine.dispose()


def test_inverted_token_index_corroboration_matches_baseline_scan() -> None:
    def _baseline_find(
        tokens: set[str],
        source_name: str,
        candidates: list[tuple[NewsItem, set[str]]],
    ) -> NewsItem | None:
        if len(tokens) < 3:
            return None
        for cand_row, cand_toks in candidates:
            if cand_row.source == source_name:
                continue
            shared = len(tokens & cand_toks)
            union_len = len(tokens | cand_toks)
            if shared >= 3 or (union_len > 0 and (shared / union_len) >= 0.45):
                return cand_row
        return None

    seed_items = [
        ("n1", "Reuters", "Federal Reserve signals emergency interest rate cut amid gold rally"),
        ("n2", "Bloomberg", "OPEC extends crude oil production curbs through fourth quarter"),
        ("n3", "CNBC", "Nvidia quarterly revenue beats Wall Street estimates on AI demand"),
        ("n4", "FT", "Gold surges higher"),
    ]
    candidates: list[tuple[NewsItem, set[str]]] = []
    token_index: dict[str, list[int]] = {}
    for nid, src, title in seed_items:
        row = NewsItem(id=nid, source=src, title=title, url=f"https://example.org/{nid}")
        intel_router._index_corroboration_candidate(
            candidates, token_index, row, intel_router._headline_tokens(title)
        )

    probes = [
        # 3+ shared tokens from distinct source -> matches n1
        ("WSJ", "Federal Reserve signals emergency interest rate cut as bullion surges"),
        # Same source as n1 -> must NOT self-corroborate
        ("Reuters", "Federal Reserve signals emergency interest rate cut as bullion surges"),
        # Jaccard >= 0.45 with 2 shared tokens against n4 ("gold", "surges", "higher") -> matches n4
        ("MarketWatch", "Gold surges bullion"),
        # Completely unrelated -> None
        ("WSJ", "European parliament approves maritime shipping emissions treaty"),
        # Too short (< 3 tokens) -> None
        ("WSJ", "Gold surges"),
        # 3+ shared tokens matching n2
        ("AP", "OPEC extends crude oil production curbs into next year"),
    ]

    for src, title in probes:
        toks = intel_router._headline_tokens(title)
        expected = _baseline_find(toks, src, candidates)
        actual = intel_router._find_corroborating_candidate(toks, src, candidates, token_index)
        assert actual is expected, f"Mismatch for ({src}, {title!r}): {actual} != {expected}"


# ---------------------------------------------------------------------------
# 2. SSRF Protection Regression under Async DNS
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "bad_url",
    [
        "http://127.0.0.1/feed.xml",
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.1/internal.xml",
        "http://172.16.0.1/internal.xml",
        "http://192.168.1.1/router.xml",
        "http://[::ffff:127.0.0.1]/feed.xml",
        "file:///etc/passwd",
    ],
)
async def test_ssrf_blocks_literal_private_metadata_and_file_urls(bad_url: str) -> None:
    with pytest.raises(HTTPException) as exc_info:
        await intel_router.validate_safe_external_url_async(bad_url)
    assert exc_info.value.status_code == 400


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "resolved_ip",
    [
        "127.0.0.1",
        "169.254.169.254",
        "10.12.34.56",
        "172.20.10.5",
        "192.168.0.42",
    ],
)
async def test_ssrf_blocks_async_dns_resolving_to_private_or_metadata_ips(resolved_ip: str) -> None:
    loop = asyncio.get_running_loop()
    dns_records = [(2, 1, 6, "", (resolved_ip, 443))]
    with patch.object(loop, "getaddrinfo", new=AsyncMock(return_value=dns_records)):
        with pytest.raises(HTTPException) as exc_info:
            await intel_router.validate_safe_external_url_async("https://rebind-test.example.org/rss.xml")
        assert exc_info.value.status_code == 400


# ---------------------------------------------------------------------------
# 3. Economic Calendar Batching (No N+1 & Identical Persisted Rows)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_calendar_refresh_bounded_queries_and_identical_persisted_rows() -> None:
    engine = create_async_engine("sqlite+aiosqlite:///:memory:", future=True)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    session_factory = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)

    now = datetime.now(UTC)
    ff_events = [
        {
            "title": f"CPI Release {i}",
            "country": "USD",
            "date": (now + timedelta(hours=i + 1)).isoformat(),
            "impact": "High" if i % 2 == 0 else "Medium",
            "forecast": f"{i}.2%",
            "previous": f"{i}.1%",
        }
        for i in range(25)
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

    async def _run() -> dict:
        with (
            patch.object(intel_router, "get_shared_http_client", return_value=fake_http),
            patch(
                "app.modules.intelligence.free_calendars.fetch_bls_official_calendar",
                new=AsyncMock(return_value=[]),
            ),
            patch("app.modules.intelligence.free_calendars.fetch_fred_release_dates", new=AsyncMock(return_value=[])),
            patch.object(intel_router.ws_hub, "broadcast", new=AsyncMock()),
        ):
            async with session_factory() as db:
                return await intel_router.run_calendar_refresh(db, settings)

    res1 = await _run()
    assert res1["inserted"] >= 25
    assert select_count <= 2, f"Expected <=2 batched SELECTs, got {select_count}"

    async with session_factory() as db:
        rows_after_1 = sorted(
            (e.title, e.currency, e.impact, e.forecast, e.previous)
            for e in (await db.execute(select(EconomicEvent))).scalars().all()
        )

    select_count = 0
    res2 = await _run()
    assert res2["inserted"] == 0
    assert res2["updated"] == 25
    assert select_count <= 2, f"Expected <=2 batched SELECTs on re-run, got {select_count}"

    async with session_factory() as db:
        rows_after_2 = sorted(
            (e.title, e.currency, e.impact, e.forecast, e.previous)
            for e in (await db.execute(select(EconomicEvent))).scalars().all()
        )

    assert rows_after_1 == rows_after_2
    await engine.dispose()


# ---------------------------------------------------------------------------
# 4. Stat Arb Semaphore Concurrency Bound & Cache Max-Size / TTL Eviction
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_stat_arb_screener_semaphore_bounds_concurrency() -> None:
    in_flight = 0
    peak_in_flight = 0

    async def _tracked_fetch(_http, sym: str, tf: str, lookback: int):
        nonlocal in_flight, peak_in_flight
        in_flight += 1
        peak_in_flight = max(peak_in_flight, in_flight)
        await asyncio.sleep(0.03)
        in_flight -= 1
        ts, px = stat_arb_router._synthetic_series(sym, lookback, 60)
        return (ts, px, "synthetic_test")

    dummy_user = MagicMock()
    with (
        patch.object(stat_arb_router, "_fetch_closes", side_effect=_tracked_fetch),
        patch.object(stat_arb_router, "get_shared_http_client", return_value=AsyncMock()),
    ):
        result = await stat_arb_router.get_stat_arb_screener(
            universe="crypto",
            tf="H1",
            period=None,
            lookback=120,
            entry_z=2.0,
            exit_z=0.2,
            stop_z=3.5,
            _=dummy_user,
        )

    assert len(result["pairs"]) >= 8
    assert 2 <= peak_in_flight <= stat_arb_router._STAT_ARB_CONCURRENCY


def test_process_local_caches_enforce_max_size_and_ttl_eviction() -> None:
    # 1. Stat Arb bounded LRU + TTL cache
    stat_arb_router._CACHE.clear()
    stat_arb_router._SINGLE_FLIGHT_LOCKS.clear()

    # TTL eviction on read
    stat_arb_router._CACHE["expired-key"] = (time.monotonic() - 1.0, "stale")
    assert stat_arb_router._cache_get("expired-key") is None
    assert "expired-key" not in stat_arb_router._CACHE

    # Max-size LRU eviction
    total_to_insert = stat_arb_router._CACHE_MAX_SIZE + 40
    for i in range(total_to_insert):
        stat_arb_router._cache_set(f"k:{i}", i, ttl_sec=120.0)
    assert len(stat_arb_router._CACHE) <= stat_arb_router._CACHE_MAX_SIZE
    assert stat_arb_router._cache_get("k:0") is None
    assert stat_arb_router._cache_get(f"k:{total_to_insert - 1}") == total_to_insert - 1

    # 2. feed_runtime conditional cache max-size eviction
    _CONDITIONAL_CACHE.clear()
    now_m = time.monotonic()
    for i in range(_CONDITIONAL_CACHE_MAX_SIZE + 30):
        _conditional_cache_set(f"feed:{i}", _ConditionalEntry(payload=i, fetched_mono=now_m + i * 0.001))
    assert len(_CONDITIONAL_CACHE) <= _CONDITIONAL_CACHE_MAX_SIZE

    # 3. News cooldown map expired-entry pruning
    intel_router._NEWS_SOURCE_COOLDOWN_UNTIL.clear()
    past = time.monotonic() - 10.0
    for i in range(intel_router._NEWS_COOLDOWN_MAX_ENTRIES + 10):
        intel_router._NEWS_SOURCE_COOLDOWN_UNTIL[f"old-{i}"] = past
    intel_router._set_news_source_cooldown("fresh-src", 60.0)
    assert "fresh-src" in intel_router._NEWS_SOURCE_COOLDOWN_UNTIL
    assert len(intel_router._NEWS_SOURCE_COOLDOWN_UNTIL) == 1


# ---------------------------------------------------------------------------
# 5. Alpaca Healthcheck (PK Paper Keys) & EA Telemetry Regression
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_alpaca_healthcheck_pk_paper_keys_and_ea_telemetry_regression(client) -> None:
    # A. Alpaca healthcheck probes data.alpaca.markets/v2/stocks/AAPL/trades/latest with PK paper keys
    ops_router._PROVIDER_PROBE_CACHE.clear()
    ops_router._PROVIDER_PROBE_REASONS.clear()
    captured: dict[str, object] = {}

    async def _fake_alpaca_get(url: str, **kwargs):
        captured["url"] = url
        captured["headers"] = kwargs.get("headers") or {}
        resp = MagicMock()
        resp.status_code = 200
        return resp

    fake_http = AsyncMock()
    fake_http.get = AsyncMock(side_effect=_fake_alpaca_get)
    settings = Settings(environment="test", alpaca_api_key="PKPAPERKEY999", alpaca_api_secret="SKPAPERSECRET999")

    with patch("app.core.http_pool.get_shared_http_client", return_value=fake_http):
        ok, latency_ms, reason = await ops_router._probe_keyed_provider(
            "alpaca",
            "PKPAPERKEY999",
            settings=settings,
            env_file={},
            tel={},
            force_refresh=True,
        )

    assert ok is True
    assert latency_ms is not None and latency_ms >= 1
    assert reason == "HTTP 200"
    assert captured["url"] == "https://data.alpaca.markets/v2/stocks/AAPL/trades/latest"
    assert captured["headers"]["APCA-API-KEY-ID"] == "PKPAPERKEY999"  # type: ignore[index]
    assert captured["headers"]["APCA-API-SECRET-KEY"] == "SKPAPERSECRET999"  # type: ignore[index]

    # B. USC -> USD truncation toward zero (never rounds up)
    assert str(usc_to_usd_decimal(4305.99)) == "43.05"
    assert str(usc_to_usd_decimal(-4305.99)) == "-43.05"
    assert account_amount_to_usd(4305.99, "USC", 100.0) == 43.05
    norm = normalize_telemetry({"telemetry": {"balance": 4305.99, "day_pnl": -145.99}}, "XAUUSDc", "USC")
    assert norm["canonical_symbol"] == "XAUUSD"
    assert norm["money_display"]["balance"] == "¢4,305.99 ($43.05)"
    assert norm["money_display"]["day_pnl"] == "-¢145.99 (-$1.45)"

    # C. XAUUSDc -> XAUUSD auto-reconcile (chart_discovery -> ep_ipc) & latest snapshot ordering
    boot = await client.post(
        "/api/v1/auth/bootstrap",
        json={"username": "opt4owner", "email": "opt4@example.com", "password": "VeryStrongPassword!2026"},
    )
    auth = {"Authorization": f"Bearer {boot.json()['access_token']}"}
    broker = (await client.post("/api/v1/brokers", headers=auth, json={"name": "Opt4 Broker"})).json()
    acc = (
        await client.post(
            "/api/v1/accounts",
            headers=auth,
            json={
                "profile_id": broker["id"],
                "name": "Cent Opt4",
                "currency": "USC",
                "mt5_login": "253752799",
                "mt5_server": "Exness-MT5Real",
            },
        )
    ).json()
    placeholder = (
        await client.post(
            "/api/v1/robots",
            headers=auth,
            json={
                "account_id": acc["id"],
                "magic_number": 316099,
                "name": "XAUUSD",
                "symbol": "XAUUSDc",
                "timeframe": "M5",
            },
        )
    ).json()

    now = datetime.now(UTC)
    # 1) chart_discovery placeholder
    r1 = await client.post(
        "/api/v1/ingest/snapshot",
        headers={"X-Account-Api-Key": acc["api_key"]},
        json={
            "balance": 4305.99,
            "equity": 4305.99,
            "algo_trading_enabled": True,
            "robot_states": [
                {
                    "magic_number": 316099,
                    "ea_name": "XAUUSD",
                    "symbol": "XAUUSDc",
                    "state_json": {
                        "source": "chart_discovery",
                        "symbol": "XAUUSDc",
                        "updated_at_utc": (now - timedelta(seconds=30)).isoformat(),
                        "telemetry": {"balance": 4000.0},
                    },
                }
            ],
        },
    )
    assert r1.status_code == 200

    # 2) ep_ipc real magic auto-reconciles chart_discovery placeholder in-place
    r2 = await client.post(
        "/api/v1/ingest/snapshot",
        headers={"X-Account-Api-Key": acc["api_key"]},
        json={
            "balance": 4305.99,
            "equity": 4305.99,
            "algo_trading_enabled": True,
            "robot_states": [
                {
                    "magic_number": 20268888,
                    "ea_name": "",
                    "symbol": "XAUUSDc",
                    "state_json": {
                        "source": "ep_ipc",
                        "symbol": "XAUUSDc",
                        "updated_at_utc": now.isoformat(),
                        "telemetry": {"balance": 4305.99, "zones": {"sell": 2700.0, "buy": 2650.0}},
                    },
                }
            ],
        },
    )
    assert r2.status_code == 200
    assert r2.json()["robots_updated"] == 1

    # 3) Out-of-order stale snapshot is rejected so latest snapshot wins
    r3 = await client.post(
        "/api/v1/ingest/snapshot",
        headers={"X-Account-Api-Key": acc["api_key"]},
        json={
            "balance": 4305.99,
            "equity": 4305.99,
            "algo_trading_enabled": True,
            "robot_states": [
                {
                    "magic_number": 20268888,
                    "symbol": "XAUUSDc",
                    "state_json": {
                        "source": "ep_ipc",
                        "symbol": "XAUUSDc",
                        "updated_at_utc": (now - timedelta(seconds=10)).isoformat(),
                        "telemetry": {"balance": 1111.0},
                    },
                }
            ],
        },
    )
    assert r3.status_code == 200
    assert r3.json()["robots_updated"] == 0

    hub = await client.get("/api/v1/assets/XAUUSD", headers=auth)
    assert hub.status_code == 200
    stored = next(r for r in hub.json()["robots"] if r["id"] == placeholder["id"])
    assert stored["magic_number"] == 20268888
    assert stored["live_state_json"]["canonical_symbol"] == "XAUUSD"
    assert stored["live_state_json"]["telemetry"]["balance"] == 4305.99
    assert stored["live_state_json"]["money_display"]["balance"] == "¢4,305.99 ($43.05)"
