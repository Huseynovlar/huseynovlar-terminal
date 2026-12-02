from __future__ import annotations

from datetime import UTC, datetime
from pathlib import Path
from unittest.mock import AsyncMock

import httpx
import pytest
from sqlalchemy import select

from app.core.config import Settings
from app.core.feed_runtime import (
    DailyQuotaLimiter,
    FreshnessTag,
    MinIntervalLimiter,
    build_feed_meta,
    compute_backoff_delay,
    dedupe_fingerprint,
    parse_retry_after,
    resilient_get,
)
from app.db.models import EtfFlowHistory
from app.modules.institutional.bmap_feeds import (
    celestrak_2h_limiter,
    fetch_acled_conflicts,
    fetch_barentswatch_ais,
    fetch_copernicus_stac_scenes,
    fetch_jodi_oil_gas_balances,
    normalize_ucdp_event,
    propagate_omm_sgp4,
)
from app.modules.institutional.onchain_feeds import (
    ERC20_TRANSFER_TOPIC,
    classify_whale_transfer,
    fetch_coingecko_global_dominance,
    fetch_etherscan_whale_fallback,
    parse_binance_force_order,
    parse_bybit_liquidation,
    parse_erc20_transfer_log,
    parse_okx_liquidation,
    parse_sosovalue_row,
    persist_etf_flow_rows,
)
from app.modules.intelligence.free_calendars import (
    fetch_alpha_vantage_corporate_calendars,
    fetch_bea_gdp_pce_actuals,
    get_exchange_trading_calendars,
    parse_alpha_vantage_csv,
    parse_bls_ics,
    parse_ical_dt_to_utc,
)
from app.modules.intelligence.free_news_feeds import (
    CURATED_BLUESKY_DIDS,
    fetch_marketaux_watchlist_news,
    parse_bluesky_jetstream_event,
    parse_free_crypto_sse_payload,
)


def test_freshness_tags_and_separated_timestamps():
    obs = "2026-06-15T12:30:00Z"
    pub = "2026-06-15T12:31:00Z"
    fetched = "2026-06-15T12:31:05Z"
    meta = build_feed_meta(
        source="bls_ics",
        freshness=FreshnessTag.DAILY,
        attribution="U.S. BLS",
        observed_at=obs,
        published_at=pub,
        fetched_at=fetched,
    )
    assert meta["freshness"] == "DAILY"
    assert meta["observed_at"] == "2026-06-15T12:30:00+00:00"
    assert meta["published_at"] == "2026-06-15T12:31:00+00:00"
    assert meta["fetched_at"] == "2026-06-15T12:31:05+00:00"
    assert meta["ingested_at"] == meta["fetched_at"]
    assert meta["stale"] is False

    with pytest.raises(ValueError):
        build_feed_meta(source="bad", freshness="REALTIME_FAKE")


def test_dedupe_fingerprint_and_rate_limiters():
    k1 = dedupe_fingerprint("gdelt", "evt-123")
    k2 = dedupe_fingerprint("GDELT", "evt-123")
    k3 = dedupe_fingerprint("gdelt", "evt-456")
    assert k1 == k2
    assert k1 != k3

    fp1 = dedupe_fingerprint("rss", None, title="Fed Holds Rates", url="https://fed.gov/1/")
    fp2 = dedupe_fingerprint("rss", None, title="  fed   holds rates ", url="https://fed.gov/1")
    assert fp1 == fp2

    lim = MinIntervalLimiter(5.0)
    assert lim.try_acquire(100.0) is True
    assert lim.try_acquire(103.0) is False
    assert lim.seconds_until_ready(103.0) == pytest.approx(2.0)
    assert lim.try_acquire(105.0) is True

    quota = DailyQuotaLimiter(25)
    day1 = datetime(2026, 6, 15, 10, 0, tzinfo=UTC)
    day2 = datetime(2026, 6, 16, 0, 5, tzinfo=UTC)
    for _ in range(25):
        assert quota.try_consume(1, now=day1) is True
    assert quota.try_consume(1, now=day1) is False
    assert quota.remaining(now=day1) == 0
    assert quota.remaining(now=day2) == 25


