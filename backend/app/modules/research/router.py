"""Research API Router (v2.2-2).

Exposes:
- Block 1: Unified Selections (`POST /api/v1/selections`, `GET /api/v1/selections/{id}/members`,
  `GET /api/v1/maps/{selection_id}`, `GET /api/v1/breadth/{selection_id}`) & Watchlists/Workspaces
- Block 2: CBAR XML FX Rates, Portfolio AZN Attribution, ETF Exposure Map
- Block 3: SOFAZ Verified Gold Holdings, Stablecoin USD Orderbook Liquidity (Coinbase + Kraken)
- Block 4: SEC EDGAR Structured Issuer Events & Portfolio SEC Alerts
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import get_db
from app.core.deps import get_current_user, require_operator
from app.db.models import MarketSelection, User, UserWatchlist
from app.modules.research.cbar_service import (
    compute_portfolio_azn_attribution,
    compute_portfolio_exposure_map,
    get_cbar_rates_history,
)
from app.modules.research.sec_events_service import (
    get_portfolio_sec_alerts,
    get_sec_issuer_events,
)
from app.modules.research.selections_service import (
    build_breadth_and_scatter_from_snapshot,
    build_treemap_from_snapshot,
    resolve_selection_snapshot,
    serialize_watchlist,
)
from app.modules.research.sofaz_service import (
    get_sofaz_gold_report,
    upsert_sofaz_snapshot,
)
from app.modules.research.stablecoin_liquidity_service import (
    compute_stablecoin_usd_liquidity,
)

router = APIRouter(tags=["research"])


# ---------------------------------------------------------------------------
# Pydantic Schemas
# ---------------------------------------------------------------------------


class SelectionCreateIn(BaseModel):
    name: str = Field(default="Выборка рынка", min_length=1, max_length=160)
    parent_id: str | None = None
    asset_class: str | None = None
    sector: str | None = None
    country: str | None = None
    query: str | None = None
    symbols: list[str] | None = None
    min_chg_pct: float | None = None
    max_chg_pct: float | None = None
    as_of: str | None = None
    source: str = Field(default="terminal_universe+live_ws+db_bars", max_length=64)


class WatchlistCreateIn(BaseModel):
    name: str = Field(..., min_length=1, max_length=160)
    workspace_kind: str = Field(default="watchlist", pattern="^(watchlist|theme_basket|workspace)$")
    description: str = Field(default="", max_length=2000)
    symbols: list[str] = Field(default_factory=list)
    notes: dict[str, Any] = Field(default_factory=dict)
    selection_id: str | None = None


class WatchlistUpdateIn(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=160)
    workspace_kind: str | None = Field(default=None, pattern="^(watchlist|theme_basket|workspace)$")
    description: str | None = Field(default=None, max_length=2000)
    symbols: list[str] | None = None
    notes: dict[str, Any] | None = None


class SofazSnapshotIn(BaseModel):
    quarter_key: str = Field(..., min_length=6, max_length=16, pattern=r"^\d{4}-Q[1-4]$")
    report_date: str = Field(..., min_length=8, max_length=16)
    published_date: str = Field(default="", max_length=16)
    gold_tonnes: float = Field(..., gt=0, le=5000)
    gold_share_pct: float = Field(..., ge=0, le=100)
    total_assets_usd_bn: float | None = Field(default=None, ge=0)
    gold_value_usd_bn: float | None = Field(default=None, ge=0)
    source_pdf_url: str = Field(default="", max_length=1000)
    notes: str = Field(default="", max_length=1000)
    is_verified: bool = Field(default=True)


# ---------------------------------------------------------------------------
# Block 1: Unified Selections API + Maps + Breadth + Watchlists & Workspaces
# ---------------------------------------------------------------------------


@router.post("/selections", status_code=status.HTTP_201_CREATED)
async def create_or_version_selection(
    body: SelectionCreateIn,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Create or version a MarketSelection and return its resolved snapshot header + members."""
    version = 1
    parent_id = body.parent_id
    if parent_id:
        parent = (await db.execute(select(MarketSelection).where(MarketSelection.id == parent_id))).scalar_one_or_none()
        if parent is not None:
            version = int(parent.version or 1) + 1

    filters_json = {
        "asset_class": body.asset_class or "all",
        "sector": body.sector or "all",
        "country": body.country or "all",
        "query": (body.query or "").strip(),
        "symbols": [s.strip().upper() for s in (body.symbols or []) if s.strip()],
        "min_chg_pct": body.min_chg_pct,
        "max_chg_pct": body.max_chg_pct,
    }
    now_utc = datetime.now(UTC)
    sel = MarketSelection(
        user_id=current_user.id,
        name=body.name.strip() or "Выборка рынка",
        version=version,
        parent_id=parent_id,
        filters_json=filters_json,
        as_of=body.as_of or now_utc.strftime("%Y-%m-%dT%H:%M:%SZ"),
        source=body.source,
        coverage_json={},
        snapshot_id="",
        created_at=now_utc,
        updated_at=now_utc,
    )
    db.add(sel)
    await db.flush()
    snapshot = await resolve_selection_snapshot(db, sel)
    await db.commit()
    return snapshot


