from __future__ import annotations

import contextlib
import csv
import io
import math
from collections import defaultdict
from datetime import UTC, datetime
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import get_db
from app.core.deps import get_current_user, record_audit
from app.core.ip_utils import extract_client_ip
from app.core.market_ws_hub import market_ws_hub
from app.core.symbols import canonical_asset_code
from app.core.ws_hub import ws_hub
from app.db.models import (
    Broker,
    Deal,
    ManualCashflow,
    ManualPortfolio,
    ManualPosition,
    Robot,
    TradingAccount,
    User,
)

ext_router = APIRouter(tags=["execution-quality-and-external-portfolios"])


# ---------------------------------------------------------------------------
# Helpers: Session Classification, Percentiles, XIRR, TWR
# ---------------------------------------------------------------------------


def _trading_session_ru(time_msc: int) -> str:
    """Classify UTC deal timestamp into Asian / London / New York / Rollover sessions."""
    dt = datetime.fromtimestamp(time_msc / 1000.0, tz=UTC)
    h = dt.hour
    if 21 <= h <= 23:
        return "Ролловер"
    if 0 <= h < 7:
        return "Азия"
    if 7 <= h < 13:
        return "Лондон"
    return "Нью-Йорк"


def _percentile(vals: list[float], pct: float) -> float:
    if not vals:
        return 0.0
    s = sorted(vals)
    idx = min(len(s) - 1, max(0, int(math.ceil((pct / 100.0) * len(s))) - 1))
    return round(float(s[idx]), 2)


def _compute_xirr(cashflows: list[tuple[datetime, float]]) -> float:
    """Compute annualized XIRR (%) via damped Newton-Raphson with bisection fallback."""
    if len(cashflows) < 2:
        return 0.0
    has_pos = any(a > 0 for _, a in cashflows)
    has_neg = any(a < 0 for _, a in cashflows)
    if not (has_pos and has_neg):
        return 0.0

    cfs = sorted(cashflows, key=lambda x: x[0])
    t0 = cfs[0][0]
    years = [max(0.0, (dt - t0).total_seconds() / (86400.0 * 365.25)) for dt, _ in cfs]
    if max(years) < 1e-4:
        return 0.0

    def npv(rate: float) -> float:
        base = 1.0 + rate
        if base <= 1e-6:
            return 1e18
        return sum(amt / (base**y) for (_, amt), y in zip(cfs, years, strict=False))

    def dnpv(rate: float) -> float:
        base = 1.0 + rate
        if base <= 1e-6:
            return -1e18
        return sum((-y * amt) / (base ** (y + 1.0)) for (_, amt), y in zip(cfs, years, strict=False))

    r = 0.1
    for _ in range(40):
        f = npv(r)
        df = dnpv(r)
        if abs(f) < 1e-6:
            return round(r * 100.0, 2)
        if abs(df) < 1e-12:
            break
        step = max(-0.5, min(0.5, f / df))
        r_next = r - step
        if r_next <= -0.99:
            r_next = -0.95
        if abs(r_next - r) < 1e-7:
            return round(r_next * 100.0, 2)
        r = r_next
    return round(max(-99.9, min(999.9, r * 100.0)), 2)


def _compute_twr(
    initial_value: float,
    final_value: float,
    cashflows: list[tuple[datetime, float]],
) -> float:
    """Time-Weighted Return (%) neutralizing external deposit/withdrawal timing."""
    net_inflows = sum(amt for _, amt in cashflows)
    base = initial_value + max(0.0, net_inflows)
    if base <= 1e-6:
        return 0.0
    twr = ((final_value - initial_value - net_inflows) / base) * 100.0
    return round(twr, 2)


# ---------------------------------------------------------------------------
# 1. Execution Quality Monitor (/analytics/execution-quality)
# ---------------------------------------------------------------------------


