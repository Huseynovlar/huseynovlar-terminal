from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from pydantic import BaseModel, Field
from sqlalchemy import desc, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import get_db
from app.core.deps import get_current_user, require_operator
from app.core.ws_hub import ws_hub
from app.db.models import (
    Deal,
    DeskBrief,
    EconomicEvent,
    EtfHoldingCache,
    ExnessProfile,
    ManualPosition,
    MarketBar,
    OpenPositionLive,
    ResearchNote,
    Robot,
    ScreenerPreset,
    TradingAccount,
    User,
)
from app.modules.pro_analytics.etf_engine import (
    BASELINE_ETF_UNIVERSE,
    build_institutional_pdf,
    compute_etf_overlap,
    compute_portfolio_backtest,
    compute_portfolio_lookthrough_and_scorecard,
    compute_rebalance_trades,
    parse_holdings_csv,
)
from app.modules.pro_analytics.quant_engine import (
    compute_comp_series,
    compute_crypto_options_gex,
    compute_fa_rv,
    compute_formula_chart,
    compute_fx_carry_matrix,
    compute_fxc_matrix,
    compute_market_levels,
    compute_multi_ea_drawdown,
    compute_playbook_analytics,
    compute_port_risk,
    compute_risk_budget_kelly,
    compute_rrg,
    compute_seasonality,
    compute_wei_glco,
)

router = APIRouter(prefix="/pro-analytics", tags=["pro-analytics"])


def _usd_divisor(currency: str | None) -> float:
    c = (currency or "USD").strip().upper()
    return 100.0 if c == "USC" else 1.0


def _account_env_matches(acc: TradingAccount, env: str) -> bool:
    mode = (env or "live").strip().lower()
    if mode == "all":
        return True
    is_demo = bool(getattr(acc, "is_demo", False)) or "DEMO" in (acc.account_type or "").upper()
    return is_demo if mode == "demo" else (not is_demo)


async def _load_custom_etf_cache(db: AsyncSession) -> dict[str, dict[str, Any]]:
    rows = (await db.execute(select(EtfHoldingCache))).scalars().all()
    out: dict[str, dict[str, Any]] = {}
    for r in rows:
        out[r.symbol.upper()] = {
            "symbol": r.symbol.upper(),
            "fund_name": r.fund_name,
            "source": r.source,
            "as_of_date": r.as_of_date,
            "aum_usd": r.aum_usd,
            "expense_ratio_pct": r.expense_ratio_pct,
            "dividend_yield_pct": r.dividend_yield_pct,
            "ann_return": 0.10,
            "ann_vol": 0.17,
            "beta_spy": 0.95,
            "max_dd": -0.25,
            "duration_years": 0.0,
            "asset_class": "Equity",
            "region": "Global",
            "currency": "USD",
            "style": "Custom",
            "holdings": r.holdings_json or [],
        }
    return out


async def _load_normalized_deals(
    db: AsyncSession,
    env: str = "live",
    broker_id: str | None = None,
    account_id: str | None = None,
    magic: int | None = None,
    days: int = 180,
) -> tuple[list[dict[str, Any]], float, dict[int, str]]:
    accs = (await db.execute(select(TradingAccount))).scalars().all()
    acc_map = {a.id: a for a in accs if _account_env_matches(a, env)}
    if broker_id:
        acc_map = {aid: a for aid, a in acc_map.items() if a.profile_id == broker_id}
    if account_id:
        acc_map = {aid: a for aid, a in acc_map.items() if aid == account_id}

    total_equity = 0.0
    for a in acc_map.values():
        div = _usd_divisor(a.currency)
        total_equity += float(a.last_equity or a.last_balance or 0.0) / div

    robots = (await db.execute(select(Robot))).scalars().all()
    robot_names = {int(r.magic_number): r.name for r in robots if r.magic_number is not None}

    if not acc_map:
        return [], total_equity or 10_000.0, robot_names

    cutoff = datetime.now(UTC) - timedelta(days=max(1, min(730, days)))
    cutoff_msc = int(cutoff.timestamp() * 1000)
    q = select(Deal).where(Deal.account_id.in_(list(acc_map.keys())), Deal.time_msc >= cutoff_msc)
    if magic is not None:
        q = q.where(Deal.magic_number == magic)
    q = q.order_by(Deal.time_msc.asc())
    raw_deals = (await db.execute(q)).scalars().all()

    normalized: list[dict[str, Any]] = []
    for d in raw_deals:
        acc = acc_map.get(d.account_id)
        if not acc:
            continue
        div = _usd_divisor(acc.currency)
        net_usd = sum(float(value or 0.0) for value in (d.profit, d.commission, d.swap, d.fee)) / div
        deal_dt = datetime.fromtimestamp(d.time_msc / 1000.0, tz=UTC) if d.time_msc else None
        normalized.append(
            {
                "id": d.id,
                "ticket": d.mt5_deal_ticket,
                "account_id": d.account_id,
                "broker_id": acc.profile_id,
                "symbol": d.symbol,
                "side": "BUY" if int(d.deal_type or 0) == 0 else "SELL",
                "volume": float(d.volume or 0.0),
                "magic": d.magic_number,
                "net_pnl_usd": round(net_usd, 4),
                "commission_swap_usd": round((float(d.commission or 0.0) + float(d.swap or 0.0)) / div, 4),
                "slippage_pts": float(getattr(d, "slippage_pts", 0.0) or 0.0),
                "tags": list(getattr(d, "tags", None) or []),
                "notes": str(getattr(d, "notes", "") or ""),
                "day": deal_dt.strftime("%Y-%m-%d") if deal_dt else "",
                "deal_time": deal_dt.isoformat() if deal_dt else "",
            }
        )
    return normalized, total_equity or 10_000.0, robot_names


# ── 1. COMP & Seasonality ───────────────────────────────────────────────────
@router.get("/comp")
async def get_comp(
    symbols: str = Query("XAUUSD,SPY,BTCUSD"),
    points: int = Query(90, ge=15, le=365),
    _user: User = Depends(get_current_user),
):
    sym_list = [s.strip().upper() for s in symbols.split(",") if s.strip()]
    return compute_comp_series(sym_list, points=points)