@router.get("/selections")
async def list_selections(
    limit: int = Query(default=30, ge=1, le=100),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    rows = (
        (
            await db.execute(
                select(MarketSelection)
                .where((MarketSelection.user_id == current_user.id) | (MarketSelection.user_id.is_(None)))
                .order_by(MarketSelection.created_at.desc())
                .limit(limit)
            )
        )
        .scalars()
        .all()
    )

    return {
        "items": [
            {
                "selection_id": r.id,
                "name": r.name,
                "version": r.version,
                "parent_id": r.parent_id,
                "snapshot_id": r.snapshot_id,
                "as_of": r.as_of,
                "source": r.source,
                "filters": r.filters_json or {},
                "coverage": r.coverage_json or {},
                "created_at": r.created_at.isoformat() if r.created_at else None,
            }
            for r in rows
        ]
    }


async def _get_selection_or_404(db: AsyncSession, selection_id: str, user: User) -> MarketSelection:
    sel = (await db.execute(select(MarketSelection).where(MarketSelection.id == selection_id))).scalar_one_or_none()
    if sel is None or (sel.user_id and sel.user_id != user.id and user.role != "admin"):
        raise HTTPException(status_code=404, detail="Выборка (selection_id) не найдена")
    return sel


@router.get("/selections/{selection_id}/members")
async def get_selection_members(
    selection_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    sel = await _get_selection_or_404(db, selection_id, current_user)
    snapshot = await resolve_selection_snapshot(db, sel)
    await db.commit()
    return snapshot


@router.get("/maps/{selection_id}")
async def get_selection_map(
    selection_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    sel = await _get_selection_or_404(db, selection_id, current_user)
    snapshot = await resolve_selection_snapshot(db, sel)
    await db.commit()
    return build_treemap_from_snapshot(snapshot)


@router.get("/breadth/{selection_id}")
async def get_selection_breadth(
    selection_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    sel = await _get_selection_or_404(db, selection_id, current_user)
    snapshot = await resolve_selection_snapshot(db, sel)
    await db.commit()
    return build_breadth_and_scatter_from_snapshot(snapshot)


@router.get("/watchlists")
async def list_watchlists(
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    rows = (
        (
            await db.execute(
                select(UserWatchlist)
                .where(UserWatchlist.user_id == current_user.id)
                .order_by(UserWatchlist.updated_at.desc())
            )
        )
        .scalars()
        .all()
    )
    items = [await serialize_watchlist(db, wl) for wl in rows]
    return {"items": items}


@router.post("/watchlists", status_code=status.HTTP_201_CREATED)
async def create_watchlist(
    body: WatchlistCreateIn,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    clean_syms = list(dict.fromkeys(s.strip().upper() for s in body.symbols if s.strip()))
    now_utc = datetime.now(UTC)

    # Auto-create a linked MarketSelection if none provided so news/calendar/explorer work immediately
    linked_sel_id = body.selection_id
    if linked_sel_id:
        await _get_selection_or_404(db, linked_sel_id, current_user)
    else:
        sel = MarketSelection(
            user_id=current_user.id,
            name=f"Список: {body.name.strip()}",
            version=1,
            filters_json={"symbols": clean_syms, "asset_class": "all", "sector": "all", "country": "all"},
            as_of=now_utc.strftime("%Y-%m-%dT%H:%M:%SZ"),
            source="user_watchlist",
            coverage_json={},
            snapshot_id="",
            created_at=now_utc,
            updated_at=now_utc,
        )
        db.add(sel)
        await db.flush()
        await resolve_selection_snapshot(db, sel)
        linked_sel_id = sel.id

    wl = UserWatchlist(
        user_id=current_user.id,
        name=body.name.strip(),
        workspace_kind=body.workspace_kind,
        description=body.description.strip(),
        selection_id=linked_sel_id,
        symbols_json=clean_syms,
        previous_symbols_json=[],
        notes_json=body.notes or {},
        last_viewed_at=None,
        created_at=now_utc,
        updated_at=now_utc,
    )
    db.add(wl)
    await db.commit()
    await db.refresh(wl)
    return await serialize_watchlist(db, wl)


@router.patch("/watchlists/{watchlist_id}")
async def update_watchlist(
    watchlist_id: str,
    body: WatchlistUpdateIn,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    wl = (
        await db.execute(
            select(UserWatchlist).where(UserWatchlist.id == watchlist_id, UserWatchlist.user_id == current_user.id)
        )
    ).scalar_one_or_none()
    if wl is None:
        raise HTTPException(status_code=404, detail="Список наблюдения не найден")

    if body.name is not None:
        wl.name = body.name.strip()
    if body.workspace_kind is not None:
        wl.workspace_kind = body.workspace_kind
    if body.description is not None:
        wl.description = body.description.strip()
    if body.notes is not None:
        wl.notes_json = body.notes
    if body.symbols is not None:
        clean_syms = list(dict.fromkeys(s.strip().upper() for s in body.symbols if s.strip()))
        wl.symbols_json = clean_syms
        if wl.selection_id:
            sel = (
                await db.execute(
                    select(MarketSelection).where(
                        MarketSelection.id == wl.selection_id,
                        MarketSelection.user_id == current_user.id,
                    )
                )
            ).scalar_one_or_none()
            if sel is not None:
                f = dict(sel.filters_json or {})
                f["symbols"] = clean_syms
                sel.filters_json = f
                sel.version = int(sel.version or 1) + 1
                await resolve_selection_snapshot(db, sel)

    wl.updated_at = datetime.now(UTC)
    await db.commit()
    await db.refresh(wl)
    return await serialize_watchlist(db, wl)


@router.post("/watchlists/{watchlist_id}/mark-viewed")
async def mark_watchlist_viewed(
    watchlist_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Snapshot current symbols as baseline so future edits highlight entered/exited items since last view."""
    wl = (
        await db.execute(
            select(UserWatchlist).where(UserWatchlist.id == watchlist_id, UserWatchlist.user_id == current_user.id)
        )
    ).scalar_one_or_none()
    if wl is None:
        raise HTTPException(status_code=404, detail="Список наблюдения не найден")

    wl.previous_symbols_json = list(wl.symbols_json or [])
    wl.last_viewed_at = datetime.now(UTC)
    await db.commit()
    await db.refresh(wl)
    return await serialize_watchlist(db, wl)


@router.delete("/watchlists/{watchlist_id}")
async def delete_watchlist(
    watchlist_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    wl = (
        await db.execute(
            select(UserWatchlist).where(UserWatchlist.id == watchlist_id, UserWatchlist.user_id == current_user.id)
        )
    ).scalar_one_or_none()
    if wl is None:
        raise HTTPException(status_code=404, detail="Список наблюдения не найден")
    await db.delete(wl)
    await db.commit()
    return {"deleted": True, "id": watchlist_id}


# ---------------------------------------------------------------------------
# Block 2: CBAR XML Rates, Portfolio AZN Attribution, ETF Exposure Map
# ---------------------------------------------------------------------------


@router.get("/research/cbar/rates")
async def api_cbar_rates(
    currency: str = Query(default="USD", max_length=8),
    days: int = Query(default=30, ge=1, le=365),
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(get_current_user),
) -> dict[str, Any]:
    return await get_cbar_rates_history(db, currency=currency, days=days)


@router.get("/research/portfolio/azn-attribution")
async def api_portfolio_azn_attribution(
    period: str = Query(default="30d"),
    env_mode: str = Query(default="live"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    return await compute_portfolio_azn_attribution(db, user_id=current_user.id, period=period, env_mode=env_mode)


@router.get("/research/portfolio/exposure-map")
async def api_portfolio_exposure_map(
    env_mode: str = Query(default="live"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    return await compute_portfolio_exposure_map(db, user_id=current_user.id, env_mode=env_mode)


# ---------------------------------------------------------------------------
# Block 3: SOFAZ Gold Holdings & Stablecoin USD Liquidity
# ---------------------------------------------------------------------------


@router.get("/research/sofaz/gold")
async def api_sofaz_gold(
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(get_current_user),
) -> dict[str, Any]:
    return await get_sofaz_gold_report(db)


@router.post("/research/sofaz/gold", status_code=status.HTTP_201_CREATED)
async def api_sofaz_gold_upsert(
    body: SofazSnapshotIn,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_operator),
) -> dict[str, Any]:
    await upsert_sofaz_snapshot(
        db,
        quarter_key=body.quarter_key,
        report_date=body.report_date,
        published_date=body.published_date,
        gold_tonnes=body.gold_tonnes,
        gold_share_pct=body.gold_share_pct,
        total_assets_usd_bn=body.total_assets_usd_bn,
        gold_value_usd_bn=body.gold_value_usd_bn,
        source_pdf_url=body.source_pdf_url,
        notes=body.notes,
        is_verified=body.is_verified,
        actor=current_user.username,
    )
    return await get_sofaz_gold_report(db)


@router.get("/research/stablecoin-liquidity")
async def api_stablecoin_liquidity(
    coin: str = Query(default="USDT"),
    side: str = Query(default="sell"),
    amount_usd: float = Query(default=1_000_000.0, ge=100.0, le=500_000_000.0),
    _user: User = Depends(get_current_user),
) -> dict[str, Any]:
    return await compute_stablecoin_usd_liquidity(coin=coin, side=side, amount_usd=amount_usd)


# ---------------------------------------------------------------------------
# Block 4: SEC EDGAR Structured Issuer Events & Portfolio SEC Alerts
# ---------------------------------------------------------------------------


@router.get("/research/sec-events/portfolio/alerts")
async def api_portfolio_sec_alerts(
    env_mode: str = Query(default="live"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    return await get_portfolio_sec_alerts(db, user_id=current_user.id, env_mode=env_mode)


@router.get("/research/sec-events/{symbol}")
async def api_sec_issuer_events(
    symbol: str,
    env_mode: str = Query(default="live"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    return await get_sec_issuer_events(db, user_id=current_user.id, symbol=symbol, env_mode=env_mode)