@pytest.mark.asyncio
async def test_resilient_get_etag_304_and_retry_after():
    assert parse_retry_after("12") == 12.0
    delay = compute_backoff_delay(1, base_sec=1.0, cap_sec=10.0, retry_after_header="2")
    assert 2.0 <= delay <= 2.6

    resp_200 = httpx.Response(200, json={"ok": True, "v": 1}, headers={"ETag": '"abc-1"'})
    resp_304 = httpx.Response(304)
    mock_client = AsyncMock(spec=httpx.AsyncClient)
    mock_client.get.side_effect = [resp_200, resp_304]

    data1, code1, cached1 = await resilient_get(mock_client, "https://example.org/feed", cache_key="test:etag:1")
    assert code1 == 200
    assert cached1 is False
    assert data1 == {"ok": True, "v": 1}

    data2, code2, cached2 = await resilient_get(mock_client, "https://example.org/feed", cache_key="test:etag:1")
    assert code2 == 304
    assert cached2 is True
    assert data2 == {"ok": True, "v": 1}
    sent_headers = mock_client.get.call_args_list[1].kwargs["headers"]
    assert sent_headers.get("If-None-Match") == '"abc-1"'


def test_bls_ical_tzid_to_utc_dst_and_honest_missing_forecast():
    # Winter EST (UTC-5): 08:30 America/New_York -> 13:30 UTC
    winter_utc = parse_ical_dt_to_utc("20260114T083000", "America/New_York")
    assert winter_utc == datetime(2026, 1, 14, 13, 30, tzinfo=UTC)

    # Summer EDT (UTC-4): 08:30 America/New_York -> 12:30 UTC
    summer_utc = parse_ical_dt_to_utc("20260715T083000", "America/New_York")
    assert summer_utc == datetime(2026, 7, 15, 12, 30, tzinfo=UTC)

    sample_ics = """BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:bls-cpi-2026-07
DTSTAMP:20260701T120000Z
DTSTART;TZID=America/New_York:20260715T083000
SUMMARY:Consumer Price Index (CPI)
END:VEVENT
BEGIN:VEVENT
UID:bls-nfp-2026-08
DTSTAMP:20260701T120000Z
DTSTART;TZID=Eastern Standard Time:20260807T083000
SUMMARY:Employment Situation (NFP)
END:VEVENT
END:VCALENDAR
"""
    parsed = parse_bls_ics(sample_ics, horizon_days=60, now=datetime(2026, 7, 1, 0, 0, tzinfo=UTC))
    assert len(parsed) == 2
    assert parsed[0]["title"] == "Consumer Price Index (CPI)"
    assert parsed[0]["event_time"] == datetime(2026, 7, 15, 12, 30, tzinfo=UTC)
    assert parsed[0]["forecast"] is None
    assert parsed[0]["impact"] == "High"
    assert parsed[0]["importance_source"] == "internal_rule"
    assert parsed[1]["event_time"] == datetime(2026, 8, 7, 12, 30, tzinfo=UTC)


def test_alpha_vantage_csv_and_pandas_market_calendars():
    earn_csv = (
        "symbol,name,reportDate,fiscalDateEnding,estimate,currency\nAAPL,Apple Inc,2026-07-30,2026-06-30,1.42,USD\n"
    )
    earns = parse_alpha_vantage_csv(earn_csv, "earnings")
    assert len(earns) == 1
    assert earns[0]["symbol"] == "AAPL"
    assert earns[0]["eps_estimate"] == 1.42
    assert earns[0]["report_session"] == "unknown"

    ipo_csv = (
        "symbol,name,ipoDate,priceRangeLow,priceRangeHigh,currency,exchange\n"
        "ACME,Acme Corp,2026-08-10,18,22,USD,NASDAQ\n"
    )
    ipos = parse_alpha_vantage_csv(ipo_csv, "ipo")
    assert len(ipos) == 1
    assert ipos[0]["symbol"] == "ACME"

    ex = get_exchange_trading_calendars(days_ahead=14)
    ex_codes = {e["exchange"] for e in ex["exchanges"]}
    assert {"NYSE", "LSE", "JPX"}.issubset(ex_codes)
    assert ex["meta"]["freshness"] == "DAILY"


