"""Stablecoin-to-Real-USD Orderbook Liquidity Service (№61).

Uses 100% free public orderbook endpoints (no API keys, no credit cards):
- Coinbase Exchange Level 2: `https://api.exchange.coinbase.com/products/{pair}/book?level=2`
- Kraken Public Depth:       `https://api.kraken.com/0/public/Depth?pair={pair}&count=500`
  (strictly rate-limited to <= 1 req/s via module-level gate + short TTL cache).

Computes executable VWAP for selling/buying `Q` USD of `USDT` or `USDC`,
peg deviation in basis points `10000 * (VWAP - 1.0)`, available depth,
snapshot age, and honest `partial` status when book depth < Q.
"""

from __future__ import annotations

import asyncio
import logging
import time
from datetime import UTC, datetime
from typing import Any

from app.core.http_pool import get_shared_http_client

logger = logging.getLogger(__name__)

_KRAKEN_LOCK = asyncio.Lock()
_KRAKEN_LAST_TS = 0.0
_BOOK_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_BOOK_TTL_SEC = 5.0

_COINBASE_PAIRS: dict[str, str] = {
    "USDT": "USDT-USD",
    "USDC": "USDC-USD",
}

_KRAKEN_PAIRS: dict[str, str] = {
    "USDT": "USDTUSD",
    "USDC": "USDCUSD",
}

_CURVE_BUCKETS_USD = [10_000.0, 100_000.0, 500_000.0, 1_000_000.0, 5_000_000.0, 10_000_000.0]


def _walk_orderbook(levels: list[tuple[float, float]], target_notional_usd: float) -> dict[str, Any]:
    """Walk sorted price levels `[(price, qty_coin), ...]` to fill `target_notional_usd`.

    Returns executable VWAP, bps deviation from $1.00, available depth, and `full | partial | unavailable`.
    """
    if not levels:
        return {
            "vwap": None,
            "peg_dev_bps": None,
            "filled_usd": 0.0,
            "available_depth_usd": 0.0,
            "fill_ratio_pct": 0.0,
            "status": "unavailable",
            "levels_consumed": 0,
            "best_price": None,
            "worst_price": None,
        }

    total_depth_usd = sum(p * q for p, q in levels if p > 0 and q > 0)
    remaining_usd = max(float(target_notional_usd), 1.0)
    filled_usd = 0.0
    filled_qty = 0.0
    levels_consumed = 0
    best_price = levels[0][0]
    worst_price = best_price

    for price, qty in levels:
        if price <= 0 or qty <= 0:
            continue
        level_usd = price * qty
        if remaining_usd <= 0:
            break
        take_usd = min(remaining_usd, level_usd)
        take_qty = take_usd / price
        filled_usd += take_usd
        filled_qty += take_qty
        remaining_usd -= take_usd
        levels_consumed += 1
        worst_price = price

    vwap = (filled_usd / filled_qty) if filled_qty > 0 else None
    peg_dev_bps = round(10_000.0 * (vwap - 1.0), 2) if vwap is not None else None
    fill_ratio_pct = round(min(filled_usd / max(target_notional_usd, 1.0) * 100.0, 100.0), 2)
    status = "full" if remaining_usd <= 1e-6 else ("partial" if filled_usd > 0 else "unavailable")

    return {
        "vwap": round(vwap, 6) if vwap is not None else None,
        "peg_dev_bps": peg_dev_bps,
        "filled_usd": round(filled_usd, 2),
        "available_depth_usd": round(total_depth_usd, 2),
        "fill_ratio_pct": fill_ratio_pct,
        "status": status,
        "levels_consumed": levels_consumed,
        "best_price": round(best_price, 6),
        "worst_price": round(worst_price, 6),
    }