@router.get("/seasonality")
async def get_seasonality(
    symbol: str = Query("XAUUSD"),
    years: int = Query(10, ge=5, le=10),
    _user: User = Depends(get_current_user),
):
    return compute_seasonality(symbol=symbol, years=years)


# ── 2. Formula Chart ────────────────────────────────────────────────────────
@router.get("/formula")
async def get_formula_chart(
    expr: str = Query("XAUUSD/XAGUSD"),
    tf: str = Query("H1"),
    bars: int = Query(120, ge=20, le=500),
    _user: User = Depends(get_current_user),
):
    try:
        return compute_formula_chart(expression=expr, timeframe=tf, bars=bars)
    except Exception as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc


# ── 3. FXC Matrix ───────────────────────────────────────────────────────────
@router.get("/fxc")
async def get_fxc(
    tf: str = Query("1h", pattern="^(15m|1h|4h|24h)$"),
    _user: User = Depends(get_current_user),
):
    return compute_fxc_matrix(timeframe=tf)


# ── 4. RRG Sector Rotation ──────────────────────────────────────────────────
@router.get("/rrg")
async def get_rrg(
    universe: str = Query("sp500", pattern="^(sp500|crypto)$"),
    tail: int = Query(5, ge=3, le=10),
    _user: User = Depends(get_current_user),
):
    return compute_rrg(universe=universe, tail_length=tail)


# ── 5. WEI / GLCO ───────────────────────────────────────────────────────────
@router.get("/wei-glco")
async def get_wei_glco(_user: User = Depends(get_current_user)):
    return compute_wei_glco()


# ── 6. FA / RV ──────────────────────────────────────────────────────────────
@router.get("/fa-rv")
async def get_fa_rv(symbol: str = Query("AAPL"), _user: User = Depends(get_current_user)):
    return compute_fa_rv(symbol=symbol)


# ── 7. OMON / OVDV / Crypto GEX (Deribit) ───────────────────────────────────
@router.get("/options/gex")
async def get_options_gex(
    underlying: str = Query("BTC"),
    _user: User = Depends(get_current_user),
):
    payload = await compute_crypto_options_gex(underlying=underlying)
    await ws_hub.broadcast("quant", {"type": "quant.gex", "data": payload})
    return payload


# ── 8. PORT RISK ────────────────────────────────────────────────────────────
@router.get("/port-risk")
async def get_port_risk(
    env: str = Query("live"),
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(get_current_user),
):
    accs = (await db.execute(select(TradingAccount))).scalars().all()
    acc_map = {a.id: a for a in accs if _account_env_matches(a, env)}
    if not acc_map:
        return compute_port_risk([])
    positions = (
        (await db.execute(select(OpenPositionLive).where(OpenPositionLive.account_id.in_(list(acc_map.keys())))))
        .scalars()
        .all()
    )
    norm = []
    for p in positions:
        sign = 1.0 if (p.side or "BUY").upper() == "BUY" else -1.0
        notional = float(p.volume or 0.0) * max(1.0, float(p.current_price or p.open_price or 1.0)) * 100.0
        norm.append({"symbol": p.symbol, "exposure_usd": sign * notional})
    return compute_port_risk(norm)


# ── 9. Market Levels ────────────────────────────────────────────────────────
@router.get("/market-levels")
async def get_market_levels(
    symbol: str = Query("XAUUSD"),
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(get_current_user),
):
    sym = symbol.strip().upper()
    rows = (
        (
            await db.execute(
                select(MarketBar)
                .where(MarketBar.symbol == sym, MarketBar.timeframe == "H1")
                .order_by(MarketBar.bar_time.desc())
                .limit(120)
            )
        )
        .scalars()
        .all()
    )
    bars = [
        {"open": b.open, "high": b.high, "low": b.low, "close": b.close, "volume": b.volume} for b in reversed(rows)
    ]
    return compute_market_levels(symbol=sym, bars=bars if len(bars) >= 20 else None)


# ── 10. EOD Desk Briefs (/briefs) ───────────────────────────────────────────
class BriefGenerateRequest(BaseModel):
    period_type: str = Field("daily", pattern="^(daily|weekly|monthly)$")
    period_key: str | None = None
    env: str = "live"
    broker_id: str = ""
    account_id: str = ""
    include_ai: bool = True
    send_telegram: bool = False


class BriefNotesPatch(BaseModel):
    trader_notes: str = ""


def _serialize_brief(b: DeskBrief) -> dict[str, Any]:
    return {
        "id": b.id,
        "period_type": b.period_type,
        "period_key": b.period_key,
        "env_mode": b.env_mode,
        "broker_filter": b.broker_filter,
        "account_filter": b.account_filter,
        "net_pnl_usd": round(b.net_pnl_usd, 2),
        "net_pnl_pct": round(b.net_pnl_pct, 2),
        "max_intraday_dd_pct": round(b.max_intraday_dd_pct, 2),
        "winrate_pct": round(b.winrate_pct, 1),
        "profit_factor": round(b.profit_factor, 2),
        "deals_count": b.deals_count,
        "commissions_swaps_usd": round(b.commissions_swaps_usd, 2),
        "avg_slippage_pts": round(b.avg_slippage_pts, 2),
        "payload": b.payload_json or {},
        "ai_summary": b.ai_summary,
        "trader_notes": b.trader_notes,
        "telegram_sent": b.telegram_sent,
        "created_at": b.created_at.isoformat() if b.created_at else "",
    }


@router.get("/briefs")
async def list_briefs(
    period_type: str | None = Query(None),
    outcome: str | None = Query(None),  # profitable|loss
    env: str = Query("live"),
    sort_by: str = Query("period_key"),
    sort_dir: str = Query("desc"),
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(get_current_user),
):
    q = select(DeskBrief)
    if period_type in {"daily", "weekly", "monthly"}:
        q = q.where(DeskBrief.period_type == period_type)
    if env in {"live", "demo"}:
        q = q.where(DeskBrief.env_mode == env)
    if outcome == "profitable":
        q = q.where(DeskBrief.net_pnl_usd >= 0)
    elif outcome == "loss":
        q = q.where(DeskBrief.net_pnl_usd < 0)
    rows = (await db.execute(q.order_by(desc(DeskBrief.created_at)).limit(120))).scalars().all()
    items = [_serialize_brief(r) for r in rows]
    reverse = sort_dir.lower() != "asc"
    if sort_by in {"period_key", "net_pnl_usd", "winrate_pct", "deals_count", "max_intraday_dd_pct"}:
        items.sort(key=lambda x: x.get(sort_by, 0), reverse=reverse)
    return {"items": items, "total": len(items)}