def test_bluesky_jetstream_and_crypto_sse_parsers():
    curated_did = next(iter(CURATED_BLUESKY_DIDS.keys()))
    valid_evt = {
        "did": curated_did,
        "kind": "commit",
        "time_us": 1750000000000000,
        "commit": {
            "operation": "create",
            "collection": "app.bsky.feed.post",
            "rkey": "3kxyz",
            "record": {
                "text": "Federal Reserve officials signal patience on policy rates.",
                "createdAt": "2026-06-15T12:00:00Z",
            },
        },
    }
    parsed = parse_bluesky_jetstream_event(valid_evt)
    assert parsed is not None
    assert parsed["source_type"] == "social"
    assert parsed["verification_status"] == "unverified"
    assert parsed["freshness"] == "LIVE"

    # Non-curated DID must be dropped
    assert parse_bluesky_jetstream_event({**valid_evt, "did": "did:plc:randomunknown"}) is None

    sse_item = parse_free_crypto_sse_payload(
        {
            "id": "c1",
            "title": "BTC breaks resistance",
            "url": "https://example.com/btc",
            "sentiment": "bullish",
            "breaking": True,
        }
    )
    assert sse_item is not None
    assert sse_item["sentiment"] == "bullish"
    assert sse_item["is_breaking"] is True
    assert sse_item["freshness"] == "NEAR_REALTIME"


def test_liquidations_whale_engine_and_sosovalue_pending_semantics():
    bin_liq = parse_binance_force_order(
        {"E": 1750000000000, "o": {"s": "BTCUSDT", "S": "SELL", "ap": "95000", "z": "2.5", "T": 1750000000000}}
    )
    assert bin_liq is not None
    assert bin_liq["semantics"] == "1000ms_snapshot_not_full_market_sum"
    assert bin_liq["side"] == "LONG_LIQ"
    assert bin_liq["notional_usd"] == 237500.0

    bybit_liqs = parse_bybit_liquidation(
        {"ts": 1750000000000, "data": [{"s": "ETHUSDT", "S": "Buy", "p": "3200", "v": "10", "T": 1750000000000}]}
    )
    assert len(bybit_liqs) == 1
    assert bybit_liqs[0]["side"] == "SHORT_LIQ"

    okx_liqs = parse_okx_liquidation(
        {
            "data": [
                {
                    "instId": "BTC-USDT-SWAP",
                    "details": [{"bkPx": "94000", "sz": "1.5", "posSide": "long", "ts": "1750000000000"}],
                }
            ]
        }
    )
    assert len(okx_liqs) == 1
    assert okx_liqs[0]["semantics"] == "okx_public_wss_443"

    # SoSoValue T+1 null row MUST be pending, NEVER 0
    pending_row = parse_sosovalue_row(
        {"date": "2026-06-16", "dailyNetInflow": None, "totalNetAssets": 52_000_000_000}, asset="BTC"
    )
    assert pending_row["is_pending"] is True
    assert pending_row["net_inflow_usd"] is None
    assert pending_row["status"] == "pending"

    final_row = parse_sosovalue_row(
        {"date": "2026-06-15", "dailyNetInflow": 185_500_000, "totalNetAssets": 51_800_000_000}, asset="BTC"
    )
    assert final_row["is_pending"] is False
    assert final_row["net_inflow_usd"] == 185_500_000.0

    # Whale Engine: distinguish exchange_internal vs exchange_inflow vs threshold filter
    internal = classify_whale_transfer(
        chain="ethereum",
        symbol="USDT",
        from_addr="0x28c6c06298d514db089934071355e5743bf21d60",  # Binance
        to_addr="0x21a31ee1afc51d94c2efccaa2092ad1028285549",  # Binance
        amount_usd=5_000_000.0,
        tx_hash="0xabc",
    )
    assert internal is not None
    assert internal["flow_type"] == "exchange_internal"
    assert internal["is_internal_transfer"] is True

    inflow = classify_whale_transfer(
        chain="ethereum",
        symbol="USDT",
        from_addr="0x1111111111111111111111111111111111111111",
        to_addr="0x71660c4005ba85c37ccec55d0c4493e66fe775d3",  # Coinbase
        amount_usd=1_200_000.0,
        tx_hash="0xdef",
    )
    assert inflow is not None
    assert inflow["flow_type"] == "exchange_inflow"
    assert inflow["is_internal_transfer"] is False

    # Below threshold ignored
    assert (
        classify_whale_transfer(
            chain="ethereum",
            symbol="USDT",
            from_addr="0x1111111111111111111111111111111111111111",
            to_addr="0x2222222222222222222222222222222222222222",
            amount_usd=10_000.0,
            tx_hash="0xsmall",
        )
        is None
    )

    # ERC-20 Transfer log decoding (1,000,000 USDT = 1_000_000 * 10^6 = 0xe8d4a51000)
    log_alert = parse_erc20_transfer_log(
        {
            "address": "0xdac17f958d2ee523a2206206994597c13d831ec7",
            "topics": [
                ERC20_TRANSFER_TOPIC,
                "0x0000000000000000000000001111111111111111111111111111111111111111",
                "0x00000000000000000000000071660c4005ba85c37ccec55d0c4493e66fe775d3",
            ],
            "data": hex(1_000_000 * 10**6),
            "transactionHash": "0xlog1",
        }
    )
    assert log_alert is not None
    assert log_alert["symbol"] == "USDT"
    assert log_alert["flow_type"] == "exchange_inflow"
    assert log_alert["amount_usd"] == 1_000_000.0