async def _fetch_coinbase_l2(coin: str) -> dict[str, Any]:
    cache_key = f"cb:{coin}"
    now = time.monotonic()
    cached = _BOOK_CACHE.get(cache_key)
    if cached and (now - cached[0]) < _BOOK_TTL_SEC:
        return cached[1]

    pair = _COINBASE_PAIRS.get(coin)
    if not pair:
        return {
            "venue": "Coinbase Exchange",
            "pair": f"{coin}-USD",
            "bids": [],
            "asks": [],
            "fetched_at_ms": int(time.time() * 1000),
            "error": "Пара не поддерживается",
        }

    client = get_shared_http_client()
    url = f"https://api.exchange.coinbase.com/products/{pair}/book?level=2"
    try:
        resp = await client.get(
            url,
            headers={
                "User-Agent": "HuseynovlarTerminal/2.2 (Public L2 Liquidity Reader)",
                "Accept": "application/json",
            },
            timeout=6.0,
        )
        if resp.status_code != 200:
            res = {
                "venue": "Coinbase Exchange",
                "pair": pair,
                "bids": [],
                "asks": [],
                "fetched_at_ms": int(time.time() * 1000),
                "error": f"HTTP {resp.status_code} (стакан недоступен для {pair})",
            }
            _BOOK_CACHE[cache_key] = (now, res)
            return res

        data = resp.json()
        bids = sorted(
            [(float(row[0]), float(row[1])) for row in (data.get("bids") or []) if len(row) >= 2],
            key=lambda x: -x[0],
        )
        asks = sorted(
            [(float(row[0]), float(row[1])) for row in (data.get("asks") or []) if len(row) >= 2],
            key=lambda x: x[0],
        )
        res = {
            "venue": "Coinbase Exchange",
            "pair": pair,
            "bids": bids,
            "asks": asks,
            "fetched_at_ms": int(time.time() * 1000),
            "error": None,
        }
        _BOOK_CACHE[cache_key] = (now, res)
        return res
    except Exception as exc:
        logger.debug("coinbase_l2_err pair=%s err=%s", pair, exc)
        return {
            "venue": "Coinbase Exchange",
            "pair": pair,
            "bids": [],
            "asks": [],
            "fetched_at_ms": int(time.time() * 1000),
            "error": "Нет связи с Coinbase Exchange",
        }


async def _fetch_kraken_depth(coin: str) -> dict[str, Any]:
    global _KRAKEN_LAST_TS
    cache_key = f"kr:{coin}"
    now = time.monotonic()
    cached = _BOOK_CACHE.get(cache_key)
    if cached and (now - cached[0]) < _BOOK_TTL_SEC:
        return cached[1]

    pair = _KRAKEN_PAIRS.get(coin)
    if not pair:
        return {
            "venue": "Kraken",
            "pair": f"{coin}USD",
            "bids": [],
            "asks": [],
            "fetched_at_ms": int(time.time() * 1000),
            "error": "Пара не поддерживается",
        }

    # Strict <= 1 req/s rate limit for Kraken Public Depth
    async with _KRAKEN_LOCK:
        elapsed = time.monotonic() - _KRAKEN_LAST_TS
        if elapsed < 1.05:
            await asyncio.sleep(1.05 - elapsed)
        _KRAKEN_LAST_TS = time.monotonic()

    client = get_shared_http_client()
    url = f"https://api.kraken.com/0/public/Depth?pair={pair}&count=500"
    try:
        resp = await client.get(
            url,
            headers={
                "User-Agent": "HuseynovlarTerminal/2.2 (Public Depth Reader <=1 req/s)",
                "Accept": "application/json",
            },
            timeout=6.0,
        )
        if resp.status_code != 200:
            res = {
                "venue": "Kraken",
                "pair": pair,
                "bids": [],
                "asks": [],
                "fetched_at_ms": int(time.time() * 1000),
                "error": f"HTTP {resp.status_code}",
            }
            _BOOK_CACHE[cache_key] = (time.monotonic(), res)
            return res

        payload = resp.json()
        errs = payload.get("error") or []
        result = payload.get("result") or {}
        if errs or not result:
            res = {
                "venue": "Kraken",
                "pair": pair,
                "bids": [],
                "asks": [],
                "fetched_at_ms": int(time.time() * 1000),
                "error": ", ".join(str(e) for e in errs) or "Пустой ответ Kraken",
            }
            _BOOK_CACHE[cache_key] = (time.monotonic(), res)
            return res

        book_key = next(iter(result.keys()))
        book = result[book_key] or {}
        bids = sorted(
            [(float(row[0]), float(row[1])) for row in (book.get("bids") or []) if len(row) >= 2],
            key=lambda x: -x[0],
        )
        asks = sorted(
            [(float(row[0]), float(row[1])) for row in (book.get("asks") or []) if len(row) >= 2],
            key=lambda x: x[0],
        )
        res = {
            "venue": "Kraken",
            "pair": book_key,
            "bids": bids,
            "asks": asks,
            "fetched_at_ms": int(time.time() * 1000),
            "error": None,
        }
        _BOOK_CACHE[cache_key] = (time.monotonic(), res)
        return res
    except Exception as exc:
        logger.debug("kraken_depth_err pair=%s err=%s", pair, exc)
        return {
            "venue": "Kraken",
            "pair": pair,
            "bids": [],
            "asks": [],
            "fetched_at_ms": int(time.time() * 1000),
            "error": "Нет связи с Kraken Depth",
        }