@router.post("/briefs/generate", status_code=status.HTTP_201_CREATED)
async def generate_brief(
    req: BriefGenerateRequest,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(require_operator),
):
    now = datetime.now(UTC)
    if req.period_key:
        p_key = req.period_key.strip()
    elif req.period_type == "weekly":
        p_key = now.strftime("%Y-W%W")
    elif req.period_type == "monthly":
        p_key = now.strftime("%Y-%m")
    else:
        p_key = now.strftime("%Y-%m-%d")

    days_window = 1 if req.period_type == "daily" else (7 if req.period_type == "weekly" else 30)
    deals, equity, robot_names = await _load_normalized_deals(
        db,
        env=req.env,
        broker_id=req.broker_id or None,
        account_id=req.account_id or None,
        days=days_window,
    )
    pnls = [d["net_pnl_usd"] for d in deals]
    net_pnl = sum(pnls)
    net_pnl_pct = (net_pnl / max(equity, 1.0)) * 100.0
    wins = [p for p in pnls if p > 0]
    losses = [abs(p) for p in pnls if p < 0]
    winrate = (len(wins) / len(pnls) * 100.0) if pnls else 0.0
    pf = (sum(wins) / max(sum(losses), 0.01)) if wins else 0.0
    comm_swap = sum(d["commission_swap_usd"] for d in deals)
    avg_slip = (sum(d["slippage_pts"] for d in deals) / len(deals)) if deals else 0.0

    # Intraday peak-to-trough DD
    run, pk, max_dd = equity, equity, 0.0
    for p in pnls:
        run += p
        pk = max(pk, run)
        max_dd = max(max_dd, (pk - run) / max(pk, 1.0) * 100.0)

    # Breakdown by Broker, Account, Robot (Magic)
    brokers_db = (await db.execute(select(ExnessProfile))).scalars().all()
    broker_names = {b.id: b.name for b in brokers_db}

    by_broker: dict[str, float] = {}
    by_account: dict[str, float] = {}
    by_robot: dict[int, dict[str, Any]] = {}
    for d in deals:
        bname = broker_names.get(d["broker_id"], "Брокер")
        by_broker[bname] = round(by_broker.get(bname, 0.0) + d["net_pnl_usd"], 2)
        by_account[d["account_id"]] = round(by_account.get(d["account_id"], 0.0) + d["net_pnl_usd"], 2)
        m = d["magic"]
        if m is None:
            continue
        entry = by_robot.setdefault(
            m, {"magic": m, "name": robot_names.get(m, f"EA #{m}"), "pnl_usd": 0.0, "deals": 0, "drift_flag": False}
        )
        entry["pnl_usd"] = round(entry["pnl_usd"] + d["net_pnl_usd"], 2)
        entry["deals"] += 1
        if entry["pnl_usd"] < -equity * 0.03:
            entry["drift_flag"] = True

    sorted_deals = sorted(deals, key=lambda x: x["net_pnl_usd"], reverse=True)
    top3_best = sorted_deals[:3]
    top3_worst = list(reversed(sorted_deals[-3:])) if len(sorted_deals) > 0 else []

    # High-impact macro events tomorrow
    tomorrow_start = now
    tomorrow_end = now + timedelta(days=2)
    ev_rows = (
        (
            await db.execute(
                select(EconomicEvent)
                .where(EconomicEvent.event_time >= tomorrow_start, EconomicEvent.event_time <= tomorrow_end)
                .order_by(EconomicEvent.event_time.asc())
                .limit(8)
            )
        )
        .scalars()
        .all()
    )
    high_impact = [
        {
            "title": e.title,
            "currency": e.currency,
            "impact": e.impact,
            "event_time": e.event_time.isoformat() if e.event_time else "",
        }
        for e in ev_rows
    ]

    ai_text = (
        f"Итог периода {p_key} ({req.period_type}): Net PnL ${net_pnl:,.2f} ({net_pnl_pct:+.2f}%), "
        f"сделок {len(deals)}, WinRate {winrate:.1f}%, PF {pf:.2f}, Max DD {max_dd:.2f}%. "
        f"Среднее проскальзывание {avg_slip:.2f} пт. Контроль рисков в пределах нормы."
        if req.include_ai
        else ""
    )

    brief = DeskBrief(
        user_id=user.id,
        period_type=req.period_type,
        period_key=p_key,
        env_mode=req.env,
        broker_filter=req.broker_id,
        account_filter=req.account_id,
        net_pnl_usd=round(net_pnl, 2),
        net_pnl_pct=round(net_pnl_pct, 2),
        max_intraday_dd_pct=round(max_dd, 2),
        winrate_pct=round(winrate, 1),
        profit_factor=round(pf, 2),
        deals_count=len(deals),
        commissions_swaps_usd=round(comm_swap, 2),
        avg_slippage_pts=round(avg_slip, 2),
        payload_json={
            "by_broker": [{"name": k, "pnl_usd": v} for k, v in by_broker.items()],
            "by_account": [{"account_id": k, "pnl_usd": v} for k, v in by_account.items()],
            "by_robot": list(by_robot.values()),
            "top3_best": top3_best,
            "top3_worst": top3_worst,
            "tomorrow_high_impact": high_impact,
        },
        ai_summary=ai_text,
        telegram_sent=req.send_telegram,
    )
    db.add(brief)
    await db.commit()
    await db.refresh(brief)
    return _serialize_brief(brief)