def test_sgp4_propagation_ucdp_separation_and_aisstream_removed():
    # AISStream must be completely absent from Settings and .env.example
    s = Settings(environment="test")
    assert not hasattr(s, "aisstream_api_key")
    env_example = (Path(__file__).resolve().parents[2] / ".env.example").read_text(encoding="utf-8")
    assert "AISSTREAM" not in env_example.upper()

    # CelesTrak 2-hour usage policy limiter
    assert celestrak_2h_limiter().min_interval_sec == 7200.0

    # SGP4 orbit propagation on ISS OMM
    iss_omm = {
        "OBJECT_NAME": "ISS (ZARYA)",
        "OBJECT_ID": "1998-067A",
        "EPOCH": "2025-02-20T12:00:00.000000",
        "MEAN_MOTION": 15.49560532,
        "ECCENTRICITY": 0.0006703,
        "INCLINATION": 51.6416,
        "RA_OF_ASC_NODE": 247.4627,
        "ARG_OF_PERICENTER": 130.5360,
        "MEAN_ANOMALY": 325.0288,
        "EPHEMERIS_TYPE": 0,
        "CLASSIFICATION_TYPE": "U",
        "NORAD_CAT_ID": 25544,
        "ELEMENT_SET_NO": 999,
        "REV_AT_EPOCH": 49612,
        "BSTAR": 0.0001027,
        "MEAN_MOTION_DOT": 0.00016717,
        "MEAN_MOTION_DDOT": 0.0,
    }
    pos = propagate_omm_sgp4(iss_omm, at_time=datetime(2025, 2, 20, 12, 15, tzinfo=UTC))
    assert pos is not None
    assert -90.0 <= pos["lat"] <= 90.0
    assert -180.0 <= pos["lon"] <= 180.0
    assert 300.0 <= pos["alt_km"] <= 550.0
    assert pos["propagator"] == "sgp4"

    # UCDP verified vs candidate separation
    v = normalize_ucdp_event(
        {"id": 1, "country": "Sudan", "latitude": 15.5, "longitude": 32.5, "best": 4}, is_candidate=False
    )
    c = normalize_ucdp_event(
        {"id": 2, "country": "Sudan", "latitude": 15.5, "longitude": 32.5, "best": 2}, is_candidate=True
    )
    assert v["verification_status"] == "verified"
    assert c["verification_status"] == "candidate"