@ext_router.get("/analytics/execution-quality")
async def get_execution_quality(
    broker: str | None = Query(default=None),
    broker_id: str | None = Query(default=None),
    account_id: str | None = Query(default=None),
    symbol: str | None = Query(default=None),
    magic_number: int | None = Query(default=None),
    session: str | None = Query(default=None),
    days: int = Query(default=30, ge=1, le=365),
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    accounts = {a.id: a for a in (await db.execute(select(TradingAccount))).scalars().all()}
    brokers = {b.id: b for b in (await db.execute(select(Broker))).scalars().all()}
    robots = (await db.execute(select(Robot))).scalars().all()
    robot_name_map = {(r.account_id, int(r.magic_number or 0)): r.name for r in robots}

    eff_broker = broker_id or broker
    cutoff_msc = int((datetime.now(UTC).timestamp() - days * 86400) * 1000)

    stmt = select(Deal).where(Deal.deal_type.in_([0, 1]), Deal.time_msc >= cutoff_msc).order_by(Deal.time_msc.desc())
    if account_id:
        stmt = stmt.where(Deal.account_id == account_id)
    if magic_number is not None:
        stmt = stmt.where(Deal.magic_number == magic_number)
    deals = (await db.execute(stmt)).scalars().all()

    canon_filter = canonical_asset_code(symbol) if symbol else ""
    filtered_deals: list[Deal] = []
    for d in deals:
        acc = accounts.get(d.account_id)
        if not acc:
            continue
        if eff_broker and acc.profile_id != eff_broker:
            continue
        if canon_filter:
            d_canon = canonical_asset_code(d.symbol) or d.symbol.upper()
            if d_canon != canon_filter and canon_filter not in d.symbol.upper():
                continue
        if session and session.strip() and _trading_session_ru(d.time_msc) != session.strip():
            continue
        filtered_deals.append(d)

    def _agg(group_deals: list[Deal], group_accs: list[TradingAccount]) -> dict[str, Any]:
        slip_entry_pts: list[float] = []
        slip_exit_pts: list[float] = []
        slip_sl_pts: list[float] = []
        slip_tp_pts: list[float] = []
        pos_slip_cnt = 0
        neg_slip_cnt = 0
        total_slip_usd = 0.0
        spreads_pts: list[float] = []
        spread_usd_list: list[float] = []
        latencies: list[float] = []
        requote_cnt = 0

        for d in group_deals:
            sp = float(getattr(d, "slippage_pts", 0.0) or 0.0)
            su = float(getattr(d, "slippage_usd", 0.0) or 0.0)
            total_slip_usd += su
            if sp > 0:
                pos_slip_cnt += 1
            elif sp < 0:
                neg_slip_cnt += 1
            cmt = (d.comment or "").lower()
            if "sl" in cmt:
                slip_sl_pts.append(sp)
            elif "tp" in cmt:
                slip_tp_pts.append(sp)
            elif d.entry_type == 0:
                slip_entry_pts.append(sp)
            else:
                slip_exit_pts.append(sp)

            spr = float(getattr(d, "spread_pts", 0.0) or 0.0)
            if spr > 0:
                spreads_pts.append(spr)
                spread_usd_list.append(round(spr * max(0.01, float(d.volume or 0.01)) * 0.1, 4))
            lat = int(getattr(d, "exec_latency_ms", 0) or 0)
            if lat > 0:
                latencies.append(float(lat))
            if "requote" in cmt or "reject" in cmt:
                requote_cnt += 1

        pings = [float(a.last_ping_ms) for a in group_accs if (a.last_ping_ms or 0) > 0]
        all_slips = slip_entry_pts + slip_exit_pts + slip_sl_pts + slip_tp_pts
        n = len(group_deals)

        def _avg(xs: list[float]) -> float:
            return round(sum(xs) / len(xs), 2) if xs else 0.0

        return {
            "deals_count": n,
            "avg_slippage_pts": _avg(all_slips),
            "slippage_entry_pts": _avg(slip_entry_pts),
            "slippage_exit_pts": _avg(slip_exit_pts),
            "slippage_sl_pts": _avg(slip_sl_pts),
            "slippage_tp_pts": _avg(slip_tp_pts),
            "slippage_usd": round(total_slip_usd, 2),
            "positive_slippage_count": pos_slip_cnt,
            "negative_slippage_count": neg_slip_cnt,
            "avg_entry_spread_pts": _avg(spreads_pts),
            "avg_entry_spread_usd": _avg(spread_usd_list),
            "exec_latency_median_ms": _percentile(latencies, 50),
            "exec_latency_p95_ms": _percentile(latencies, 95),
            "bridge_ping_median_ms": _percentile(pings, 50),
            "bridge_ping_p95_ms": _percentile(pings, 95),
            "requote_reject_pct": round((requote_cnt / n) * 100.0, 2) if n else 0.0,
        }

    relevant_accs = [
        a
        for a in accounts.values()
        if (not eff_broker or a.profile_id == eff_broker) and (not account_id or a.id == account_id)
    ]
    overall = _agg(filtered_deals, relevant_accs)

    # Breakdowns
    by_broker_deals: dict[str, list[Deal]] = defaultdict(list)
    by_account_deals: dict[str, list[Deal]] = defaultdict(list)
    by_symbol_deals: dict[str, list[Deal]] = defaultdict(list)
    by_robot_deals: dict[str, list[Deal]] = defaultdict(list)
    by_session_deals: dict[str, list[Deal]] = defaultdict(list)

    for d in filtered_deals:
        acc = accounts.get(d.account_id)
        if acc:
            by_broker_deals[acc.profile_id].append(d)
            by_account_deals[acc.id].append(d)
        by_symbol_deals[canonical_asset_code(d.symbol) or d.symbol.upper()].append(d)
        if d.magic_number is not None:
            label = (
                robot_name_map.get((d.account_id, d.magic_number)) or f"Magic #{d.magic_number}"
                if d.magic_number > 0
                else "Ручная торговля"
            )
            by_robot_deals[label].append(d)
        by_session_deals[_trading_session_ru(d.time_msc)].append(d)

    broker_rows = []
    for bid, brk in brokers.items():
        if eff_broker and bid != eff_broker:
            continue
        b_accs = [a for a in accounts.values() if a.profile_id == bid]
        broker_rows.append(
            {
                "broker_id": bid,
                "broker_name": brk.name,
                "broker_color": getattr(brk, "color", "#3B82F6") or "#3B82F6",
                "accounts_count": len(b_accs),
                **_agg(by_broker_deals.get(bid, []), b_accs),
            }
        )

    account_rows = [
        {
            "account_id": a.id,
            "account_login": a.mt5_login,
            "account_name": a.name,
            "broker_name": brokers[a.profile_id].name if a.profile_id in brokers else "",
            **_agg(by_account_deals.get(a.id, []), [a]),
        }
        for a in relevant_accs
    ]

    symbol_rows = [
        {"symbol": sym, **_agg(ds, relevant_accs)}
        for sym, ds in sorted(by_symbol_deals.items(), key=lambda x: len(x[1]), reverse=True)
    ]
    robot_rows = [
        {"robot": rname, **_agg(ds, relevant_accs)}
        for rname, ds in sorted(by_robot_deals.items(), key=lambda x: len(x[1]), reverse=True)
    ]
    session_order = ["Азия", "Лондон", "Нью-Йорк", "Ролловер"]
    session_rows = [
        {"session": sname, **_agg(by_session_deals.get(sname, []), relevant_accs)} for sname in session_order
    ]

    return {
        "days": days,
        "summary": overall,
        "by_broker": broker_rows,
        "by_account": account_rows,
        "by_symbol": symbol_rows,
        "by_robot": robot_rows,
        "by_session": session_rows,
    }


# ---------------------------------------------------------------------------
# 2. External & Paper Portfolios (Manual / IBKR / Paper with XIRR & TWR)
# ---------------------------------------------------------------------------


class ExternalPortfolioCreate(BaseModel):
    name: str = Field(min_length=2, max_length=120)
    kind: Literal["MANUAL", "PAPER", "IBKR"] = "MANUAL"
    currency: str = Field(default="USD", max_length=8)
    initial_cash_usd: float = Field(default=0.0, ge=0.0)
    notes: str = Field(default="", max_length=2000)


class ExternalPositionCreate(BaseModel):
    symbol: str = Field(min_length=1, max_length=48)
    asset_class: Literal["equity", "etf", "bond", "crypto", "option"] = "equity"
    quantity: float = Field(gt=0.0)
    avg_price: float = Field(gt=0.0)
    current_price: float = Field(default=0.0, ge=0.0)
    commission_usd: float = Field(default=0.0, ge=0.0)
    realized_pnl_usd: float = 0.0
    underlying_symbol: str = Field(default="", max_length=32)
    contract_symbol: str = Field(default="", max_length=64)
    option_type: Literal["", "call", "put"] = ""
    side: Literal["long", "short"] = "long"
    strike: float | None = Field(default=None, gt=0.0)
    expiration_date: str = Field(default="", max_length=16)
    multiplier: float = Field(default=1.0, gt=0.0)
    avg_premium: float = Field(default=0.0, ge=0.0)
    acquired_at: str | None = None
    notes: str = Field(default="", max_length=1000)


class ExternalPositionUpdate(BaseModel):
    quantity: float | None = Field(default=None, gt=0.0)
    avg_price: float | None = Field(default=None, gt=0.0)
    current_price: float | None = Field(default=None, ge=0.0)
    commission_usd: float | None = Field(default=None, ge=0.0)
    realized_pnl_usd: float | None = None
    underlying_symbol: str | None = Field(default=None, max_length=32)
    contract_symbol: str | None = Field(default=None, max_length=64)
    option_type: Literal["", "call", "put"] | None = None
    side: Literal["long", "short"] | None = None
    strike: float | None = Field(default=None, gt=0.0)
    expiration_date: str | None = Field(default=None, max_length=16)
    multiplier: float | None = Field(default=None, gt=0.0)
    avg_premium: float | None = Field(default=None, ge=0.0)
    notes: str | None = Field(default=None, max_length=1000)


class ExternalCashflowCreate(BaseModel):
    kind: Literal["DEPOSIT", "WITHDRAWAL", "DIVIDEND"] = "DEPOSIT"
    amount_usd: float = Field(gt=0.0)
    flow_date: str | None = None
    notes: str = Field(default="", max_length=500)


class ExternalCsvImport(BaseModel):
    csv_text: str = Field(min_length=3, max_length=500_000)


def _live_or_stored_price(symbol: str, stored_price: float, avg_price: float) -> float:
    sym = symbol.strip().upper()
    quote = market_ws_hub.get_latest_tick(sym) if hasattr(market_ws_hub, "get_latest_tick") else None
    if isinstance(quote, dict):
        p = float(quote.get("price") or quote.get("bid") or 0.0)
        if p > 0:
            return p
    if stored_price > 0:
        return stored_price
    return avg_price


def _compute_option_position_greeks(pos: ManualPosition, now_date: Any) -> dict[str, Any]:
    from datetime import date as _date

    from app.modules.options.black_scholes import bs_price_and_greeks

    und = (getattr(pos, "underlying_symbol", "") or pos.symbol or "").strip().upper()
    otype = (getattr(pos, "option_type", "") or "call").strip().lower() or "call"
    side = (getattr(pos, "side", "") or "long").strip().lower() or "long"
    sign = 1.0 if side == "long" else -1.0
    mult = float(getattr(pos, "multiplier", 1.0) or 1.0)
    strike = float(getattr(pos, "strike", None) or pos.avg_price or 100.0)
    exp_str = (getattr(pos, "expiration_date", "") or "").strip()
    dte: int | None = None
    if exp_str:
        try:
            dte = max(0, (_date.fromisoformat(exp_str[:10]) - now_date).days)
        except ValueError:
            dte = None
    t_yr = max(1e-4, (dte if dte is not None else 30) / 365.0)
    spot = _live_or_stored_price(und, strike, strike)
    is_crypto = und in ("BTC", "ETH", "SOL", "BTCUSD", "ETHUSD", "SOLUSD")
    g = bs_price_and_greeks(
        spot,
        strike,
        t_yr,
        0.0 if is_crypto else 0.045,
        0.55 if is_crypto else 0.28,
        otype,
    )
    qty = abs(float(pos.quantity or 0.0))
    return {
        "dte_days": dte,
        "expiring_soon": dte is not None and dte <= 7,
        "delta": round(sign * g["delta"] * qty * mult, 4),
        "gamma": round(sign * g["gamma"] * qty * mult, 6),
        "theta": round(sign * g["theta"] * qty * mult, 3),
        "vega": round(sign * g["vega"] * qty * mult, 3),
        "rho": round(sign * g["rho"] * qty * mult, 3),
    }


def _serialize_external_portfolio(
    p: ManualPortfolio,
    positions: list[ManualPosition],
    cashflows: list[ManualCashflow],
) -> dict[str, Any]:
    now = datetime.now(UTC)
    now_date = now.date()
    pos_out: list[dict[str, Any]] = []
    total_cost = 0.0
    total_market_value = 0.0
    total_unrealized = 0.0
    total_realized = 0.0
    total_comm = 0.0

    net_delta = 0.0
    net_gamma = 0.0
    net_theta = 0.0
    net_vega = 0.0
    net_rho = 0.0
    options_count = 0
    expiring_soon_count = 0

    for pos in positions:
        is_opt = (pos.asset_class or "").lower() == "option"
        mult = float(getattr(pos, "multiplier", 1.0) or 1.0) if is_opt else 1.0
        side = (getattr(pos, "side", "long") or "long").lower()
        side_sign = -1.0 if side == "short" else 1.0
        eff_avg = (
            float(getattr(pos, "avg_premium", 0.0) or 0.0)
            if (is_opt and getattr(pos, "avg_premium", 0.0))
            else pos.avg_price
        )
        cur_px = _live_or_stored_price(pos.symbol, pos.current_price, eff_avg)
        gross_cost = pos.quantity * eff_avg * mult
        cost = gross_cost + pos.commission_usd
        mv = pos.quantity * cur_px * mult
        # Commission ALWAYS reduces unrealized PnL regardless of long/short direction
        unrl = (mv - gross_cost) * side_sign - pos.commission_usd
        total_cost += cost
        total_market_value += mv * side_sign
        total_unrealized += unrl
        total_realized += pos.realized_pnl_usd
        total_comm += pos.commission_usd

        opt_meta: dict[str, Any] = {}
        if is_opt:
            options_count += 1
            og = _compute_option_position_greeks(pos, now_date)
            net_delta += og["delta"]
            net_gamma += og["gamma"]
            net_theta += og["theta"]
            net_vega += og["vega"]
            net_rho += og["rho"]
            if og["expiring_soon"]:
                expiring_soon_count += 1
            opt_meta = {
                "underlying_symbol": getattr(pos, "underlying_symbol", "") or pos.symbol,
                "contract_symbol": getattr(pos, "contract_symbol", "") or pos.symbol,
                "option_type": getattr(pos, "option_type", "") or "call",
                "side": side,
                "strike": getattr(pos, "strike", None),
                "expiration_date": getattr(pos, "expiration_date", "") or "",
                "multiplier": mult,
                "avg_premium": round(eff_avg, 4),
                **og,
            }

        pos_out.append(
            {
                "id": pos.id,
                "portfolio_id": pos.portfolio_id,
                "symbol": pos.symbol,
                "asset_class": pos.asset_class,
                "side": side,
                "quantity": round(pos.quantity, 6),
                "avg_price": round(eff_avg, 4),
                "current_price": round(cur_px, 4),
                "market_value_usd": round(mv, 2),
                "cost_basis_usd": round(cost, 2),
                "commission_usd": round(pos.commission_usd, 2),
                "unrealized_pnl_usd": round(unrl, 2),
                "unrealized_pnl_pct": round((unrl / cost) * 100.0, 2) if cost > 0 else 0.0,
                "realized_pnl_usd": round(pos.realized_pnl_usd, 2),
                "acquired_at": pos.acquired_at.isoformat(),
                "notes": pos.notes,
                **opt_meta,
            }
        )

    # XIRR & TWR from dated cashflows + position acquisition dates
    xirr_flows: list[tuple[datetime, float]] = []
    twr_flows: list[tuple[datetime, float]] = []
    if p.initial_cash_usd > 0:
        dt_created = p.created_at if p.created_at.tzinfo else p.created_at.replace(tzinfo=UTC)
        xirr_flows.append((dt_created, -p.initial_cash_usd))
    for cf in cashflows:
        dt_cf = cf.flow_date if cf.flow_date.tzinfo else cf.flow_date.replace(tzinfo=UTC)
        if cf.kind == "DEPOSIT":
            xirr_flows.append((dt_cf, -abs(cf.amount_usd)))
            twr_flows.append((dt_cf, abs(cf.amount_usd)))
        elif cf.kind == "WITHDRAWAL":
            xirr_flows.append((dt_cf, abs(cf.amount_usd)))
            twr_flows.append((dt_cf, -abs(cf.amount_usd)))
        elif cf.kind == "DIVIDEND":
            xirr_flows.append((dt_cf, abs(cf.amount_usd)))
    if not xirr_flows and positions:
        for pos in positions:
            dt_acq = pos.acquired_at if pos.acquired_at.tzinfo else pos.acquired_at.replace(tzinfo=UTC)
            is_opt = (pos.asset_class or "").lower() == "option"
            mult = float(getattr(pos, "multiplier", 1.0) or 1.0) if is_opt else 1.0
            eff_avg = (
                float(getattr(pos, "avg_premium", 0.0) or 0.0)
                if (is_opt and getattr(pos, "avg_premium", 0.0))
                else pos.avg_price
            )
            xirr_flows.append((dt_acq, -(pos.quantity * eff_avg * mult + pos.commission_usd)))

    cash_bal = float(getattr(p, "cash_balance_usd", 0.0) or 0.0)
    total_val = total_market_value + cash_bal
    ending_val = total_val + total_realized
    has_activity = bool(positions) or bool(cashflows) or abs(total_realized) > 1e-6 or abs(cash_bal) > 1e-6

    if xirr_flows and ending_val > 0:
        xirr_flows.append((now, ending_val))

    xirr_pct: float | None = _compute_xirr(xirr_flows) if has_activity and len(xirr_flows) >= 2 else None
    if not has_activity:
        twr_pct: float | None = None
    else:
        twr_base = total_cost if total_cost > 1e-6 else p.initial_cash_usd
        twr_pct = _compute_twr(twr_base, ending_val, twr_flows) if twr_base > 1e-6 or twr_flows else None

    prov = (getattr(p, "provider", None) or p.kind or "MANUAL").upper()
    last_sync_at = getattr(p, "last_sync_at", None)

    return {
        "id": p.id,
        "name": p.name,
        "display_label": f"{p.name} ({prov})",
        "kind": p.kind,
        "provider": prov,
        "portfolio_type": getattr(p, "portfolio_type", "REAL") or "REAL",
        "is_demo": (getattr(p, "portfolio_type", "REAL") == "DEMO" or p.kind == "PAPER"),
        "currency": p.currency,
        "initial_cash_usd": round(p.initial_cash_usd, 2),
        "cash_balance_usd": round(cash_bal, 2),
        "total_value_usd": round(total_val, 2),
        "notes": p.notes,
        "market_value_usd": round(total_market_value, 2),
        "cost_basis_usd": round(total_cost, 2),
        "unrealized_pnl_usd": round(total_unrealized, 2),
        "realized_pnl_usd": round(total_realized, 2),
        "commission_usd": round(total_comm, 2),
        "xirr_pct": xirr_pct,
        "twr_pct": twr_pct,
        "options_summary": {
            "options_count": options_count,
            "expiring_soon_count": expiring_soon_count,
            "net_delta": round(net_delta, 4),
            "net_gamma": round(net_gamma, 6),
            "theta_per_day": round(net_theta, 3),
            "net_vega": round(net_vega, 3),
            "net_rho": round(net_rho, 3),
        },
        "auto_sync_enabled": bool(getattr(p, "auto_sync_enabled", False)),
        "has_credentials": bool(getattr(p, "api_key_enc", None)),
        "last_sync_at": last_sync_at.isoformat() if last_sync_at else None,
        "last_sync_status": getattr(p, "last_sync_status", "idle") or "idle",
        "last_sync_error": getattr(p, "last_sync_error", "") or "",
        "positions_count": len(pos_out),
        "positions": pos_out,
        "is_archived": bool(getattr(p, "is_archived", False)),
        "created_at": p.created_at.isoformat(),
    }


class ExternalPortfolioArchiveRequest(BaseModel):
    is_archived: bool = True


class ExternalConnectorConnectRequest(BaseModel):
    name: str = Field(min_length=2, max_length=120)
    provider: Literal["IBKR", "ALPACA", "DERIBIT", "BINANCE", "BYBIT", "OKX", "MANUAL", "PAPER"] = "IBKR"
    portfolio_type: Literal["REAL", "DEMO"] = "REAL"
    currency: str = Field(default="USD", max_length=8)
    api_key: str = Field(default="", max_length=512)
    api_secret: str = Field(default="", max_length=512)
    api_extra: str = Field(default="", max_length=512)  # IBKR Query ID or OKX Passphrase
    initial_cash_usd: float = Field(default=0.0, ge=0.0)
    auto_sync_enabled: bool = True
    notes: str = Field(default="", max_length=2000)
    totp_code: str | None = Field(default=None, max_length=32)
    biometric_signature: str | None = Field(default=None, max_length=512)


@ext_router.get("/portfolio/external")
async def list_external_portfolios(
    env: str = Query(default="all", pattern="^(live|demo|all)$"),
    include_archived: bool = Query(default=False),
    archived_only: bool = Query(default=False),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> list[dict[str, Any]]:
    stmt = select(ManualPortfolio).where(ManualPortfolio.user_id == user.id).order_by(ManualPortfolio.created_at.asc())
    if archived_only:
        stmt = stmt.where(ManualPortfolio.is_archived.is_(True))
    elif not include_archived:
        stmt = stmt.where(ManualPortfolio.is_archived.is_(False))
    if env == "live":
        stmt = stmt.where(ManualPortfolio.portfolio_type != "DEMO", ManualPortfolio.kind != "PAPER")
    elif env == "demo":
        stmt = stmt.where((ManualPortfolio.portfolio_type == "DEMO") | (ManualPortfolio.kind == "PAPER"))
    portfolios = (await db.execute(stmt)).scalars().all()
    if not portfolios:
        return []
    pids = [p.id for p in portfolios]
    positions = (await db.execute(select(ManualPosition).where(ManualPosition.portfolio_id.in_(pids)))).scalars().all()
    cashflows = (await db.execute(select(ManualCashflow).where(ManualCashflow.portfolio_id.in_(pids)))).scalars().all()
    pos_by_p: dict[str, list[ManualPosition]] = defaultdict(list)
    cf_by_p: dict[str, list[ManualCashflow]] = defaultdict(list)
    for pos in positions:
        pos_by_p[pos.portfolio_id].append(pos)
    for cf in cashflows:
        cf_by_p[cf.portfolio_id].append(cf)

    return [_serialize_external_portfolio(p, pos_by_p[p.id], cf_by_p[p.id]) for p in portfolios]


@ext_router.post("/portfolio/external", status_code=status.HTTP_201_CREATED)
async def create_external_portfolio(
    body: ExternalPortfolioCreate,
    request: Request,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    ptype = "DEMO" if (body.kind == "PAPER" or getattr(body, "portfolio_type", "REAL") == "DEMO") else "REAL"
    p = ManualPortfolio(
        user_id=user.id,
        name=body.name.strip(),
        kind="PAPER" if ptype == "DEMO" else body.kind,
        provider="PAPER" if ptype == "DEMO" else body.kind,
        portfolio_type=ptype,
        currency=body.currency.strip().upper() or "USD",
        initial_cash_usd=body.initial_cash_usd,
        notes=body.notes.strip(),
    )
    db.add(p)
    await db.flush()
    await record_audit(
        db,
        action="external_portfolio.created",
        user_id=user.id,
        resource_type="manual_portfolio",
        resource_id=p.id,
        ip_address=extract_client_ip(request),
        details={"name": p.name, "kind": p.kind, "portfolio_type": ptype},
        request=request,
    )
    await db.commit()
    out = _serialize_external_portfolio(p, [], [])
    await ws_hub.broadcast_entity_changed("external_portfolio", "created", p.id, {"id": p.id})
    return out


@ext_router.post("/portfolio/external/connect", status_code=status.HTTP_201_CREATED)
async def connect_external_broker_account(
    body: ExternalConnectorConnectRequest,
    request: Request,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Connect an external Read-Only broker/crypto account (IBKR Flex, Alpaca, Binance, Bybit, OKX, Manual/Paper).
    Credentials are encrypted with VAULT_MASTER_KEY (AES-256-GCM) and protected by 2FA + Audit Log.
    """
    from app.core.config import get_settings
    from app.core.crypto import encrypt_secret
    from app.modules.accounts.bridge_tools import verify_action_2fa
    from app.modules.analytics.external_sync_service import sync_external_portfolio

    prov = body.provider.upper()
    is_api_connector = prov in ("IBKR", "ALPACA", "DERIBIT", "BINANCE", "BYBIT", "OKX")
    if is_api_connector:
        verify_action_2fa(user, totp_code=body.totp_code, biometric_signature=body.biometric_signature)
        if not body.api_key.strip():
            raise HTTPException(status_code=400, detail="Укажите Read-Only API Key / Flex Token")
        if prov == "IBKR" and not body.api_extra.strip():
            raise HTTPException(status_code=400, detail="Укажите IBKR Flex Query ID")
        if prov in ("ALPACA", "DERIBIT", "BINANCE", "BYBIT", "OKX") and not body.api_secret.strip():
            raise HTTPException(status_code=400, detail="Укажите Read-Only API Secret")
        if prov == "OKX" and not body.api_extra.strip():
            raise HTTPException(status_code=400, detail="Укажите OKX Passphrase")

    settings = get_settings()
    ptype = "DEMO" if (prov == "PAPER" or body.portfolio_type == "DEMO") else "REAL"
    kind_val = "PAPER" if ptype == "DEMO" else ("CRYPTO" if prov in ("DERIBIT", "BINANCE", "BYBIT", "OKX") else prov)

    p = ManualPortfolio(
        user_id=user.id,
        name=body.name.strip(),
        kind=kind_val,
        provider=prov,
        portfolio_type=ptype,
        currency=body.currency.strip().upper() or "USD",
        initial_cash_usd=body.initial_cash_usd,
        notes=body.notes.strip(),
        api_key_enc=encrypt_secret(body.api_key.strip(), settings.vault_master_key) if body.api_key.strip() else None,
        api_secret_enc=encrypt_secret(body.api_secret.strip(), settings.vault_master_key)
        if body.api_secret.strip()
        else None,
        api_extra_enc=(
            encrypt_secret(body.api_extra.strip(), settings.vault_master_key) if body.api_extra.strip() else None
        ),
        auto_sync_enabled=bool(body.auto_sync_enabled and is_api_connector),
        last_sync_status="idle",
    )
    db.add(p)
    await db.flush()
    await record_audit(
        db,
        action="external_account.connected",
        user_id=user.id,
        resource_type="manual_portfolio",
        resource_id=p.id,
        ip_address=extract_client_ip(request),
        details={"name": p.name, "provider": prov, "portfolio_type": ptype, "read_only": True},
        request=request,
    )
    await db.commit()

    sync_result: dict[str, Any] | None = None
    if is_api_connector:
        sync_result = await sync_external_portfolio(db, p, settings)

    positions = (await db.execute(select(ManualPosition).where(ManualPosition.portfolio_id == p.id))).scalars().all()
    cashflows = (await db.execute(select(ManualCashflow).where(ManualCashflow.portfolio_id == p.id))).scalars().all()
    out = _serialize_external_portfolio(p, positions, cashflows)
    if sync_result is not None:
        out["sync_result"] = sync_result
    await ws_hub.broadcast_entity_changed("external_portfolio", "connected", p.id, {"id": p.id, "provider": prov})
    return out


@ext_router.post("/portfolio/external/{portfolio_id}/sync")
async def trigger_external_portfolio_sync(
    portfolio_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Manually trigger Read-Only API sync ('Синхронизировать сейчас') for an external account."""
    from app.core.config import get_settings
    from app.modules.analytics.external_sync_service import sync_external_portfolio

    p = await db.get(ManualPortfolio, portfolio_id)
    if p is None or p.user_id != user.id:
        raise HTTPException(status_code=404, detail="Внешний счёт не найден")
    res = await sync_external_portfolio(db, p, get_settings())
    positions = (await db.execute(select(ManualPosition).where(ManualPosition.portfolio_id == p.id))).scalars().all()
    cashflows = (await db.execute(select(ManualCashflow).where(ManualCashflow.portfolio_id == p.id))).scalars().all()
    out = _serialize_external_portfolio(p, positions, cashflows)
    out["sync_result"] = res
    return out


@ext_router.patch("/portfolio/external/{portfolio_id}/archive")
async def archive_external_portfolio(
    portfolio_id: str,
    body: ExternalPortfolioArchiveRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    p = await db.get(ManualPortfolio, portfolio_id)
    if not p or p.user_id != user.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Портфель не найден")
    p.is_archived = bool(body.is_archived)
    if p.is_archived:
        p.auto_sync_enabled = False
    await db.commit()
    positions = (await db.execute(select(ManualPosition).where(ManualPosition.portfolio_id == p.id))).scalars().all()
    cashflows = (await db.execute(select(ManualCashflow).where(ManualCashflow.portfolio_id == p.id))).scalars().all()
    out = _serialize_external_portfolio(p, positions, cashflows)
    await ws_hub.broadcast_entity_changed(
        "external_portfolio", "updated", portfolio_id, {"id": portfolio_id, "is_archived": p.is_archived}
    )
    return out


@ext_router.delete("/portfolio/external/{portfolio_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_external_portfolio(
    portfolio_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> None:
    p = await db.get(ManualPortfolio, portfolio_id)
    if not p or p.user_id != user.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Портфель не найден")
    await db.delete(p)
    await db.commit()
    await ws_hub.broadcast_entity_changed("external_portfolio", "deleted", portfolio_id, {"id": portfolio_id})


@ext_router.post("/portfolio/external/{portfolio_id}/positions", status_code=status.HTTP_201_CREATED)
async def add_external_position(
    portfolio_id: str,
    body: ExternalPositionCreate,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    p = await db.get(ManualPortfolio, portfolio_id)
    if not p or p.user_id != user.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Портфель не найден")
    acq = datetime.now(UTC)
    if body.acquired_at:
        try:
            acq = datetime.fromisoformat(body.acquired_at.replace("Z", "+00:00"))
            if acq.tzinfo is None:
                acq = acq.replace(tzinfo=UTC)
        except ValueError:
            pass
    is_opt = body.asset_class == "option"
    eff_mult = body.multiplier if body.multiplier > 0 else (100.0 if is_opt else 1.0)
    eff_prem = body.avg_premium if body.avg_premium > 0 else body.avg_price
    pos = ManualPosition(
        portfolio_id=p.id,
        symbol=body.symbol.strip().upper(),
        asset_class=body.asset_class,
        quantity=body.quantity,
        avg_price=body.avg_price,
        current_price=body.current_price if body.current_price > 0 else body.avg_price,
        commission_usd=body.commission_usd,
        realized_pnl_usd=body.realized_pnl_usd,
        underlying_symbol=body.underlying_symbol.strip().upper(),
        contract_symbol=body.contract_symbol.strip().upper(),
        option_type=body.option_type,
        side=body.side,
        strike=body.strike,
        expiration_date=body.expiration_date.strip(),
        multiplier=eff_mult,
        avg_premium=eff_prem if is_opt else 0.0,
        acquired_at=acq,
        notes=body.notes.strip(),
    )
    db.add(pos)
    await db.commit()
    await ws_hub.broadcast_entity_changed("external_portfolio", "position_added", p.id, {"position_id": pos.id})
    return {
        "id": pos.id,
        "symbol": pos.symbol,
        "asset_class": pos.asset_class,
        "quantity": pos.quantity,
        "avg_price": pos.avg_price,
        "contract_symbol": pos.contract_symbol,
        "underlying_symbol": pos.underlying_symbol,
        "option_type": pos.option_type,
        "side": pos.side,
        "strike": pos.strike,
        "expiration_date": pos.expiration_date,
        "multiplier": pos.multiplier,
        "avg_premium": pos.avg_premium,
    }


@ext_router.patch("/portfolio/external/{portfolio_id}/positions/{pos_id}")
async def update_external_position(
    portfolio_id: str,
    pos_id: str,
    body: ExternalPositionUpdate,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    p = await db.get(ManualPortfolio, portfolio_id)
    if not p or p.user_id != user.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Портфель не найден")
    pos = await db.get(ManualPosition, pos_id)
    if not pos or pos.portfolio_id != p.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Позиция не найдена")
    if body.quantity is not None:
        pos.quantity = body.quantity
    if body.avg_price is not None:
        pos.avg_price = body.avg_price
    if body.current_price is not None:
        pos.current_price = body.current_price
    if body.commission_usd is not None:
        pos.commission_usd = body.commission_usd
    if body.realized_pnl_usd is not None:
        pos.realized_pnl_usd = body.realized_pnl_usd
    if body.underlying_symbol is not None:
        pos.underlying_symbol = body.underlying_symbol.strip().upper()
    if body.contract_symbol is not None:
        pos.contract_symbol = body.contract_symbol.strip().upper()
    if body.option_type is not None:
        pos.option_type = body.option_type
    if body.side is not None:
        pos.side = body.side
    if body.strike is not None:
        pos.strike = body.strike
    if body.expiration_date is not None:
        pos.expiration_date = body.expiration_date.strip()
    if body.multiplier is not None:
        pos.multiplier = body.multiplier
    if body.avg_premium is not None:
        pos.avg_premium = body.avg_premium
    if body.notes is not None:
        pos.notes = body.notes.strip()
    await db.commit()
    await ws_hub.broadcast_entity_changed("external_portfolio", "position_updated", p.id, {"position_id": pos.id})
    return {"id": pos.id, "symbol": pos.symbol, "quantity": pos.quantity, "avg_price": pos.avg_price}


@ext_router.get("/portfolio/options-risk")
async def get_portfolio_options_risk_summary(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Return aggregated Portfolio Net Greeks and contracts expiring within <= 7 days across all user portfolios."""
    portfolios = (await db.execute(select(ManualPortfolio).where(ManualPortfolio.user_id == user.id))).scalars().all()
    if not portfolios:
        return {
            "options_count": 0,
            "net_delta": 0.0,
            "theta_per_day": 0.0,
            "net_vega": 0.0,
            "net_gamma": 0.0,
            "net_rho": 0.0,
            "expiring_soon": [],
            "positions": [],
        }
    p_map = {p.id: p for p in portfolios}
    opt_rows = (
        (
            await db.execute(
                select(ManualPosition).where(
                    ManualPosition.portfolio_id.in_(list(p_map.keys())),
                    ManualPosition.asset_class == "option",
                )
            )
        )
        .scalars()
        .all()
    )
    now_date = datetime.now(UTC).date()
    net_delta = 0.0
    net_gamma = 0.0
    net_theta = 0.0
    net_vega = 0.0
    net_rho = 0.0
    expiring_soon: list[dict[str, Any]] = []
    positions_out: list[dict[str, Any]] = []

    for pos in opt_rows:
        og = _compute_option_position_greeks(pos, now_date)
        net_delta += og["delta"]
        net_gamma += og["gamma"]
        net_theta += og["theta"]
        net_vega += og["vega"]
        net_rho += og["rho"]
        pf = p_map.get(pos.portfolio_id)
        prov = (getattr(pf, "provider", None) or (pf.kind if pf else "MANUAL") or "MANUAL").upper()
        item = {
            "id": pos.id,
            "portfolio_id": pos.portfolio_id,
            "account_label": f"{pf.name} ({prov})" if pf else "Портфель",
            "symbol": pos.symbol,
            "underlying_symbol": pos.underlying_symbol or pos.symbol,
            "contract_symbol": pos.contract_symbol or pos.symbol,
            "option_type": pos.option_type or "call",
            "side": pos.side or "long",
            "strike": pos.strike,
            "expiration_date": pos.expiration_date,
            "multiplier": pos.multiplier,
            "quantity": pos.quantity,
            "avg_premium": pos.avg_premium or pos.avg_price,
            **og,
        }
        positions_out.append(item)
        if og["expiring_soon"]:
            expiring_soon.append(item)

    return {
        "options_count": len(positions_out),
        "net_delta": round(net_delta, 4),
        "theta_per_day": round(net_theta, 3),
        "net_vega": round(net_vega, 3),
        "net_gamma": round(net_gamma, 6),
        "net_rho": round(net_rho, 3),
        "expiring_soon": expiring_soon,
        "positions": positions_out,
    }


@ext_router.delete("/portfolio/external/{portfolio_id}/positions/{pos_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_external_position(
    portfolio_id: str,
    pos_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> None:
    p = await db.get(ManualPortfolio, portfolio_id)
    if not p or p.user_id != user.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Портфель не найден")
    pos = await db.get(ManualPosition, pos_id)
    if not pos or pos.portfolio_id != p.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Позиция не найдена")
    await db.delete(pos)
    await db.commit()
    await ws_hub.broadcast_entity_changed("external_portfolio", "position_deleted", p.id, {"position_id": pos_id})


@ext_router.post("/portfolio/external/{portfolio_id}/import-csv")
async def import_external_positions_csv(
    portfolio_id: str,
    body: ExternalCsvImport,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Import positions from CSV: `Тикер,Количество,Средняя цена,Дата,Комиссия`."""
    p = await db.get(ManualPortfolio, portfolio_id)
    if not p or p.user_id != user.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Портфель не найден")

    existing_rows = (
        (await db.execute(select(ManualPosition).where(ManualPosition.portfolio_id == p.id))).scalars().all()
    )
    seen_keys: set[tuple[str, float, float, str]] = {
        (
            r.symbol.upper(),
            round(float(r.quantity), 6),
            round(float(r.avg_price), 4),
            r.acquired_at.strftime("%Y-%m-%d") if r.acquired_at else "",
        )
        for r in existing_rows
    }

    max_rows = 500
    reader = csv.reader(io.StringIO(body.csv_text.strip()))
    imported = 0
    skipped_duplicates = 0
    truncated = False
    for row in reader:
        if imported >= max_rows:
            truncated = True
            break
        if not row or len(row) < 3:
            continue
        sym = row[0].strip().upper()
        if sym in ("SYMBOL", "TICKER", "ТИКЕР", "АКТИВ") or not sym:
            continue
        try:
            qty = float(row[1].strip().replace(",", "."))
            avg_px = float(row[2].strip().replace(",", "."))
        except ValueError:
            continue
        if qty <= 0 or avg_px <= 0:
            continue
        acq = datetime.now(UTC)
        if len(row) >= 4 and row[3].strip():
            try:
                acq = datetime.fromisoformat(row[3].strip().replace("Z", "+00:00"))
                if acq.tzinfo is None:
                    acq = acq.replace(tzinfo=UTC)
            except ValueError:
                pass
        dedup_key = (sym[:32], round(qty, 6), round(avg_px, 4), acq.strftime("%Y-%m-%d"))
        if dedup_key in seen_keys:
            skipped_duplicates += 1
            continue
        seen_keys.add(dedup_key)

        comm = 0.0
        if len(row) >= 5 and row[4].strip():
            with contextlib.suppress(ValueError):
                comm = max(0.0, float(row[4].strip().replace(",", ".")))
        db.add(
            ManualPosition(
                portfolio_id=p.id,
                symbol=sym[:32],
                asset_class="etf" if sym in ("SPY", "QQQ", "VOO", "VTI", "SCHD", "TLT", "GLD") else "equity",
                quantity=qty,
                avg_price=avg_px,
                current_price=avg_px,
                commission_usd=comm,
                acquired_at=acq,
            )
        )
        imported += 1

    await db.commit()
    await ws_hub.broadcast_entity_changed("external_portfolio", "csv_imported", p.id, {"imported": imported})
    return {
        "status": "ok",
        "imported": imported,
        "skipped_duplicates": skipped_duplicates,
        "truncated": truncated,
    }


@ext_router.post("/portfolio/external/{portfolio_id}/cashflows", status_code=status.HTTP_201_CREATED)
async def add_external_cashflow(
    portfolio_id: str,
    body: ExternalCashflowCreate,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    p = await db.get(ManualPortfolio, portfolio_id)
    if not p or p.user_id != user.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Портфель не найден")
    fdate = datetime.now(UTC)
    if body.flow_date:
        try:
            fdate = datetime.fromisoformat(body.flow_date.replace("Z", "+00:00"))
            if fdate.tzinfo is None:
                fdate = fdate.replace(tzinfo=UTC)
        except ValueError:
            pass
    cf = ManualCashflow(
        portfolio_id=p.id,
        kind=body.kind,
        amount_usd=body.amount_usd,
        flow_date=fdate,
        notes=body.notes.strip(),
    )
    db.add(cf)
    await db.commit()
    await ws_hub.broadcast_entity_changed("external_portfolio", "cashflow_added", p.id, {"cashflow_id": cf.id})
    return {"id": cf.id, "kind": cf.kind, "amount_usd": cf.amount_usd}
