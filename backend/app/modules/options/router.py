"""Options & Volatility FastAPI Router (`/api/v1/options/*`)."""

from __future__ import annotations

import asyncio
from typing import Any, Literal

from fastapi import APIRouter, Depends, Query, Response
from pydantic import BaseModel, Field

from app.core.config import Settings, get_settings
from app.core.deps import get_current_user
from app.core.raw_json_cache import cached_json_response
from app.db.models import User
from app.modules.options.black_scholes import compute_strategy_payoff
from app.modules.options.providers import (
    CRYPTO_OPTIONS_UNDERLYINGS,
    ETF_OPTIONS_UNDERLYINGS,
    US_STOCK_OPTIONS_UNDERLYINGS,
    fetch_options_chain,
    fetch_volatility_indices,
)

router = APIRouter(prefix="/options", tags=["options"])


class StrategyLegInput(BaseModel):
    option_type: Literal["call", "put", "stock"] = "call"
    side: Literal["long", "short"] = "long"
    strike: float = Field(gt=0)
    premium: float = Field(ge=0)
    qty: float = Field(default=1.0, gt=0)
    iv: float = Field(default=30.0, gt=0)
    dte_days: float = Field(default=30.0, ge=0)
    multiplier: float = Field(default=100.0, gt=0)


class StrategyPayoffRequest(BaseModel):
    spot: float = Field(gt=0)
    rate: float = Field(default=0.045)
    legs: list[StrategyLegInput] = Field(min_length=1, max_length=12)


@router.get("/underlyings")
async def get_options_underlyings(
    _: User = Depends(get_current_user),
) -> Response:
    """Return selectable options underlyings grouped by Crypto (Deribit Live), US Stocks, and ETFs & Indices."""

    async def _build() -> dict[str, Any]:
        return {
            "crypto": CRYPTO_OPTIONS_UNDERLYINGS,
            "stocks": US_STOCK_OPTIONS_UNDERLYINGS,
            "etfs": ETF_OPTIONS_UNDERLYINGS,
        }

    return await cached_json_response("raw:options:underlyings", 30, _build)


@router.get("/chain/{symbol}")
async def get_options_chain(
    symbol: str,
    expiry: str | None = Query(default=None),
    range: str = Query(default="atm20", pattern="^(atm10|atm20|all)$"),
    _: User = Depends(get_current_user),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    """Return split Calls | Strike | Puts option chain + IV Smile, GEX, Max Pain, PCR and per-field freshness."""
    return await fetch_options_chain(symbol, expiry=expiry, strike_range=range, settings=settings)


@router.get("/analytics/{symbol}")
async def get_options_analytics(
    symbol: str,
    expiry: str | None = Query(default=None),
    _: User = Depends(get_current_user),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    """Return IV Smile/Skew, GEX profile, Max Pain, Put/Call ratios & freshness tags for a symbol."""
    data = await fetch_options_chain(symbol, expiry=expiry, strike_range="all", settings=settings)
    return {
        "symbol": data["symbol"],
        "asset_class": data["asset_class"],
        "spot": data["spot"],
        "provider": data["provider"],
        "data_status": data["data_status"],
        "field_freshness": data["field_freshness"],
        "selected_expiry": data["selected_expiry"],
        "expirations": data["expirations"],
        "analytics": data["analytics"],
        "updated_at": data["updated_at"],
    }


@router.post("/strategy/payoff")
async def post_strategy_payoff(
    req: StrategyPayoffRequest,
    _: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Compute multi-leg strategy payoff curve (At Expiry vs T+0), breakevens, max profit/loss & net Greeks."""
    legs = [leg.model_dump() for leg in req.legs]
    return await asyncio.to_thread(compute_strategy_payoff, req.spot, legs, rate=req.rate)


@router.get("/volatility-indices")
async def get_volatility_indices(
    _: User = Depends(get_current_user),
    settings: Settings = Depends(get_settings),
) -> Response:
    """Return live Deribit DVOL (BTC/ETH) and FRED EOD volatility indices (VIX, VIX3M, GVZ, OVX, VXN, RVX)."""
    return await cached_json_response(
        "raw:options:volatility-indices",
        20,
        lambda: fetch_volatility_indices(settings=settings),
    )