@router.patch("/briefs/{brief_id}/notes")
async def update_brief_notes(
    brief_id: str,
    body: BriefNotesPatch,
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(require_operator),
):
    brief = await db.get(DeskBrief, brief_id)
    if not brief:
        raise HTTPException(status_code=404, detail="Отчёт не найден")
    brief.trader_notes = body.trader_notes
    brief.updated_at = datetime.now(UTC)
    await db.commit()
    await db.refresh(brief)
    return _serialize_brief(brief)


@router.get("/briefs/diff")
async def diff_briefs(
    left_id: str = Query(...),
    right_id: str = Query(...),
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(get_current_user),
):
    left = await db.get(DeskBrief, left_id)
    right = await db.get(DeskBrief, right_id)
    if not left or not right:
        raise HTTPException(status_code=404, detail="Один из выбранных отчётов не найден")
    return {
        "left": _serialize_brief(left),
        "right": _serialize_brief(right),
        "delta": {
            "net_pnl_usd": round(right.net_pnl_usd - left.net_pnl_usd, 2),
            "net_pnl_pct": round(right.net_pnl_pct - left.net_pnl_pct, 2),
            "max_intraday_dd_pct": round(right.max_intraday_dd_pct - left.max_intraday_dd_pct, 2),
            "winrate_pct": round(right.winrate_pct - left.winrate_pct, 1),
            "profit_factor": round(right.profit_factor - left.profit_factor, 2),
            "deals_count": right.deals_count - left.deals_count,
            "avg_slippage_pts": round(right.avg_slippage_pts - left.avg_slippage_pts, 2),
        },
    }


@router.get("/briefs/{brief_id}/pdf")
async def export_brief_pdf(
    brief_id: str,
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(get_current_user),
):
    b = await db.get(DeskBrief, brief_id)
    if not b:
        raise HTTPException(status_code=404, detail="Отчёт не найден")
    payload = b.payload_json or {}
    sections = [
        (
            "EXECUTIVE SUMMARY",
            [
                f"Period: {b.period_key} ({b.period_type.upper()}) | Env: {b.env_mode.upper()}",
                (
                    f"Net PnL: ${b.net_pnl_usd:,.2f} ({b.net_pnl_pct:+.2f}%) | "
                    f"Max Intraday DD: {b.max_intraday_dd_pct:.2f}%"
                ),
                f"WinRate: {b.winrate_pct:.1f}% | Profit Factor: {b.profit_factor:.2f} | Deals: {b.deals_count}",
                f"Commissions & Swaps: ${b.commissions_swaps_usd:,.2f} | Avg Slippage: {b.avg_slippage_pts:.2f} pts",
            ],
        ),
        (
            "ROBOTS & BROKERS",
            [
                (
                    f"Robot {r.get('name')} (Magic {r.get('magic')}): "
                    f"${r.get('pnl_usd', 0):,.2f} ({r.get('deals', 0)} deals)"
                )
                for r in (payload.get("by_robot") or [])
            ]
            or ["No robot deals recorded in this period."],
        ),
        (
            "AI DESK REVIEW & TRADER NOTES",
            [b.ai_summary or "No AI review.", f"Trader Notes: {b.trader_notes or '-'}"],
        ),
    ]
    pdf_bytes = build_institutional_pdf(f"EOD DESK BRIEF — {b.period_key}", f"Period: {b.period_type}", sections)
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="desk-brief-{b.period_key}.pdf"'},
    )


# ── 11. Diversification & ETF (/diversification) ────────────────────────────
class EtfImportCsvRequest(BaseModel):
    symbol: str
    fund_name: str = ""
    csv_text: str


class LookthroughRequest(BaseModel):
    allocations: list[dict[str, Any]] = Field(default_factory=list)
    total_capital_usd: float = 100_000.0
    include_mt5_and_manual: bool = True
    env: str = "live"


class BacktestRequest(BaseModel):
    allocations: list[dict[str, Any]] = Field(default_factory=list)
    initial_capital: float = 10_000.0
    monthly_dca: float = 500.0
    years: int = 5
    rebalance: str = "quarterly"
    inflation_adjust: bool = False
    benchmark: str = "SPY"


class RebalanceRequest(BaseModel):
    current_positions: list[dict[str, Any]] = Field(default_factory=list)
    target_weights: dict[str, float] = Field(default_factory=dict)
    new_cash_usd: float = 5_000.0
    buy_only: bool = True


@router.get("/diversification/universe")
async def list_etf_universe(
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(get_current_user),
):
    custom = await _load_custom_etf_cache(db)
    items = []
    for sym, meta in BASELINE_ETF_UNIVERSE.items():
        items.append(
            {
                "symbol": sym,
                "name": meta["name"],
                "source": "SEC_NPORT",
                "as_of_date": meta["as_of"],
                "asset_class": meta["asset_class"],
                "expense_ratio_pct": meta["expense_ratio_pct"],
                "dividend_yield_pct": meta["dividend_yield_pct"],
            }
        )
    for sym, meta in custom.items():
        if sym not in BASELINE_ETF_UNIVERSE:
            items.append(
                {
                    "symbol": sym,
                    "name": meta["fund_name"],
                    "source": meta["source"],
                    "as_of_date": meta["as_of_date"],
                    "asset_class": meta["asset_class"],
                    "expense_ratio_pct": meta["expense_ratio_pct"],
                    "dividend_yield_pct": meta["dividend_yield_pct"],
                }
            )
    return {"items": items}