@pytest.mark.asyncio
async def test_optional_adapters_gracefully_skip_when_unset():
    empty_settings = Settings(
        environment="test",
        marketaux_api_key="",
        alpha_vantage_api_key="",
        bea_api_key="",
        sosovalue_api_key="",
        coingecko_demo_api_key="",
        etherscan_api_key="",
        jodi_email="",
        jodi_password="",
        acled_email="",
        acled_password="",
        copernicus_client_id="",
        copernicus_client_secret="",
        barentswatch_client_id="",
        barentswatch_client_secret="",
    )
    assert (await fetch_marketaux_watchlist_news(["AAPL"], settings=empty_settings))["skipped"] is True
    assert (await fetch_alpha_vantage_corporate_calendars(["AAPL"], settings=empty_settings))["skipped"] is True
    assert (await fetch_bea_gdp_pce_actuals(settings=empty_settings))["skipped"] is True
    assert (await fetch_coingecko_global_dominance(settings=empty_settings))["skipped"] is True
    assert (await fetch_etherscan_whale_fallback(settings=empty_settings))["skipped"] is True
    assert (await fetch_jodi_oil_gas_balances(settings=empty_settings))["skipped"] is True
    assert (await fetch_acled_conflicts(settings=empty_settings))["skipped"] is True
    assert (await fetch_copernicus_stac_scenes(settings=empty_settings))["skipped"] is True
    assert (await fetch_barentswatch_ais(settings=empty_settings))["skipped"] is True


@pytest.mark.asyncio
async def test_v22_endpoints_and_sosovalue_db_persistence(client):
    from app.core.database import get_session_factory

    boot = await client.post(
        "/api/v1/auth/bootstrap",
        json={
            "username": "v22admin",
            "email": "v22feeds@huseynovlar.org",
            "password": "StrongPassword123!",
            "full_name": "Feeds Tester",
        },
    )
    assert boot.status_code in (200, 201), boot.text
    token = boot.json()["access_token"]
    headers = {"Authorization": f"Bearer {token}"}

    # Persist SoSoValue rows (1 final + 1 pending null) and verify endpoint returns both accurately
    rows = [
        parse_sosovalue_row(
            {"date": "2026-06-15", "dailyNetInflow": 142_000_000, "totalNetAssets": 51_000_000_000},
            asset="BTC",
        ),
        parse_sosovalue_row(
            {"date": "2026-06-16", "dailyNetInflow": None, "totalNetAssets": 51_000_000_000},
            asset="BTC",
        ),
    ]
    async with get_session_factory()() as db_session:
        saved = await persist_etf_flow_rows(db_session, rows)
        assert saved == 2
        db_items = (
            (await db_session.execute(select(EtfFlowHistory).where(EtfFlowHistory.asset == "BTC"))).scalars().all()
        )
        assert len(db_items) == 2

    r_etf = await client.get("/api/v1/institutional/onchain/etf-flows?asset=BTC", headers=headers)
    assert r_etf.status_code == 200
    etf_body = r_etf.json()
    assert etf_body["asset"] == "BTC"
    assert len(etf_body["history"]) == 2
    pending = next(h for h in etf_body["history"] if h["trade_date"] == "2026-06-16")
    assert pending["is_pending"] is True
    assert pending["net_inflow_usd"] is None

    for path in (
        "/api/v1/intelligence/news/live-streams",
        "/api/v1/intelligence/feeds/health",
        "/api/v1/intelligence/calendar/exchanges?days=14",
        "/api/v1/intelligence/calendar/corporate",
        "/api/v1/intelligence/calendar/regulatory",
        "/api/v1/institutional/onchain/liquidations",
        "/api/v1/institutional/onchain/whales",
        "/api/v1/institutional/onchain/dex",
        "/api/v1/institutional/bmap/earth-observation",
        "/api/v1/institutional/bmap/conflicts",
    ):
        resp = await client.get(path, headers=headers)
        assert resp.status_code == 200, f"Failed {path}: {resp.text}"