async def compute_stablecoin_usd_liquidity(
    coin: str = "USDT",
    side: str = "sell",
    amount_usd: float = 1_000_000.0,
) -> dict[str, Any]:
    """Evaluate executable VWAP & USD peg deviation across Coinbase Exchange L2 + Kraken Depth."""
    coin_u = coin.strip().upper()
    if coin_u not in {"USDT", "USDC"}:
        coin_u = "USDT"
    side_l = "buy" if side.strip().lower() == "buy" else "sell"
    q_usd = max(float(amount_usd), 100.0)

    cb_book, kr_book = await asyncio.gather(
        _fetch_coinbase_l2(coin_u),
        _fetch_kraken_depth(coin_u),
    )

    now_ms = int(time.time() * 1000)
    venues_out: list[dict[str, Any]] = []
    combined_levels: list[tuple[float, float]] = []

    for book in (cb_book, kr_book):
        levels = book["bids"] if side_l == "sell" else book["asks"]
        combined_levels.extend(levels)
        metrics = _walk_orderbook(levels, q_usd)
        age_ms = max(0, now_ms - int(book.get("fetched_at_ms") or now_ms))
        venues_out.append(
            {
                "venue": book["venue"],
                "pair": book["pair"],
                "levels_count": len(levels),
                "snapshot_age_ms": age_ms,
                "error": book.get("error"),
                **metrics,
            }
        )

    # Sort combined orderbook best-execution first (highest bid for sell, lowest ask for buy)
    combined_levels.sort(key=lambda x: -x[0] if side_l == "sell" else x[0])
    combined_metrics = _walk_orderbook(combined_levels, q_usd)

    # Build slippage / peg deviation curve across standard ticket sizes
    size_curve: list[dict[str, Any]] = []
    for bucket in _CURVE_BUCKETS_USD:
        b_metrics = _walk_orderbook(combined_levels, bucket)
        size_curve.append(
            {
                "amount_usd": bucket,
                "vwap": b_metrics["vwap"],
                "peg_dev_bps": b_metrics["peg_dev_bps"],
                "fill_ratio_pct": b_metrics["fill_ratio_pct"],
                "status": b_metrics["status"],
            }
        )

    return {
        "coin": coin_u,
        "quote_currency": "USD",
        "side": side_l,
        "amount_usd": round(q_usd, 2),
        "as_of_utc": datetime.now(UTC).isoformat(),
        "formula": "peg_dev_bps = 10000 * (VWAP - 1.0)",
        "rate_policy": "Coinbase Exchange level=2 + Kraken Depth (<= 1 req/s)",
        "combined": combined_metrics,
        "venues": venues_out,
        "size_curve": size_curve,
    }