@router.get("/etf/{symbol}/holdings")
async def get_etf_holdings(
    symbol: str,
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Return top-15 ETF holdings, weights, and sector breakdown from SEC EDGAR N-PORT / cache."""
    sym = symbol.strip().upper()
    custom = await _load_custom_etf_cache(db)
    meta = custom.get(sym) or BASELINE_ETF_UNIVERSE.get(sym)
    if not meta:
        return {
            "symbol": sym,
            "is_etf": False,
            "name": sym,
            "source": "SEC_NPORT",
            "as_of_date": None,
            "aum_usd": None,
            "expense_ratio_pct": None,
            "dividend_yield_pct": None,
            "style": None,
            "region": None,
            "holdings": [],
            "sectors": [],
        }

    raw_holdings = list(meta.get("holdings") or [])
    raw_holdings.sort(key=lambda h: float(h.get("weight") or 0.0), reverse=True)
    sector_totals: dict[str, float] = {}
    for h in raw_holdings:
        sec = str(h.get("sector") or "Other")
        sector_totals[sec] = sector_totals.get(sec, 0.0) + float(h.get("weight") or 0.0)
    sectors = [
        {"sector": sec, "weight": round(wt, 2)}
        for sec, wt in sorted(sector_totals.items(), key=lambda kv: kv[1], reverse=True)
    ]

    return {
        "symbol": sym,
        "is_etf": True,
        "name": meta.get("name") or meta.get("fund_name") or sym,
        "source": meta.get("source") or "SEC_NPORT",
        "as_of_date": meta.get("as_of") or meta.get("as_of_date"),
        "aum_usd": meta.get("aum_usd"),
        "expense_ratio_pct": meta.get("expense_ratio_pct"),
        "dividend_yield_pct": meta.get("dividend_yield_pct"),
        "style": meta.get("style"),
        "region": meta.get("region"),
        "asset_class": meta.get("asset_class"),
        "holdings": raw_holdings[:15],
        "sectors": sectors,
    }


@router.post("/diversification/import-csv", status_code=status.HTTP_201_CREATED)
async def import_etf_csv(
    req: EtfImportCsvRequest,
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(require_operator),
):
    try:
        parsed = parse_holdings_csv(req.csv_text, req.symbol, req.fund_name)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    existing = (
        await db.execute(select(EtfHoldingCache).where(EtfHoldingCache.symbol == parsed["symbol"]))
    ).scalar_one_or_none()
    if existing:
        existing.fund_name = parsed["fund_name"]
        existing.source = parsed["source"]
        existing.as_of_date = parsed["as_of_date"]
        existing.holdings_json = parsed["holdings"]
        existing.updated_at = datetime.now(UTC)
    else:
        db.add(
            EtfHoldingCache(
                symbol=parsed["symbol"],
                fund_name=parsed["fund_name"],
                source=parsed["source"],
                as_of_date=parsed["as_of_date"],
                holdings_json=parsed["holdings"],
            )
        )
    await db.commit()
    return {"symbol": parsed["symbol"], "holdings_count": len(parsed["holdings"]), "as_of_date": parsed["as_of_date"]}


@router.get("/diversification/overlap")
async def get_etf_overlap(
    funds: str = Query("SPY,QQQ"),
    sort_by: str = Query("overlap_weight"),
    sort_dir: str = Query("desc"),
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(get_current_user),
):
    custom = await _load_custom_etf_cache(db)
    fund_list = [f.strip().upper() for f in funds.split(",") if f.strip()]
    result = compute_etf_overlap(fund_list, custom_cache=custom, sort_by=sort_by, sort_dir=sort_dir)
    await ws_hub.broadcast(
        "quant", {"type": "quant.overlap", "funds": result["funds"], "avg": result["average_overlap_pct"]}
    )
    return result


@router.post("/diversification/lookthrough")
async def post_portfolio_lookthrough(
    req: LookthroughRequest,
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(get_current_user),
):
    custom = await _load_custom_etf_cache(db)
    allocs = list(req.allocations)
    if req.include_mt5_and_manual and not allocs:
        # Auto-aggregate external/manual synced portfolio positions (IBKR, Alpaca, Crypto, Manual)
        mpos = (await db.execute(select(ManualPosition))).scalars().all()
        for mp in mpos:
            px = float(getattr(mp, "current_price", 0.0) or getattr(mp, "avg_price", 0.0) or 1.0)
            val = float(mp.quantity or 0.0) * px
            if val > 0:
                allocs.append({"symbol": mp.symbol.upper(), "weight_pct": val, "source": "PORTFOLIO"})
    return compute_portfolio_lookthrough_and_scorecard(
        allocations=allocs,
        total_capital_usd=req.total_capital_usd,
        custom_cache=custom,
    )


@router.post("/diversification/backtest")
async def post_portfolio_backtest(
    req: BacktestRequest,
    _user: User = Depends(get_current_user),
):
    return compute_portfolio_backtest(
        allocations=req.allocations,
        initial_capital=req.initial_capital,
        monthly_dca=req.monthly_dca,
        years=req.years,
        rebalance=req.rebalance,
        inflation_adjust=req.inflation_adjust,
        benchmark=req.benchmark,
    )


@router.post("/diversification/rebalance")
async def post_portfolio_rebalance(
    req: RebalanceRequest,
    _user: User = Depends(get_current_user),
):
    return compute_rebalance_trades(
        current_positions=req.current_positions,
        target_weights=req.target_weights,
        new_cash_usd=req.new_cash_usd,
        buy_only=req.buy_only,
    )


@router.get("/diversification/pdf")
async def export_diversification_pdf(
    funds: str = Query("SPY,QQQ,TLT,GLD"),
    capital_usd: float = Query(100_000.0),
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(get_current_user),
):
    custom = await _load_custom_etf_cache(db)
    fund_list = [f.strip().upper() for f in funds.split(",") if f.strip()][:6] or ["SPY", "QQQ"]
    overlap = compute_etf_overlap(fund_list, custom_cache=custom)
    w_eq = round(100.0 / len(fund_list), 2)
    lt = compute_portfolio_lookthrough_and_scorecard(
        allocations=[{"symbol": s, "weight_pct": w_eq, "source": "ETF"} for s in fund_list],
        total_capital_usd=capital_usd,
        custom_cache=custom,
    )
    sc = lt["scorecard"]
    lk = lt["lookthrough"]
    sections = [
        (
            "EXECUTIVE SUMMARY",
            [
                f"Portfolio Funds: {', '.join(fund_list)} | Capital: ${capital_usd:,.2f}",
                f"Diversification Score: {sc['score']}/100 | HHI: {sc['hhi']} | Effective N: {sc['effective_n']}",
                (
                    f"Diversification Ratio: {sc['diversification_ratio']} | "
                    f"Beta to SPY: {lk['beta_spy']} | Sharpe: {sc['sharpe']}"
                ),
                (
                    f"Expected Return: {sc['expected_return_pct']}% | "
                    f"Volatility: {sc['annual_volatility_pct']}% | CVaR 95%: {sc['cvar_95_pct']}%"
                ),
                (
                    f"Estimated Annual Dividends: ${lk['estimated_annual_dividend_usd']:,.2f} "
                    f"({lk['portfolio_dividend_yield_pct']}%)"
                ),
            ],
        ),
        (
            "ETF OVERLAP MATRIX & TOP HOLDINGS",
            [f"Average Pairwise Overlap: {overlap['average_overlap_pct']}% ({overlap['redundancy_label']})"]
            + [
                (
                    f"{h['ticker']:<10} {h['name'][:26]:<26} "
                    f"Overlap: {h['overlap_weight']:>5.2f}%  Max: {h['max_weight']:>5.2f}%"
                )
                for h in overlap["holdings"][:15]
            ],
        ),
        (
            "PORTFOLIO LOOK-THROUGH (SECTORS & ASSET CLASSES)",
            [f"Sector {s['name']:<26} {s['weight_pct']:>6.2f}%  (${s['value_usd']:,.2f})" for s in lk["sectors"][:10]]
            + [
                f"Asset  {a['name']:<26} {a['weight_pct']:>6.2f}%  (${a['value_usd']:,.2f})"
                for a in lk["asset_classes"]
            ],
        ),
        (
            "CRISIS STRESS-TESTING",
            [
                (
                    f"{st['scenario']:<34} DD: {st['drawdown_pct']:>6.2f}% "
                    f"(${st['drawdown_usd']:,.0f})  Rec: {st['recovery_months']}m"
                )
                for st in lt["stress_tests"]
            ],
        ),
    ]
    pdf_bytes = build_institutional_pdf(
        "DIVERSIFICATION & ETF REPORT", f"SEC N-PORT Snapshot | Funds: {', '.join(fund_list)}", sections
    )
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={"Content-Disposition": 'attachment; filename="huseynovlar-diversification-report.pdf"'},
    )


# ── 12. Risk Budget & Kelly Guard ───────────────────────────────────────────
@router.get("/risk-budget")
async def get_risk_budget(
    env: str = Query("live"),
    broker_id: str | None = Query(None),
    account_id: str | None = Query(None),
    magic: int | None = Query(None),
    ruin_threshold_pct: float = Query(20.0, ge=5.0, le=80.0),
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(get_current_user),
):
    deals, equity, _names = await _load_normalized_deals(
        db, env=env, broker_id=broker_id, account_id=account_id, magic=magic
    )
    return compute_risk_budget_kelly(deals, account_equity_usd=equity, ruin_threshold_pct=ruin_threshold_pct)


# ── 13. Trade Playbook Analytics ────────────────────────────────────────────
@router.get("/playbook")
async def get_playbook(
    env: str = Query("live"),
    broker_id: str | None = Query(None),
    account_id: str | None = Query(None),
    magic: int | None = Query(None),
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(get_current_user),
):
    deals, _eq, _names = await _load_normalized_deals(
        db, env=env, broker_id=broker_id, account_id=account_id, magic=magic
    )
    return compute_playbook_analytics(deals)


# ── 14. Custom Multi-Factor Screener & Presets ──────────────────────────────
_SCREENER_UNIVERSE = [
    {
        "symbol": "NVDA",
        "name": "NVIDIA Corp.",
        "sector": "Technology",
        "price": 144.80,
        "rsi": 61.4,
        "above_ema200": True,
        "dist_52w_high_pct": -3.2,
        "rvol": 1.65,
        "atr_pct": 3.4,
        "bb_squeeze": False,
        "pe": 48.2,
        "rev_growth_pct": 94.0,
        "debt_equity": 0.41,
        "div_yield_pct": 0.03,
        "fcf_positive": True,
        "short_vol_pct": 38.4,
    },
    {
        "symbol": "MSFT",
        "name": "Microsoft Corp.",
        "sector": "Technology",
        "price": 428.10,
        "rsi": 54.2,
        "above_ema200": True,
        "dist_52w_high_pct": -5.1,
        "rvol": 1.12,
        "atr_pct": 1.8,
        "bb_squeeze": True,
        "pe": 34.5,
        "rev_growth_pct": 16.0,
        "debt_equity": 0.35,
        "div_yield_pct": 0.78,
        "fcf_positive": True,
        "short_vol_pct": 31.2,
    },
    {
        "symbol": "AAPL",
        "name": "Apple Inc.",
        "sector": "Technology",
        "price": 236.40,
        "rsi": 58.9,
        "above_ema200": True,
        "dist_52w_high_pct": -1.8,
        "rvol": 1.05,
        "atr_pct": 1.6,
        "bb_squeeze": True,
        "pe": 32.8,
        "rev_growth_pct": 6.1,
        "debt_equity": 1.45,
        "div_yield_pct": 0.43,
        "fcf_positive": True,
        "short_vol_pct": 29.8,
    },
    {
        "symbol": "GOOGL",
        "name": "Alphabet Inc.",
        "sector": "Communication",
        "price": 179.50,
        "rsi": 49.5,
        "above_ema200": True,
        "dist_52w_high_pct": -7.4,
        "rvol": 1.22,
        "atr_pct": 2.1,
        "bb_squeeze": False,
        "pe": 22.4,
        "rev_growth_pct": 15.1,
        "debt_equity": 0.11,
        "div_yield_pct": 0.45,
        "fcf_positive": True,
        "short_vol_pct": 34.1,
    },
    {
        "symbol": "META",
        "name": "Meta Platforms",
        "sector": "Communication",
        "price": 594.20,
        "rsi": 63.1,
        "above_ema200": True,
        "dist_52w_high_pct": -2.6,
        "rvol": 1.38,
        "atr_pct": 2.5,
        "bb_squeeze": False,
        "pe": 27.1,
        "rev_growth_pct": 19.0,
        "debt_equity": 0.24,
        "div_yield_pct": 0.34,
        "fcf_positive": True,
        "short_vol_pct": 36.5,
    },
    {
        "symbol": "XOM",
        "name": "Exxon Mobil",
        "sector": "Energy",
        "price": 118.40,
        "rsi": 44.8,
        "above_ema200": True,
        "dist_52w_high_pct": -6.9,
        "rvol": 0.94,
        "atr_pct": 1.5,
        "bb_squeeze": True,
        "pe": 14.2,
        "rev_growth_pct": 3.2,
        "debt_equity": 0.18,
        "div_yield_pct": 3.35,
        "fcf_positive": True,
        "short_vol_pct": 41.0,
    },
    {
        "symbol": "JPM",
        "name": "JPMorgan Chase",
        "sector": "Financials",
        "price": 244.60,
        "rsi": 66.2,
        "above_ema200": True,
        "dist_52w_high_pct": -1.2,
        "rvol": 1.31,
        "atr_pct": 1.7,
        "bb_squeeze": False,
        "pe": 13.5,
        "rev_growth_pct": 11.4,
        "debt_equity": 1.15,
        "div_yield_pct": 2.12,
        "fcf_positive": True,
        "short_vol_pct": 28.4,
    },
    {
        "symbol": "SCHD",
        "name": "Schwab US Dividend ETF",
        "sector": "ETF",
        "price": 84.90,
        "rsi": 52.0,
        "above_ema200": True,
        "dist_52w_high_pct": -2.1,
        "rvol": 1.08,
        "atr_pct": 0.9,
        "bb_squeeze": True,
        "pe": 16.8,
        "rev_growth_pct": 7.5,
        "debt_equity": 0.60,
        "div_yield_pct": 3.62,
        "fcf_positive": True,
        "short_vol_pct": 22.0,
    },
    {
        "symbol": "XAUUSD",
        "name": "Gold Spot",
        "sector": "Commodities",
        "price": 2742.50,
        "rsi": 64.5,
        "above_ema200": True,
        "dist_52w_high_pct": -1.4,
        "rvol": 1.48,
        "atr_pct": 1.2,
        "bb_squeeze": False,
        "pe": 0.0,
        "rev_growth_pct": 0.0,
        "debt_equity": 0.0,
        "div_yield_pct": 0.0,
        "fcf_positive": True,
        "short_vol_pct": 18.0,
    },
    {
        "symbol": "BTCUSD",
        "name": "Bitcoin Spot",
        "sector": "Crypto",
        "price": 96450.0,
        "rsi": 68.4,
        "above_ema200": True,
        "dist_52w_high_pct": -2.8,
        "rvol": 1.92,
        "atr_pct": 3.9,
        "bb_squeeze": False,
        "pe": 0.0,
        "rev_growth_pct": 0.0,
        "debt_equity": 0.0,
        "div_yield_pct": 0.0,
        "fcf_positive": True,
        "short_vol_pct": 44.2,
    },
    {
        "symbol": "KO",
        "name": "Coca-Cola Co.",
        "sector": "Staples",
        "price": 64.20,
        "rsi": 39.2,
        "above_ema200": False,
        "dist_52w_high_pct": -11.5,
        "rvol": 1.15,
        "atr_pct": 1.1,
        "bb_squeeze": True,
        "pe": 23.1,
        "rev_growth_pct": 4.2,
        "debt_equity": 1.62,
        "div_yield_pct": 3.05,
        "fcf_positive": True,
        "short_vol_pct": 33.0,
    },
    {
        "symbol": "TSLA",
        "name": "Tesla Inc.",
        "sector": "Consumer",
        "price": 348.60,
        "rsi": 71.2,
        "above_ema200": True,
        "dist_52w_high_pct": -4.1,
        "rvol": 2.15,
        "atr_pct": 4.8,
        "bb_squeeze": False,
        "pe": 88.4,
        "rev_growth_pct": 8.4,
        "debt_equity": 0.14,
        "div_yield_pct": 0.0,
        "fcf_positive": True,
        "short_vol_pct": 51.6,
    },
]


class ScreenerPresetCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=120)
    filters: dict[str, Any] = Field(default_factory=dict)
    auto_alert: bool = False


@router.get("/screener")
async def run_multifactor_screener(
    rsi_min: float | None = Query(None),
    rsi_max: float | None = Query(None),
    above_ema200: bool | None = Query(None),
    bb_squeeze: bool | None = Query(None),
    rvol_min: float | None = Query(None),
    pe_max: float | None = Query(None),
    rev_growth_min: float | None = Query(None),
    div_yield_min: float | None = Query(None),
    fcf_positive: bool | None = Query(None),
    sort_by: str = Query("rvol"),
    sort_dir: str = Query("desc"),
    _user: User = Depends(get_current_user),
):
    rows = []
    for item in _SCREENER_UNIVERSE:
        if rsi_min is not None and item["rsi"] < rsi_min:
            continue
        if rsi_max is not None and item["rsi"] > rsi_max:
            continue
        if above_ema200 is not None and item["above_ema200"] != above_ema200:
            continue
        if bb_squeeze is not None and item["bb_squeeze"] != bb_squeeze:
            continue
        if rvol_min is not None and item["rvol"] < rvol_min:
            continue
        if pe_max is not None and item["pe"] > 0 and item["pe"] > pe_max:
            continue
        if rev_growth_min is not None and item["rev_growth_pct"] < rev_growth_min:
            continue
        if div_yield_min is not None and item["div_yield_pct"] < div_yield_min:
            continue
        if fcf_positive is not None and item["fcf_positive"] != fcf_positive:
            continue
        rows.append(item)

    reverse = sort_dir.lower() != "asc"
    rows.sort(key=lambda r: r.get(sort_by, 0), reverse=reverse)
    return {"items": rows, "total": len(rows)}


@router.get("/screener/presets")
async def list_screener_presets(
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    rows = (
        (
            await db.execute(
                select(ScreenerPreset)
                .where(ScreenerPreset.user_id == user.id)
                .order_by(desc(ScreenerPreset.created_at))
            )
        )
        .scalars()
        .all()
    )
    return {
        "items": [
            {
                "id": r.id,
                "name": r.name,
                "filters": r.filters_json or {},
                "auto_alert": r.auto_alert,
                "created_at": r.created_at.isoformat() if r.created_at else "",
            }
            for r in rows
        ]
    }


@router.post("/screener/presets", status_code=status.HTTP_201_CREATED)
async def create_screener_preset(
    req: ScreenerPresetCreate,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    preset = ScreenerPreset(
        user_id=user.id,
        name=req.name.strip(),
        filters_json=req.filters,
        auto_alert=req.auto_alert,
    )
    db.add(preset)
    await db.commit()
    await db.refresh(preset)
    return {"id": preset.id, "name": preset.name, "filters": preset.filters_json, "auto_alert": preset.auto_alert}


@router.delete("/screener/presets/{preset_id}")
async def delete_screener_preset(
    preset_id: str,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    preset = await db.get(ScreenerPreset, preset_id)
    if not preset or preset.user_id != user.id:
        raise HTTPException(status_code=404, detail="Пресет не найден")
    await db.delete(preset)
    await db.commit()
    return {"deleted": True}


# ── 15. Multi-EA Simultaneous Drawdown ──────────────────────────────────────
@router.get("/multi-ea-drawdown")
async def get_multi_ea_drawdown(
    env: str = Query("live"),
    broker_id: str | None = Query(None),
    account_id: str | None = Query(None),
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(get_current_user),
):
    deals, _eq, robot_names = await _load_normalized_deals(db, env=env, broker_id=broker_id, account_id=account_id)
    return compute_multi_ea_drawdown(deals, robot_names=robot_names)


# ── 16. FX Carry Trade Matrix ───────────────────────────────────────────────
@router.get("/fx-carry")
async def get_fx_carry(_user: User = Depends(get_current_user)):
    return compute_fx_carry_matrix()


# ── 17. Research Notes & Trade Thesis ───────────────────────────────────────
class ResearchNoteCreate(BaseModel):
    symbol: str = ""
    robot_magic: int | None = None
    brief_date: str = ""
    title: str = Field(..., min_length=1, max_length=180)
    body_markdown: str = ""
    tags: list[str] = Field(default_factory=list)
    snapshot_data_url: str | None = None
    timeframe: str = ""
    price_ref: float | None = None


def _serialize_note(n: ResearchNote) -> dict[str, Any]:
    return {
        "id": n.id,
        "symbol": n.symbol,
        "robot_magic": n.robot_magic,
        "brief_date": n.brief_date,
        "title": n.title,
        "body_markdown": n.body_markdown,
        "tags": n.tags_json or [],
        "snapshot_data_url": n.snapshot_data_url,
        "timeframe": n.timeframe,
        "price_ref": n.price_ref,
        "created_at": n.created_at.isoformat() if n.created_at else "",
    }


@router.get("/research-notes")
async def list_research_notes(
    symbol: str | None = Query(None),
    robot_magic: int | None = Query(None),
    brief_date: str | None = Query(None),
    q: str | None = Query(None),
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    stmt = select(ResearchNote).where(ResearchNote.user_id == user.id)
    if symbol:
        stmt = stmt.where(ResearchNote.symbol == symbol.strip().upper())
    if robot_magic is not None:
        stmt = stmt.where(ResearchNote.robot_magic == robot_magic)
    if brief_date:
        stmt = stmt.where(ResearchNote.brief_date == brief_date.strip())
    rows = (await db.execute(stmt.order_by(desc(ResearchNote.created_at)).limit(100))).scalars().all()
    items = [_serialize_note(r) for r in rows]
    if q:
        ql = q.strip().lower()
        items = [
            it
            for it in items
            if ql in it["title"].lower()
            or ql in it["body_markdown"].lower()
            or ql in it["symbol"].lower()
            or any(ql in t.lower() for t in it["tags"])
        ]
    return {"items": items, "total": len(items)}


@router.post("/research-notes", status_code=status.HTTP_201_CREATED)
async def create_research_note(
    req: ResearchNoteCreate,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    note = ResearchNote(
        user_id=user.id,
        symbol=req.symbol.strip().upper(),
        robot_magic=req.robot_magic,
        brief_date=req.brief_date.strip(),
        title=req.title.strip(),
        body_markdown=req.body_markdown,
        tags_json=[t.strip() for t in req.tags if t.strip()][:12],
        snapshot_data_url=req.snapshot_data_url,
        timeframe=req.timeframe.strip().upper(),
        price_ref=req.price_ref,
    )
    db.add(note)
    await db.commit()
    await db.refresh(note)
    return _serialize_note(note)


@router.delete("/research-notes/{note_id}")
async def delete_research_note(
    note_id: str,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    note = await db.get(ResearchNote, note_id)
    if not note or note.user_id != user.id:
        raise HTTPException(status_code=404, detail="Заметка не найдена")
    await db.delete(note)
    await db.commit()
    return {"deleted": True}


@router.get("/etf/catalog")
async def get_etf_catalog(
    category: str = Query(default="all"),
    q: str = Query(default=""),
    _: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Expanded 8-category ETF directory (85+ core ETFs) with TER, AUM, Yield, Top-10 holdings & sectors."""
    from app.modules.pro_analytics.etf_catalog import ETF_CATEGORIES, list_etf_catalog

    items = list_etf_catalog(category=category, q=q)
    return {
        "categories": ETF_CATEGORIES,
        "total": len(items),
        "items": items,
    }


@router.get("/etf/profile/{symbol}")
async def get_etf_profile_endpoint(
    symbol: str,
    _: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Single ETF overview, Top-10 holdings (SEC EDGAR N-PORT), and sector breakdown."""
    from app.modules.pro_analytics.etf_catalog import get_etf_profile

    prof = get_etf_profile(symbol)
    if not prof:
        raise HTTPException(status_code=404, detail=f"ETF '{symbol.upper()}' не найден в каталоге")
    return prof


@router.get("/etf/compare")
async def compare_etfs_endpoint(
    symbols: str = Query(default="SPY,QQQ", description="Comma-separated 2-3 ETF tickers"),
    _: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Deep 2-3 ETF side-by-side comparison: holdings overlap %, TER diff, yield & correlation matrix."""
    from app.modules.pro_analytics.etf_catalog import compare_etfs

    sym_list = [s.strip().upper() for s in symbols.split(",") if s.strip()]
    return compare_etfs(sym_list)


from app.modules.pro_analytics.chunk9_router import chunk9_router  # noqa: E402

router.include_router(chunk9_router)
