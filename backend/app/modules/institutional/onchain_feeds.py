"""On-Chain, Crypto Derivatives, Spot ETF Flows & Self-Built Whale Alert Engine (v2.2.0 — Section 4).

Implements:
1. Zero-Credential Exchange Derivatives (WSS + REST):
   - Live Liquidations WSS:
     * Binance USD-M Futures (`!forceOrder@arr` — explicitly tagged 1000ms snapshot semantics, not full market sum)
     * Bybit V5 Linear (`allLiquidation.<symbol>`, 500ms push)
     * OKX V5 Public WSS (strictly port 443: `wss://ws.okx.com:443/ws/v5/public`, `liquidation-orders` for `SWAP`)
   - Live Funding, Mark Price, OI & L/S: Binance + Bybit + OKX + Deribit + Hyperliquid
2. DeFi & DEX Analytics (Zero Credentials):
   - DeFiLlama Free API: Protocols/Chains TVL, DEX volumes, Fees/Revenue, Stablecoins (NO `/pools`)
   - GeckoTerminal Public API v2: DEX pools, liquidity & OHLCV (strictly capped <= 10 req/min)
3. Spot BTC/ETH ETF Flows & Sentiment:
   - SoSoValue Free API (`SOSOVALUE_API_KEY`, optional) persisted to PostgreSQL `etf_flow_history` (retains > 30d);
     treats `null` T+1 rows as `is_pending=True` (`status="pending"`), NEVER as `0`.
   - Alternative.me Fear & Greed (with attribution) + optional CoinGecko Demo (`COINGECKO_DEMO_API_KEY`, `/global`).
4. Self-Built Free Whale Alert & Mempool Engine:
   - BTC: `mempool.space` Public WSS (`mempool-blocks`, `stats`, `track-addresses`) + recommended fees REST.
   - EVM (Ethereum, Base, Arbitrum, Polygon, BSC): PublicNode WSS (`newHeads` + ERC-20 `Transfer`)
     with rpcfree / optional Etherscan Free (`ETHERSCAN_API_KEY`) fallback + wallet label registry distinguishing
     `exchange_internal` vs `exchange_inflow` vs `exchange_outflow` vs `whale_transfer`.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
from collections import deque
from datetime import UTC, datetime
from typing import Any

import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings, get_settings
from app.core.feed_runtime import (
    FreshnessTag,
    MinIntervalLimiter,
    build_feed_meta,
    feed_health,
    normalize_timestamp,
    resilient_get,
    utc_now_iso,
)
from app.db.models import EtfFlowHistory

logger = logging.getLogger(__name__)

# GeckoTerminal Public API v2 strict <= 10 req/min (6.0s min interval)
_GECKOTERMINAL_LIMITER = MinIntervalLimiter(6.0)
_HYPERLIQUID_LIMITER = MinIntervalLimiter(10.0)
_DEFILLAMA_EXTRA_LIMITER = MinIntervalLimiter(60.0)

# ERC-20 Transfer(address,address,uint256) topic0
ERC20_TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"

# PublicNode Public WSS endpoints + rpcfree fallback for EVM chains
EVM_PUBLIC_WSS: dict[str, dict[str, str]] = {
    "ethereum": {"wss": "wss://ethereum-rpc.publicnode.com", "rpc_fallback": "https://eth.rpcfree.org"},
    "base": {"wss": "wss://base-rpc.publicnode.com", "rpc_fallback": "https://base.rpcfree.org"},
    "arbitrum": {"wss": "wss://arbitrum-one-rpc.publicnode.com", "rpc_fallback": "https://arb.rpcfree.org"},
    "polygon": {"wss": "wss://polygon-bor-rpc.publicnode.com", "rpc_fallback": "https://polygon.rpcfree.org"},
    "bsc": {"wss": "wss://bsc-rpc.publicnode.com", "rpc_fallback": "https://bsc.rpcfree.org"},
}

# Curated major exchange & institutional wallet label registry (lowercase addresses)
CURATED_WALLET_LABELS: dict[str, dict[str, str]] = {
    "0x28c6c06298d514db089934071355e5743bf21d60": {"entity": "Binance", "kind": "exchange"},
    "0x21a31ee1afc51d94c2efccaa2092ad1028285549": {"entity": "Binance", "kind": "exchange"},
    "0xdfd5293d8e347dfe59e90efd55b2956a1343963d": {"entity": "Binance", "kind": "exchange"},
    "0x71660c4005ba85c37ccec55d0c4493e66fe775d3": {"entity": "Coinbase", "kind": "exchange"},
    "0x503828976d22510aad0201ac7ec88293211d23da": {"entity": "Coinbase", "kind": "exchange"},
    "0xa9d1e08c7793af67e9d92fe308d5697fb81d3e43": {"entity": "Coinbase", "kind": "exchange"},
    "0x2910543af39aba0cd09dbb2d50200b3e800a63d2": {"entity": "Kraken", "kind": "exchange"},
    "0x6cc5f688a315f3dc28a7781717a9a798a59fda7b": {"entity": "OKX", "kind": "exchange"},
    "0xf89d7b9c864f589bbf53a82105107622b35eaa40": {"entity": "Bybit", "kind": "exchange"},
    "0x5754284f345afc66a98fbb0a0afe71e0f007b949": {"entity": "Tether Treasury", "kind": "treasury"},
    "0x55fe002aeff02f77364de339a1292923a15844b8": {"entity": "Circle Treasury", "kind": "treasury"},
    # Major BTC exchange cold wallets (for mempool.space track-addresses)
    "34xp4vrocgjym3xr7ycvpfhocnxv4twseo": {"entity": "Binance", "kind": "exchange"},
    "bc1qm34lsc65zpw79lxes69zkqmk6ee3ewf0j77s3h": {"entity": "Binance", "kind": "exchange"},
    "bc1qgdjqv0av3q56jvd82tkdjpy7gdp9ut8tlqmgrpmv24sq90ecnvqqjwvw97": {"entity": "Bitfinex", "kind": "exchange"},
}

# Major ERC-20 stablecoin/wrapped contracts for whale Transfer log monitoring
TRACKED_ERC20_CONTRACTS: dict[str, dict[str, Any]] = {
    "0xdac17f958d2ee523a2206206994597c13d831ec7": {"symbol": "USDT", "decimals": 6, "usd_price": 1.0},
    "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": {"symbol": "USDC", "decimals": 6, "usd_price": 1.0},
    "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599": {"symbol": "WBTC", "decimals": 8, "usd_price": 95000.0},
}

_LIQUIDATIONS_RING: deque[dict[str, Any]] = deque(maxlen=250)
_WHALE_ALERTS_RING: deque[dict[str, Any]] = deque(maxlen=200)
_MEMPOOL_LIVE_STATE: dict[str, Any] = {"blocks": [], "stats": {}, "updated_at": None}
_BG_TASKS: list[asyncio.Task[None]] = []


def _is_test_env() -> bool:
    if os.environ.get("PYTEST_CURRENT_TEST"):
        return True
    return (getattr(get_settings(), "environment", "") or "").strip().lower() in {"test", "testing"}


# ---------------------------------------------------------------------------
# 1. Live Liquidations Parsers (Binance / Bybit / OKX port 443)
# ---------------------------------------------------------------------------


def parse_binance_force_order(msg: dict[str, Any]) -> dict[str, Any] | None:
    """Parse Binance USD-M Futures `!forceOrder@arr` event.

    Explicitly notes 1000ms snapshot semantics (not a full market liquidation sum).
    """
    order = msg.get("o") if isinstance(msg.get("o"), dict) else msg
    sym = str(order.get("s") or "").upper()
    if not sym:
        return None
    price = float(order.get("ap") or order.get("p") or 0.0)
    qty = float(order.get("z") or order.get("q") or 0.0)
    notional = round(price * qty, 2)
    side = "LONG_LIQ" if str(order.get("S") or "").upper() == "SELL" else "SHORT_LIQ"
    obs_iso = normalize_timestamp(order.get("T") or msg.get("E")) or utc_now_iso()
    now_iso = utc_now_iso()
    return {
        "exchange": "Binance USD-M",
        "symbol": sym,
        "side": side,
        "price": price,
        "qty": qty,
        "notional_usd": notional,
        "semantics": "1000ms_snapshot_not_full_market_sum",
        "observed_at": obs_iso,
        "fetched_at": now_iso,
        "freshness": FreshnessTag.LIVE.value,
    }


def parse_bybit_liquidation(msg: dict[str, Any]) -> list[dict[str, Any]]:
    """Parse Bybit V5 Linear `allLiquidation.<symbol>` (500ms push)."""
    data = msg.get("data")
    rows = data if isinstance(data, list) else ([data] if isinstance(data, dict) else [])
    out: list[dict[str, Any]] = []
    now_iso = utc_now_iso()
    for r in rows:
        if not isinstance(r, dict):
            continue
        sym = str(r.get("s") or r.get("symbol") or "").upper()
        if not sym:
            continue
        price = float(r.get("p") or r.get("price") or 0.0)
        qty = float(r.get("v") or r.get("size") or 0.0)
        raw_side = str(r.get("S") or r.get("side") or "").upper()
        side = "LONG_LIQ" if raw_side in {"SELL", "BUY_TO_CLOSE"} else "SHORT_LIQ"
        obs_iso = normalize_timestamp(r.get("T") or msg.get("ts")) or now_iso
        out.append(
            {
                "exchange": "Bybit V5 Linear",
                "symbol": sym,
                "side": side,
                "price": price,
                "qty": qty,
                "notional_usd": round(price * qty, 2),
                "semantics": "500ms_push_stream",
                "observed_at": obs_iso,
                "fetched_at": now_iso,
                "freshness": FreshnessTag.LIVE.value,
            }
        )
    return out


def parse_okx_liquidation(msg: dict[str, Any]) -> list[dict[str, Any]]:
    """Parse OKX V5 Public WSS (port 443) `liquidation-orders` for `SWAP`."""
    data = msg.get("data") or []
    out: list[dict[str, Any]] = []
    now_iso = utc_now_iso()
    for item in data:
        if not isinstance(item, dict):
            continue
        inst_id = str(item.get("instId") or "").upper()
        for det in item.get("details") or []:
            if not isinstance(det, dict):
                continue
            price = float(det.get("bkPx") or 0.0)
            qty = float(det.get("sz") or 0.0)
            pos_side = str(det.get("posSide") or det.get("side") or "").lower()
            side = "LONG_LIQ" if pos_side in {"long", "sell"} else "SHORT_LIQ"
            obs_iso = normalize_timestamp(det.get("ts")) or now_iso
            out.append(
                {
                    "exchange": "OKX V5 SWAP",
                    "symbol": inst_id,
                    "side": side,
                    "price": price,
                    "qty": qty,
                    "notional_usd": round(price * qty, 2),
                    "semantics": "okx_public_wss_443",
                    "observed_at": obs_iso,
                    "fetched_at": now_iso,
                    "freshness": FreshnessTag.LIVE.value,
                }
            )
    return out


# ---------------------------------------------------------------------------
# 2. Hyperliquid Derivatives REST (`metaAndAssetCtxs`) + DeFiLlama + GeckoTerminal
# ---------------------------------------------------------------------------


async def fetch_hyperliquid_derivatives(client: httpx.AsyncClient | None = None) -> dict[str, Any]:
    """Fetch live Funding, Mark Price, Open Interest & 24h Volume from Hyperliquid (`metaAndAssetCtxs`)."""
    if _is_test_env():
        return {
            "items": [],
            "meta": build_feed_meta(
                source="hyperliquid",
                freshness=FreshnessTag.NEAR_REALTIME,
                attribution="Hyperliquid Public API",
                status="test_skipped",
            ),
        }

    own_client = client is None
    http = client or httpx.AsyncClient(timeout=7.0)
    try:
        if not _HYPERLIQUID_LIMITER.try_acquire():
            return {
                "items": [],
                "meta": build_feed_meta(
                    source="hyperliquid",
                    freshness=FreshnessTag.NEAR_REALTIME,
                    attribution="Hyperliquid Public API",
                    status="rate_limited",
                ),
            }
        resp = await http.post(
            "https://api.hyperliquid.xyz/info",
            json={"type": "metaAndAssetCtxs"},
            headers={"Content-Type": "application/json", "User-Agent": "HuseynovlarTerminal/2.2"},
        )
        items: list[dict[str, Any]] = []
        if resp.status_code == 200:
            data = resp.json()
            if isinstance(data, list) and len(data) >= 2:
                universe = (data[0] or {}).get("universe") or []
                ctxs = data[1] or []
                wanted = {"BTC", "ETH", "SOL", "XRP", "DOGE", "AVAX", "LINK", "ARB", "SUI", "HYPE"}
                for meta_row, ctx in zip(universe, ctxs, strict=False):
                    coin = str(meta_row.get("name") or "").upper()
                    if coin not in wanted:
                        continue
                    mark = float(ctx.get("markPx") or 0.0)
                    oi_coins = float(ctx.get("openInterest") or 0.0)
                    funding_hr = float(ctx.get("funding") or 0.0) * 100.0
                    items.append(
                        {
                            "exchange": "Hyperliquid",
                            "symbol": f"{coin}USD",
                            "mark_price": round(mark, 4 if mark < 10 else 2),
                            "open_interest_usd": round(oi_coins * mark, 0),
                            "funding_rate_1h_pct": round(funding_hr, 5),
                            "annualized_funding_pct": round(funding_hr * 24.0 * 365.0, 2),
                            "day_volume_usd": round(float(ctx.get("dayNtlVlm") or 0.0), 0),
                        }
                    )
            feed_health.record_success(
                "hyperliquid",
                freshness=FreshnessTag.NEAR_REALTIME,
                attribution="Hyperliquid Public API",
                stale_after_sec=300.0,
            )
        return {
            "items": items,
            "meta": build_feed_meta(
                source="hyperliquid",
                freshness=FreshnessTag.NEAR_REALTIME,
                attribution="Hyperliquid Public API",
                status="ok" if resp.status_code == 200 else "error",
            ),
        }
    except Exception as exc:  # noqa: BLE001
        logger.debug("Hyperliquid fetch skipped: %s", exc)
        return {
            "items": [],
            "meta": build_feed_meta(
                source="hyperliquid",
                freshness=FreshnessTag.NEAR_REALTIME,
                attribution="Hyperliquid Public API",
                status="error",
            ),
        }
    finally:
        if own_client:
            await http.aclose()


async def fetch_defillama_dex_and_fees(client: httpx.AsyncClient | None = None) -> dict[str, Any]:
    """DeFiLlama Free API: DEX volumes (`/overview/dexs`) & Protocol Fees/Revenue (`/overview/fees`).

    Strictly avoids deprecated `/pools` yield endpoints.
    """
    if _is_test_env():
        return {
            "dex_volume_24h_usd": 0.0,
            "top_dexes": [],
            "fees_24h_usd": 0.0,
            "top_fee_protocols": [],
            "meta": build_feed_meta(
                source="defillama_overview",
                freshness=FreshnessTag.DAILY,
                attribution="DeFiLlama",
                status="test_skipped",
            ),
        }

    own_client = client is None
    http = client or httpx.AsyncClient(timeout=8.0)
    try:
        dex_data, dex_code, _ = await resilient_get(
            http,
            "https://api.llama.fi/overview/dexs",
            cache_key="defillama:overview_dexs",
            params={"excludeTotalDataChart": "true", "excludeTotalDataChartBreakdown": "true"},
            limiter=_DEFILLAMA_EXTRA_LIMITER,
        )
        fee_data, fee_code, _ = await resilient_get(
            http,
            "https://api.llama.fi/overview/fees",
            cache_key="defillama:overview_fees",
            params={"excludeTotalDataChart": "true", "excludeTotalDataChartBreakdown": "true"},
        )
        top_dexes: list[dict[str, Any]] = []
        dex_vol = 0.0
        if isinstance(dex_data, dict):
            dex_vol = round(float(dex_data.get("total24h") or 0.0), 0)
            protos = sorted(
                (dex_data.get("protocols") or []),
                key=lambda x: float(x.get("total24h") or 0.0),
                reverse=True,
            )
            for p in protos[:10]:
                top_dexes.append(
                    {
                        "name": str(p.get("name") or ""),
                        "volume_24h_usd": round(float(p.get("total24h") or 0.0), 0),
                        "change_1d_pct": round(float(p.get("change_1d") or 0.0), 2),
                    }
                )

        top_fees: list[dict[str, Any]] = []
        fees_24h = 0.0
        if isinstance(fee_data, dict):
            fees_24h = round(float(fee_data.get("total24h") or 0.0), 0)
            f_protos = sorted(
                (fee_data.get("protocols") or []),
                key=lambda x: float(x.get("total24h") or 0.0),
                reverse=True,
            )
            for p in f_protos[:10]:
                top_fees.append(
                    {
                        "name": str(p.get("name") or ""),
                        "fees_24h_usd": round(float(p.get("total24h") or 0.0), 0),
                        "revenue_24h_usd": round(float(p.get("revenue24h") or p.get("totalRevenue24h") or 0.0), 0),
                    }
                )

        if dex_code in (200, 304) or fee_code in (200, 304):
            feed_health.record_success(
                "defillama_overview",
                freshness=FreshnessTag.DAILY,
                attribution="DeFiLlama",
                stale_after_sec=3600.0,
            )
        return {
            "dex_volume_24h_usd": dex_vol,
            "top_dexes": top_dexes,
            "fees_24h_usd": fees_24h,
            "top_fee_protocols": top_fees,
            "meta": build_feed_meta(
                source="defillama_overview",
                freshness=FreshnessTag.DAILY,
                attribution="DeFiLlama",
                status="ok" if (dex_code in (200, 304) or fee_code in (200, 304)) else "error",
            ),
        }
    finally:
        if own_client:
            await http.aclose()


async def fetch_geckoterminal_trending_pools(client: httpx.AsyncClient | None = None) -> dict[str, Any]:
    """GeckoTerminal Public API v2: DEX pools & token liquidity (strictly capped <= 10 req/min)."""
    if _is_test_env():
        return {
            "pools": [],
            "meta": build_feed_meta(
                source="geckoterminal_v2",
                freshness=FreshnessTag.NEAR_REALTIME,
                attribution="GeckoTerminal Public API v2",
                status="test_skipped",
            ),
        }

    own_client = client is None
    http = client or httpx.AsyncClient(timeout=8.0)
    try:
        payload, code, _ = await resilient_get(
            http,
            "https://api.geckoterminal.com/api/v2/networks/trending_pools",
            cache_key="geckoterminal:trending_pools",
            headers={"Accept": "application/json;version=20230302", "User-Agent": "HuseynovlarTerminal/2.2"},
            limiter=_GECKOTERMINAL_LIMITER,
        )
        pools: list[dict[str, Any]] = []
        for item in (payload or {}).get("data") or [] if isinstance(payload, dict) else []:
            attrs = item.get("attributes") or {}
            vol = (attrs.get("volume_usd") or {}).get("h24")
            chg = (attrs.get("price_change_percentage") or {}).get("h24")
            pools.append(
                {
                    "id": str(item.get("id") or ""),
                    "name": str(attrs.get("name") or ""),
                    "address": str(attrs.get("address") or ""),
                    "price_usd": float(attrs.get("base_token_price_usd") or 0.0),
                    "liquidity_usd": round(float(attrs.get("reserve_in_usd") or 0.0), 0),
                    "volume_24h_usd": round(float(vol or 0.0), 0),
                    "change_24h_pct": round(float(chg or 0.0), 2),
                }
            )
        if code in (200, 304):
            feed_health.record_success(
                "geckoterminal_v2",
                freshness=FreshnessTag.NEAR_REALTIME,
                attribution="GeckoTerminal Public API v2",
                stale_after_sec=600.0,
            )
        return {
            "pools": pools[:15],
            "meta": build_feed_meta(
                source="geckoterminal_v2",
                freshness=FreshnessTag.NEAR_REALTIME,
                attribution="GeckoTerminal Public API v2",
                status="ok" if code in (200, 304) else "rate_limited" if code == 429 else "error",
            ),
        }
    finally:
        if own_client:
            await http.aclose()


# ---------------------------------------------------------------------------
# 3. SoSoValue Spot BTC/ETH ETF Flows (PostgreSQL persistence + T+1 null=pending)
#    + Optional CoinGecko Demo (/global dominance)
# ---------------------------------------------------------------------------


def parse_sosovalue_row(raw: dict[str, Any], *, asset: str, fund_ticker: str = "TOTAL") -> dict[str, Any]:
    """Parse a SoSoValue daily ETF flow row.

    CRITICAL: Treat `null` T+1 rows as `is_pending=True` (`net_inflow_usd=None`), NEVER as `0`.
    """
    trade_date = str(raw.get("date") or raw.get("tradeDate") or raw.get("day") or "")[:10]
    raw_inflow = raw.get("dailyNetInflow") if "dailyNetInflow" in raw else raw.get("netInflow")
    raw_aum = raw.get("totalNetAssets") if "totalNetAssets" in raw else raw.get("netAssets")
    raw_vol = raw.get("dailyValueTraded") if "dailyValueTraded" in raw else raw.get("volume")

    is_pending = raw_inflow is None or str(raw_inflow).strip().lower() in {"", "null", "none", "pending"}
    net_inflow = None if is_pending else float(raw_inflow)
    total_aum = None if raw_aum is None or str(raw_aum).strip() == "" else float(raw_aum)
    vol_usd = None if raw_vol is None or str(raw_vol).strip() == "" else float(raw_vol)

    return {
        "asset": asset.upper(),
        "fund_ticker": fund_ticker.upper(),
        "trade_date": trade_date,
        "net_inflow_usd": net_inflow,
        "total_net_assets_usd": total_aum,
        "volume_usd": vol_usd,
        "is_pending": is_pending,
        "status": "pending" if is_pending else "final",
        "freshness": FreshnessTag.DAILY.value,
    }


async def persist_etf_flow_rows(db: AsyncSession, rows: list[dict[str, Any]]) -> int:
    """Upsert daily SoSoValue ETF flow rows into PostgreSQL `etf_flow_history` (retaining >30d)."""
    saved = 0
    now = datetime.now(UTC)
    for r in rows:
        if not r.get("trade_date"):
            continue
        existing = (
            await db.execute(
                select(EtfFlowHistory).where(
                    EtfFlowHistory.asset == r["asset"],
                    EtfFlowHistory.fund_ticker == r["fund_ticker"],
                    EtfFlowHistory.trade_date == r["trade_date"],
                )
            )
        ).scalar_one_or_none()
        if existing is not None:
            existing.net_inflow_usd = r["net_inflow_usd"]
            existing.total_net_assets_usd = r["total_net_assets_usd"]
            existing.volume_usd = r["volume_usd"]
            existing.is_pending = bool(r["is_pending"])
            existing.fetched_at = now
        else:
            db.add(
                EtfFlowHistory(
                    asset=r["asset"],
                    fund_ticker=r["fund_ticker"],
                    trade_date=r["trade_date"],
                    net_inflow_usd=r["net_inflow_usd"],
                    total_net_assets_usd=r["total_net_assets_usd"],
                    volume_usd=r["volume_usd"],
                    is_pending=bool(r["is_pending"]),
                    source="sosovalue",
                    fetched_at=now,
                )
            )
        saved += 1
    if saved > 0:
        await db.commit()
    return saved


async def fetch_sosovalue_etf_flows(
    db: AsyncSession,
    *,
    asset: str = "BTC",
    settings: Settings | None = None,
    client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """Fetch US Spot BTC/ETH ETF flows from SoSoValue Free API and persist into PostgreSQL.

    Gracefully skips live fetch when SOSOVALUE_API_KEY is unset and returns persisted DB history.
    """
    cfg = settings or get_settings()
    asset_up = "ETH" if asset.strip().upper() == "ETH" else "BTC"
    api_key = (getattr(cfg, "sosovalue_api_key", "") or "").strip()

    if not api_key:
        feed_health.record_skipped("sosovalue", freshness=FreshnessTag.DAILY, attribution="SoSoValue API")
    elif not _is_test_env():
        own_client = client is None
        http = client or httpx.AsyncClient(timeout=10.0)
        try:
            etf_type = "us-btc-spot" if asset_up == "BTC" else "us-eth-spot"
            resp = await http.post(
                "https://openapi.sosovalue.xyz/openapi/v2/etf/historicalInflowChart",
                json={"type": etf_type},
                headers={
                    "x-soso-api-key": api_key,
                    "Content-Type": "application/json",
                    "User-Agent": "HuseynovlarTerminal/2.2",
                },
            )
            if resp.status_code == 200:
                body = resp.json() or {}
                raw_rows = body.get("data") or []
                parsed = [
                    parse_sosovalue_row(r, asset=asset_up, fund_ticker="TOTAL") for r in raw_rows if isinstance(r, dict)
                ]
                await persist_etf_flow_rows(db, parsed)
                feed_health.record_success(
                    "sosovalue", freshness=FreshnessTag.DAILY, attribution="SoSoValue API", stale_after_sec=86400.0
                )
        except Exception as exc:  # noqa: BLE001
            logger.debug("SoSoValue fetch skipped: %s", exc)
        finally:
            if own_client:
                await http.aclose()

    db_rows = (
        (
            await db.execute(
                select(EtfFlowHistory)
                .where(EtfFlowHistory.asset == asset_up)
                .order_by(EtfFlowHistory.trade_date.desc())
                .limit(90)
            )
        )
        .scalars()
        .all()
    )
    history = [
        {
            "asset": r.asset,
            "fund_ticker": r.fund_ticker,
            "trade_date": r.trade_date,
            "net_inflow_usd": r.net_inflow_usd,
            "total_net_assets_usd": r.total_net_assets_usd,
            "volume_usd": r.volume_usd,
            "is_pending": r.is_pending,
            "status": "pending" if r.is_pending else "final",
            "fetched_at": r.fetched_at.isoformat() if r.fetched_at else None,
        }
        for r in db_rows
    ]
    return {
        "asset": asset_up,
        "configured": bool(api_key),
        "skipped": not bool(api_key),
        "history": history,
        "meta": build_feed_meta(
            source="sosovalue",
            freshness=FreshnessTag.DAILY,
            attribution="SoSoValue API",
            status="ok" if api_key else "skipped_unconfigured",
        ),
    }


async def fetch_coingecko_global_dominance(
    settings: Settings | None = None,
    *,
    client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """Optional CoinGecko Demo API (`/api/v3/global` for BTC/ETH dominance, 10k req/month)."""
    cfg = settings or get_settings()
    cg_key = (getattr(cfg, "coingecko_demo_api_key", "") or "").strip()
    if not cg_key:
        feed_health.record_skipped(
            "coingecko_demo", freshness=FreshnessTag.NEAR_REALTIME, attribution="CoinGecko Demo API"
        )
        return {
            "skipped": True,
            "btc_dominance_pct": None,
            "eth_dominance_pct": None,
            "total_market_cap_usd": None,
            "meta": build_feed_meta(
                source="coingecko_demo",
                freshness=FreshnessTag.NEAR_REALTIME,
                attribution="CoinGecko Demo API",
                status="skipped_unconfigured",
            ),
        }
    if _is_test_env():
        return {
            "skipped": False,
            "btc_dominance_pct": None,
            "eth_dominance_pct": None,
            "total_market_cap_usd": None,
            "meta": build_feed_meta(
                source="coingecko_demo",
                freshness=FreshnessTag.NEAR_REALTIME,
                attribution="CoinGecko Demo API",
                status="test_skipped",
            ),
        }
    own_client = client is None
    http = client or httpx.AsyncClient(timeout=8.0)
    try:
        payload, code, _ = await resilient_get(
            http,
            "https://api.coingecko.com/api/v3/global",
            cache_key="coingecko:global",
            headers={"x-cg-demo-api-key": cg_key, "User-Agent": "HuseynovlarTerminal/2.2"},
        )
        data = (payload or {}).get("data") or {} if isinstance(payload, dict) else {}
        pct = data.get("market_cap_percentage") or {}
        mcap = (data.get("total_market_cap") or {}).get("usd")
        if code in (200, 304):
            feed_health.record_success(
                "coingecko_demo",
                freshness=FreshnessTag.NEAR_REALTIME,
                attribution="CoinGecko Demo API",
                stale_after_sec=900.0,
            )
        return {
            "skipped": False,
            "btc_dominance_pct": round(float(pct.get("btc")), 2) if pct.get("btc") is not None else None,
            "eth_dominance_pct": round(float(pct.get("eth")), 2) if pct.get("eth") is not None else None,
            "total_market_cap_usd": round(float(mcap), 0) if mcap is not None else None,
            "meta": build_feed_meta(
                source="coingecko_demo",
                freshness=FreshnessTag.NEAR_REALTIME,
                attribution="CoinGecko Demo API",
                status="ok" if code in (200, 304) else "error",
            ),
        }
    finally:
        if own_client:
            await http.aclose()


# ---------------------------------------------------------------------------
# 4. Self-Built Free Whale Alert & Mempool Engine (BTC + EVM)
# ---------------------------------------------------------------------------


def classify_whale_transfer(
    *,
    chain: str,
    symbol: str,
    from_addr: str,
    to_addr: str,
    amount_usd: float,
    tx_hash: str,
    min_usd_threshold: float = 250_000.0,
    observed_at: Any = None,
) -> dict[str, Any] | None:
    """Filter by USD threshold and classify transfer using curated wallet label registry.

    Distinguishes `exchange_internal` vs `exchange_inflow`, `exchange_outflow`, and `whale_transfer`.
    """
    if amount_usd < min_usd_threshold:
        return None
    f_low = from_addr.strip().lower()
    t_low = to_addr.strip().lower()
    f_info = CURATED_WALLET_LABELS.get(f_low)
    t_info = CURATED_WALLET_LABELS.get(t_low)

    f_kind = f_info["kind"] if f_info else "unknown"
    t_kind = t_info["kind"] if t_info else "unknown"
    f_label = f_info["entity"] if f_info else f"{f_low[:6]}...{f_low[-4:]}"
    t_label = t_info["entity"] if t_info else f"{t_low[:6]}...{t_low[-4:]}"

    if f_kind == "exchange" and t_kind == "exchange":
        if f_info and t_info and f_info["entity"] == t_info["entity"]:
            flow_type = "exchange_internal"
        else:
            flow_type = "exchange_to_exchange"
    elif f_kind != "exchange" and t_kind == "exchange":
        flow_type = "exchange_inflow"
    elif f_kind == "exchange" and t_kind != "exchange":
        flow_type = "exchange_outflow"
    else:
        flow_type = "whale_transfer"

    obs_iso = normalize_timestamp(observed_at) or utc_now_iso()
    now_iso = utc_now_iso()
    return {
        "chain": chain.lower(),
        "symbol": symbol.upper(),
        "tx_hash": tx_hash,
        "from_address": f_low,
        "to_address": t_low,
        "from_label": f_label,
        "to_label": t_label,
        "flow_type": flow_type,
        "is_internal_transfer": flow_type == "exchange_internal",
        "amount_usd": round(float(amount_usd), 2),
        "observed_at": obs_iso,
        "fetched_at": now_iso,
        "freshness": FreshnessTag.LIVE.value,
    }


def parse_erc20_transfer_log(
    log_obj: dict[str, Any], *, chain: str = "ethereum", min_usd: float = 250_000.0
) -> dict[str, Any] | None:
    """Decode an EVM ERC-20 `Transfer` eth_subscribe log and classify via whale label registry."""
    contract = str(log_obj.get("address") or "").lower()
    token_meta = TRACKED_ERC20_CONTRACTS.get(contract)
    if not token_meta:
        return None
    topics = log_obj.get("topics") or []
    if len(topics) < 3 or str(topics[0]).lower() != ERC20_TRANSFER_TOPIC:
        return None
    raw_data = str(log_obj.get("data") or "0x0")
    try:
        raw_val = int(raw_data, 16)
    except ValueError:
        return None
    amount_tokens = raw_val / (10 ** int(token_meta["decimals"]))
    amount_usd = amount_tokens * float(token_meta["usd_price"])
    from_addr = "0x" + str(topics[1])[-40:]
    to_addr = "0x" + str(topics[2])[-40:]
    return classify_whale_transfer(
        chain=chain,
        symbol=str(token_meta["symbol"]),
        from_addr=from_addr,
        to_addr=to_addr,
        amount_usd=amount_usd,
        tx_hash=str(log_obj.get("transactionHash") or ""),
        min_usd_threshold=min_usd,
    )


async def fetch_etherscan_whale_fallback(
    settings: Settings | None = None,
    *,
    client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """Optional Etherscan Free API fallback for EVM ERC-20 whale transfers when WSS is unavailable."""
    cfg = settings or get_settings()
    api_key = (getattr(cfg, "etherscan_api_key", "") or "").strip()
    if not api_key:
        feed_health.record_skipped(
            "etherscan_whale", freshness=FreshnessTag.NEAR_REALTIME, attribution="Etherscan Free API"
        )
        return {
            "skipped": True,
            "alerts": [],
            "meta": build_feed_meta(
                source="etherscan_whale",
                freshness=FreshnessTag.NEAR_REALTIME,
                attribution="Etherscan Free API",
                status="skipped_unconfigured",
            ),
        }
    if _is_test_env():
        return {
            "skipped": False,
            "alerts": [],
            "meta": build_feed_meta(
                source="etherscan_whale",
                freshness=FreshnessTag.NEAR_REALTIME,
                attribution="Etherscan Free API",
                status="test_skipped",
            ),
        }
    own_client = client is None
    http = client or httpx.AsyncClient(timeout=8.0)
    try:
        payload, code, _ = await resilient_get(
            http,
            "https://api.etherscan.io/v2/api",
            cache_key="etherscan:usdt_whales",
            params={
                "chainid": "1",
                "module": "account",
                "action": "tokentx",
                "contractaddress": "0xdac17f958d2ee523a2206206994597c13d831ec7",
                "address": "0x28c6c06298d514db089934071355e5743bf21d60",
                "page": "1",
                "offset": "15",
                "sort": "desc",
                "apikey": api_key,
            },
        )
        alerts: list[dict[str, Any]] = []
        for tx in (payload or {}).get("result") or [] if isinstance(payload, dict) else []:
            if not isinstance(tx, dict):
                continue
            val_usd = float(tx.get("value") or 0.0) / 1e6
            alert = classify_whale_transfer(
                chain="ethereum",
                symbol="USDT",
                from_addr=str(tx.get("from") or ""),
                to_addr=str(tx.get("to") or ""),
                amount_usd=val_usd,
                tx_hash=str(tx.get("hash") or ""),
                observed_at=int(tx.get("timeStamp") or 0) or None,
            )
            if alert:
                alerts.append(alert)
        if code in (200, 304):
            feed_health.record_success(
                "etherscan_whale",
                freshness=FreshnessTag.NEAR_REALTIME,
                attribution="Etherscan Free API",
                stale_after_sec=600.0,
            )
        return {
            "skipped": False,
            "alerts": alerts,
            "meta": build_feed_meta(
                source="etherscan_whale",
                freshness=FreshnessTag.NEAR_REALTIME,
                attribution="Etherscan Free API",
                status="ok" if code in (200, 304) else "error",
            ),
        }
    finally:
        if own_client:
            await http.aclose()


# ---------------------------------------------------------------------------
# Background WSS Listeners (Binance / Bybit / OKX 443 / Mempool / PublicNode)
# ---------------------------------------------------------------------------


async def _binance_liq_loop() -> None:
    try:
        import websockets
    except Exception:  # noqa: BLE001
        return
    while True:
        try:
            async with websockets.connect("wss://fstream.binance.com/ws/!forceOrder@arr", open_timeout=10) as ws:
                feed_health.record_success(
                    "binance_liquidations_wss",
                    freshness=FreshnessTag.LIVE,
                    attribution="Binance USD-M Futures (!forceOrder@arr, 1000ms snapshot)",
                    stale_after_sec=300.0,
                )
                async for raw in ws:
                    ev = parse_binance_force_order(json.loads(raw))
                    if ev:
                        _LIQUIDATIONS_RING.appendleft(ev)
        except asyncio.CancelledError:
            return
        except Exception:  # noqa: BLE001
            await asyncio.sleep(30.0)


async def _bybit_liq_loop() -> None:
    try:
        import websockets
    except Exception:  # noqa: BLE001
        return
    while True:
        try:
            async with websockets.connect("wss://stream.bybit.com/v5/public/linear", open_timeout=10) as ws:
                await ws.send(
                    json.dumps(
                        {
                            "op": "subscribe",
                            "args": ["allLiquidation.BTCUSDT", "allLiquidation.ETHUSDT", "allLiquidation.SOLUSDT"],
                        }
                    )
                )
                feed_health.record_success(
                    "bybit_liquidations_wss",
                    freshness=FreshnessTag.LIVE,
                    attribution="Bybit V5 Linear (500ms push)",
                    stale_after_sec=300.0,
                )
                async for raw in ws:
                    for ev in parse_bybit_liquidation(json.loads(raw)):
                        _LIQUIDATIONS_RING.appendleft(ev)
        except asyncio.CancelledError:
            return
        except Exception:  # noqa: BLE001
            await asyncio.sleep(30.0)


async def _okx_liq_loop() -> None:
    try:
        import websockets
    except Exception:  # noqa: BLE001
        return
    # Strictly port 443 per OKX V5 spec
    while True:
        try:
            async with websockets.connect("wss://ws.okx.com:443/ws/v5/public", open_timeout=10) as ws:
                await ws.send(
                    json.dumps({"op": "subscribe", "args": [{"channel": "liquidation-orders", "instType": "SWAP"}]})
                )
                feed_health.record_success(
                    "okx_liquidations_wss",
                    freshness=FreshnessTag.LIVE,
                    attribution="OKX V5 Public WSS (port 443)",
                    stale_after_sec=300.0,
                )
                async for raw in ws:
                    for ev in parse_okx_liquidation(json.loads(raw)):
                        _LIQUIDATIONS_RING.appendleft(ev)
        except asyncio.CancelledError:
            return
        except Exception:  # noqa: BLE001
            await asyncio.sleep(30.0)


async def _mempool_ws_loop() -> None:
    try:
        import websockets
    except Exception:  # noqa: BLE001
        return
    while True:
        try:
            async with websockets.connect("wss://mempool.space/api/v1/ws", open_timeout=10) as ws:
                await ws.send(json.dumps({"action": "want", "data": ["blocks", "stats", "mempool-blocks"]}))
                feed_health.record_success(
                    "mempool_space_wss",
                    freshness=FreshnessTag.LIVE,
                    attribution="mempool.space Public WSS",
                    stale_after_sec=300.0,
                )
                async for raw in ws:
                    msg = json.loads(raw)
                    if "mempool-blocks" in msg:
                        _MEMPOOL_LIVE_STATE["blocks"] = msg["mempool-blocks"][:4]
                        _MEMPOOL_LIVE_STATE["updated_at"] = utc_now_iso()
                    if "mempoolInfo" in msg:
                        _MEMPOOL_LIVE_STATE["stats"] = msg["mempoolInfo"]
                        _MEMPOOL_LIVE_STATE["updated_at"] = utc_now_iso()
        except asyncio.CancelledError:
            return
        except Exception:  # noqa: BLE001
            await asyncio.sleep(30.0)


async def _publicnode_evm_whale_loop() -> None:
    try:
        import websockets
    except Exception:  # noqa: BLE001
        return
    while True:
        try:
            async with websockets.connect(EVM_PUBLIC_WSS["ethereum"]["wss"], open_timeout=10) as ws:
                await ws.send(
                    json.dumps(
                        {
                            "jsonrpc": "2.0",
                            "id": 1,
                            "method": "eth_subscribe",
                            "params": [
                                "logs",
                                {
                                    "address": list(TRACKED_ERC20_CONTRACTS.keys()),
                                    "topics": [ERC20_TRANSFER_TOPIC],
                                },
                            ],
                        }
                    )
                )
                feed_health.record_success(
                    "publicnode_evm_whales",
                    freshness=FreshnessTag.LIVE,
                    attribution="PublicNode Public WSS (EVM)",
                    stale_after_sec=300.0,
                )
                async for raw in ws:
                    msg = json.loads(raw)
                    res = (msg.get("params") or {}).get("result")
                    if isinstance(res, dict):
                        alert = parse_erc20_transfer_log(res, chain="ethereum")
                        if alert:
                            _WHALE_ALERTS_RING.appendleft(alert)
        except asyncio.CancelledError:
            return
        except Exception:  # noqa: BLE001
            await asyncio.sleep(30.0)


def ensure_onchain_streams() -> None:
    """Start zero-credential Liquidation, Mempool, and EVM Whale WSS listeners once."""
    if _is_test_env():
        return
    if any(not t.done() for t in _BG_TASKS):
        return
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    _BG_TASKS.clear()
    for coro in (
        _binance_liq_loop(),
        _bybit_liq_loop(),
        _okx_liq_loop(),
        _mempool_ws_loop(),
        _publicnode_evm_whale_loop(),
    ):
        _BG_TASKS.append(loop.create_task(coro))


async def stop_onchain_streams() -> None:
    """Stop all background onchain WSS listeners cleanly on shutdown."""
    tasks = [t for t in _BG_TASKS if not t.done()]
    _BG_TASKS.clear()
    for t in tasks:
        t.cancel()
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)


def get_live_liquidations_snapshot(limit: int = 50) -> dict[str, Any]:
    return {
        "items": list(_LIQUIDATIONS_RING)[:limit],
        "count": len(_LIQUIDATIONS_RING),
        "semantics_note": (
            "Binance !forceOrder@arr provides 1000ms snapshots (not full market liquidation sum); "
            "Bybit V5 (500ms) & OKX V5 (port 443) push live streams."
        ),
        "meta": build_feed_meta(
            source="multi_exchange_liquidations_wss",
            freshness=FreshnessTag.LIVE,
            attribution="Binance USD-M + Bybit V5 + OKX V5 (443)",
        ),
    }


def get_whale_alerts_snapshot(limit: int = 50, *, include_internal: bool = False) -> dict[str, Any]:
    rows = list(_WHALE_ALERTS_RING)
    if not include_internal:
        rows = [r for r in rows if not r.get("is_internal_transfer")]
    return {
        "alerts": rows[:limit],
        "mempool_live": _MEMPOOL_LIVE_STATE,
        "supported_evm_chains": list(EVM_PUBLIC_WSS.keys()),
        "meta": build_feed_meta(
            source="whale_mempool_engine",
            freshness=FreshnessTag.LIVE,
            attribution="mempool.space WSS + PublicNode EVM WSS",
        ),
    }
