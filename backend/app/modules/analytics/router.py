from __future__ import annotations

import contextlib
import csv
import html
import io
import math
import re
import time
from collections import defaultdict
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from fastapi.responses import StreamingResponse
from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from pydantic import BaseModel, Field
from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.database import get_db
from app.core.deps import get_current_user, record_audit, require_admin, require_operator
from app.core.ip_utils import extract_client_ip
from app.core.money import account_amount_to_usd, sum_accounts_usd
from app.core.pagination import Page
from app.core.robot_status import effective_robot_status
from app.core.symbols import sql_symbol_match
from app.core.ws_hub import ws_hub
from app.db.models import (
    AssetHub,
    BalanceOperation,
    Broker,
    Deal,
    EconomicEvent,
    EquitySnapshot,
    MarketCache,
    NewsItem,
    OpenPositionLive,
    Robot,
    TradingAccount,
    User,
    UserDashboardLayout,
)
from app.modules.accounts.bridge_tools import serialize_broker_badge
from app.modules.analytics.execution_and_portfolios import ext_router
from app.modules.balance_ledger.domain import event_usd, report_usd, total_usd
from app.modules.balance_ledger.exports import FIELDS, export_rows, recovered_statement_rows, safe_text
from app.modules.balance_ledger.flags import capture_registered, effective_accounts, visible
from app.modules.balance_ledger.router import attach_statement_quotes, enrich
from app.modules.balance_ledger.service import manual_revision
from app.modules.balance_ledger.transfers import portfolio_flows

ACCOUNT_BRIDGE_ONLINE_TTL_SEC = 90


def _account_is_bridge_online(a: TradingAccount, now: datetime | None = None) -> bool:
    if not bool(getattr(a, "terminal_connected", False)):
        return False
    hb = getattr(a, "last_heartbeat_at", None) or a.last_seen_at
    if hb is None:
        return False
    hb_utc = hb if hb.tzinfo is not None else hb.replace(tzinfo=UTC)
    ref_now = now or datetime.now(UTC)
    return (ref_now - hb_utc).total_seconds() <= ACCOUNT_BRIDGE_ONLINE_TTL_SEC


router = APIRouter(tags=["analytics"])
router.include_router(ext_router)


def _deal_divisor(deal: Deal, acc_map: dict[str, TradingAccount]) -> float:
    acc = acc_map.get(deal.account_id) if deal.account_id else None
    if acc and acc.currency_divisor and acc.currency_divisor > 0:
        return float(acc.currency_divisor)
    snap_div = float(getattr(deal, "currency_divisor_snapshot", 0.0) or 0.0)
    if snap_div > 0:
        return snap_div
    return 1.0


def _deal_net_usd(deal: Deal, acc_map: dict[str, TradingAccount]) -> float | None:
    account = acc_map.get(deal.account_id)
    currency = getattr(deal, "currency_snapshot", "") or (account.currency if account else "")
    if currency in ("USD", "USC") and deal.net_profit_usd:
        return float(deal.net_profit_usd)
    return event_usd(deal, acc_map, deal.profit + deal.commission + deal.swap + deal.fee)


def _compute_trade_stats(
    closed_deals: list[Deal],
    acc_map: dict[str, TradingAccount],
    starting_capital: float = 0.0,
) -> dict[str, Any]:
    if not closed_deals:
        return {
            "total_trades": 0,
            "wins": 0,
            "losses": 0,
            "win_rate_pct": 0.0,
            "gross_profit_usd": 0.0,
            "gross_loss_usd": 0.0,
            "total_commission_usd": 0.0,
            "total_swap_usd": 0.0,
            "total_fee_usd": 0.0,
            "net_pnl_usd": 0.0,
            "profit_factor": 0.0,
            "expectancy_usd": 0.0,
            "payoff_ratio": 0.0,
            "avg_win_usd": 0.0,
            "avg_loss_usd": 0.0,
            "max_consecutive_wins": 0,
            "max_consecutive_losses": 0,
            "max_drawdown_usd": 0.0,
            "max_drawdown_pct": 0.0,
            "recovery_factor": 0.0,
            "sharpe_ratio": 0.0,
            "total_lots": 0.0,
        }

    ordered = sorted(closed_deals, key=lambda d: d.time_msc)
    pnls = [_deal_net_usd(d, acc_map) for d in ordered]
    if None in pnls:
        stats = dict.fromkeys(_compute_trade_stats([], acc_map))
        stats.update(total_trades=len(ordered), total_lots=sum(d.volume for d in ordered))
        return stats
    wins = [p for p in pnls if p > 0]
    losses = [p for p in pnls if p < 0]

    gross_profit = sum(wins)
    gross_loss = abs(sum(losses))
    net_pnl = sum(pnls)
    total_trades = len(pnls)
    win_rate = (len(wins) / total_trades) * 100.0 if total_trades else 0.0
    profit_factor = (gross_profit / gross_loss) if gross_loss > 0 else (99.99 if gross_profit > 0 else 0.0)
    avg_win = (gross_profit / len(wins)) if wins else 0.0
    avg_loss = (gross_loss / len(losses)) if losses else 0.0
    payoff = (avg_win / avg_loss) if avg_loss > 0 else (99.99 if avg_win > 0 else 0.0)
    expectancy = net_pnl / total_trades if total_trades else 0.0

    # Consecutive streaks & equity-based peak-to-trough drawdown
    max_consec_w = max_consec_l = cur_w = cur_l = 0
    base_cap = max(0.0, float(starting_capital or 0.0))
    cum = 0.0
    peak_eq = base_cap
    max_dd_usd = 0.0
    max_dd_pct = 0.0
    daily_pnl_map: dict[str, float] = defaultdict(float)

    for deal, p in zip(ordered, pnls, strict=False):
        if p > 0:
            cur_w += 1
            cur_l = 0
            max_consec_w = max(max_consec_w, cur_w)
        elif p < 0:
            cur_l += 1
            cur_w = 0
            max_consec_l = max(max_consec_l, cur_l)
        cum += p
        equity = base_cap + cum
        if equity > peak_eq:
            peak_eq = equity
        dd = peak_eq - equity
        if dd > max_dd_usd:
            max_dd_usd = dd
        if peak_eq > 0:
            dd_pct = (dd / peak_eq) * 100.0
            if dd_pct > max_dd_pct:
                max_dd_pct = dd_pct
        day_key = datetime.fromtimestamp(deal.time_msc / 1000, tz=UTC).strftime("%Y-%m-%d")
        daily_pnl_map[day_key] += p

    recovery_factor = (net_pnl / max_dd_usd) if max_dd_usd > 0 else (99.99 if net_pnl > 0 else 0.0)

    # Annualized Daily Sharpe Ratio (sqrt(252) trading days)
    daily_vals = list(daily_pnl_map.values())
    if len(daily_vals) >= 2:
        mean_d = sum(daily_vals) / len(daily_vals)
        var_d = sum((x - mean_d) ** 2 for x in daily_vals) / (len(daily_vals) - 1)
        std_d = math.sqrt(var_d)
        sharpe = (mean_d / std_d) * math.sqrt(252.0) if std_d > 0 else 0.0
    else:
        sharpe = 0.0

    # Normalize commission, swap, and fee via account_amount_to_usd (handles USC + live FX)
    total_lots = sum(d.volume for d in ordered)
    total_comm_usd = sum(event_usd(d, acc_map, d.commission) for d in ordered)
    total_swap_usd = sum(event_usd(d, acc_map, d.swap) for d in ordered)
    total_fee_usd = sum(event_usd(d, acc_map, d.fee) for d in ordered)

    return {
        "total_trades": total_trades,
        "wins": len(wins),
        "losses": len(losses),
        "win_rate_pct": round(win_rate, 2),
        "gross_profit_usd": round(gross_profit, 2),
        "gross_loss_usd": round(gross_loss, 2),
        "total_commission_usd": round(total_comm_usd, 2),
        "total_swap_usd": round(total_swap_usd, 2),
        "total_fee_usd": round(total_fee_usd, 2),
        "net_pnl_usd": round(net_pnl, 2),
        "profit_factor": round(profit_factor, 2),
        "expectancy_usd": round(expectancy, 2),
        "payoff_ratio": round(payoff, 2),
        "avg_win_usd": round(avg_win, 2),
        "avg_loss_usd": round(avg_loss, 2),
        "max_consecutive_wins": max_consec_w,
        "max_consecutive_losses": max_consec_l,
        "max_drawdown_usd": round(max_dd_usd, 2),
        "max_drawdown_pct": round(max_dd_pct, 2),
        "recovery_factor": round(recovery_factor, 2),
        "sharpe_ratio": round(sharpe, 2),
        "total_lots": round(total_lots, 2),
    }


def _parse_iso_to_msc(value: str | None, *, end_of_day: bool = False) -> int | None:
    if not value:
        return None
    raw = value.strip()
    if not raw:
        return None
    try:
        if len(raw) == 10 and raw[4] == "-" and raw[7] == "-":
            dt = datetime.fromisoformat(raw).replace(tzinfo=UTC)
            if end_of_day:
                dt = dt + timedelta(days=1)
            return int(dt.timestamp() * 1000)
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=UTC)
        return int(dt.timestamp() * 1000)
    except ValueError:
        return None


def _compute_market_sessions(now: datetime) -> list[dict[str, Any]]:
    """Compute real-time UTC status for major institutional FX/equity trading sessions."""
    hour = now.hour + now.minute / 60.0
    weekday = now.weekday()  # 0=Mon..6=Sun
    is_weekend = weekday == 5 or (weekday == 6 and hour < 22.0) or (weekday == 4 and hour >= 22.0)

    sessions = [
        {"name": "Sydney", "code": "SYD", "open_utc": 22, "close_utc": 7},
        {"name": "Tokyo", "code": "TYO", "open_utc": 0, "close_utc": 9},
        {"name": "London", "code": "LDN", "open_utc": 8, "close_utc": 17},
        {"name": "New York", "code": "NYC", "open_utc": 13, "close_utc": 22},
    ]
    out: list[dict[str, Any]] = []
    for s in sessions:
        o, c = s["open_utc"], s["close_utc"]
        if is_weekend:
            is_open = False
        elif o < c:
            is_open = o <= hour < c
        else:
            is_open = hour >= o or hour < c
        out.append(
            {
                "name": s["name"],
                "code": s["code"],
                "open_utc": f"{o:02d}:00",
                "close_utc": f"{c:02d}:00",
                "is_open": is_open,
            }
        )
    return out


# ---------------------------------------------------------------------------
# Home Command Center Summary
# ---------------------------------------------------------------------------


_FNG_CACHE: dict[str, Any] = {"value": None, "classification": None, "ts": 0.0}
_HTML_TAG_RE = re.compile(r"<[^>]+>")


def _strip_html(text: str | None) -> str:
    if not text:
        return ""
    cleaned = _HTML_TAG_RE.sub(" ", html.unescape(text))
    return re.sub(r"\s+", " ", cleaned).strip()


def _is_internal_transfer_deal(d: Deal) -> bool:
    """Exclude ALLINT / internal transfers & balance ops from trading PnL and equity curve."""
    if d.deal_type not in (0, 1):
        return True
    c = (d.comment or "").upper()
    return "ALLINT" in c or "INTERNAL" in c or "TRANSFER" in c


def _is_bridge_robot_row(r: Robot) -> bool:
    if bool((r.params_json or {}).get("is_bridge")):
        return True
    name_l = (r.name or "").strip().lower()
    st = r.live_state_json or {}
    ea_l = str(st.get("ea_name") or "").strip().lower()
    if "bridge" in name_l or "bridge" in ea_l:
        return True
    has_strat = any(
        st.get(k) is not None for k in ("rsi_m5", "er_h1", "regime", "signal_bias", "bb_upper", "zones", "risk_mode")
    )
    if not has_strat and st.get("discovery_source") == "sibling_chart":
        return True
    return not has_strat and name_l.startswith("ea #") and int(r.magic_number or 0) < 1_000_000


async def _get_crypto_fear_greed() -> dict[str, Any] | None:
    now_m = time.monotonic()
    if now_m - float(_FNG_CACHE.get("ts") or 0.0) < 600.0 and _FNG_CACHE.get("value") is not None:
        return {"value": _FNG_CACHE["value"], "classification": _FNG_CACHE["classification"]}
    try:
        async with httpx.AsyncClient(timeout=4.0) as http:
            resp = await http.get("https://api.alternative.me/fng/?limit=1")
            if resp.status_code == 200:
                rows = (resp.json() or {}).get("data") or []
                if rows:
                    _FNG_CACHE["value"] = int(rows[0].get("value") or 50)
                    _FNG_CACHE["classification"] = str(rows[0].get("value_classification") or "Neutral")
                    _FNG_CACHE["ts"] = now_m
                    return {"value": _FNG_CACHE["value"], "classification": _FNG_CACHE["classification"]}
    except Exception:  # noqa: BLE001
        pass
    return (
        {"value": _FNG_CACHE["value"], "classification": _FNG_CACHE["classification"]}
        if _FNG_CACHE.get("value") is not None
        else None
    )


@router.get("/analytics/home-summary")
async def get_home_summary(
    period: str = Query(default="7D", pattern="^(24H|7D|30D|90D|ALL)$"),
    env: str = Query(default="live", pattern="^(live|demo|all)$"),
    include_archived: bool = Query(default=False),
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    now = datetime.now(UTC)
    acc_stmt = select(TradingAccount).order_by(TradingAccount.created_at.asc())
    if not include_archived:
        acc_stmt = acc_stmt.where(TradingAccount.is_archived.is_(False))
    if env == "live":
        acc_stmt = acc_stmt.where(TradingAccount.is_demo.is_(False))
    elif env == "demo":
        acc_stmt = acc_stmt.where(TradingAccount.is_demo.is_(True))
    accounts = (await db.execute(acc_stmt)).scalars().all()
    acc_map = {a.id: a for a in accounts}
    acc_ids = list(acc_map.keys())
    all_robots = (
        (
            await db.execute(
                select(Robot)
                .where(Robot.account_id.in_(acc_ids), Robot.is_archived.is_(False))
                .order_by(Robot.created_at.asc())
            )
        )
        .scalars()
        .all()
        if acc_ids
        else []
    )
    robots = [r for r in all_robots if not _is_bridge_robot_row(r)]
    open_positions = (
        (await db.execute(select(OpenPositionLive).where(OpenPositionLive.account_id.in_(acc_ids)))).scalars().all()
        if acc_ids
        else []
    )
    asset_hubs = (await db.execute(select(AssetHub).order_by(AssetHub.code.asc()))).scalars().all()

    start_today_msc = int(now.replace(hour=0, minute=0, second=0, microsecond=0).timestamp() * 1000)
    start_week_msc = int((now - timedelta(days=7)).timestamp() * 1000)
    start_30d_msc = int((now - timedelta(days=30)).timestamp() * 1000)

    period_days_map = {"24H": 1, "7D": 7, "30D": 30, "90D": 90, "ALL": 3650}
    curve_days = period_days_map.get(period, 7)
    curve_start_dt = now - timedelta(days=curve_days)
    curve_start_msc = int(curve_start_dt.timestamp() * 1000)

    fetch_since_msc = min(start_30d_msc, curve_start_msc)
    raw_deals = (
        (
            await db.execute(
                select(Deal)
                .where(
                    Deal.account_id.in_(acc_ids),
                    Deal.entry_type.in_([1, 2, 3]),
                    Deal.deal_type.in_([0, 1]),
                    Deal.time_msc >= fetch_since_msc,
                )
                .order_by(Deal.time_msc.asc())
            )
        )
        .scalars()
        .all()
        if acc_ids
        else []
    )
    clean_deals = [d for d in raw_deals if not _is_internal_transfer_deal(d)]
    deals_30d = [d for d in clean_deals if d.time_msc >= start_30d_msc]
    deals_period = [d for d in clean_deals if d.time_msc >= curve_start_msc]

    total_balance_usd = sum_accounts_usd(accounts, "last_balance")
    total_equity_usd = sum_accounts_usd(accounts, "last_equity")
    total_floating_usd = sum_accounts_usd(accounts, "last_floating_pnl")
    await attach_statement_quotes(db, clean_deals, acc_map)
    today_pnl_usd = total_usd([total_floating_usd, *(_deal_net_usd(d, acc_map) for d in deals_30d
                                                     if d.time_msc >= start_today_msc)])
    week_pnl_usd = total_usd(_deal_net_usd(d, acc_map) for d in deals_30d if d.time_msc >= start_week_msc)
    net_30d_pnl = total_usd(_deal_net_usd(d, acc_map) for d in deals_30d)
    starting_cap_30d = max(0.0, total_balance_usd - net_30d_pnl) if net_30d_pnl is not None else None
    stats_30d = _compute_trade_stats(deals_30d, acc_map, starting_capital=starting_cap_30d)
    expectancy_30d = stats_30d["expectancy_usd"]
    period_pnl_total = total_usd(_deal_net_usd(d, acc_map) for d in deals_period)
    equity_curve: list[dict[str, Any]] = []
    if period_pnl_total is not None:
        base_equity = round(max(0.01, total_balance_usd - period_pnl_total), 2)
        cum = 0.0
        peak_eq = base_equity

        # Anchor start of period so 7D always spans at least 7 days cleanly
        equity_curve.append(
            {
                "time_sec": int(curve_start_dt.timestamp()),
                "date": curve_start_dt.strftime("%m-%d %H:%M"),
                "equity_usd": base_equity,
                "cum_pnl_usd": 0.0,
                "pnl_pct": 0.0,
                "dd_pct": 0.0,
            }
        )

        for d in deals_period:
            cum += _deal_net_usd(d, acc_map)
            eq = round(base_equity + cum, 2)
            if eq > peak_eq:
                peak_eq = eq
            dd = round(((peak_eq - eq) / peak_eq) * 100.0, 2) if peak_eq > 0 else 0.0
            pct = round((cum / base_equity) * 100.0, 2) if base_equity > 0 else 0.0
            equity_curve.append(
                {
                    "time_sec": d.time_msc // 1000,
                    "date": datetime.fromtimestamp(d.time_msc / 1000, tz=UTC).strftime("%m-%d %H:%M"),
                    "equity_usd": eq,
                    "cum_pnl_usd": round(cum, 2),
                    "pnl_pct": pct,
                    "dd_pct": dd,
                }
            )

        # Always append current live equity point at `now`
        live_eq = total_equity_usd if total_equity_usd > 0 else round(base_equity + cum, 2)
        if live_eq > peak_eq:
            peak_eq = live_eq
        live_dd = round(((peak_eq - live_eq) / peak_eq) * 100.0, 2) if peak_eq > 0 else 0.0
        live_cum = round(cum + total_floating_usd, 2)
        live_pct = round((live_cum / base_equity) * 100.0, 2) if base_equity > 0 else 0.0
        equity_curve.append(
            {
                "time_sec": int(now.timestamp()),
                "date": now.strftime("%m-%d %H:%M"),
                "equity_usd": live_eq,
                "cum_pnl_usd": live_cum,
                "pnl_pct": live_pct,
                "dd_pct": live_dd,
            }
        )

    # Live Ticker Strip symbols: ALWAYS pin user's "Мои активы" first on the left,
    # then fill remaining slots up to 10 with top market benchmarks.
    portfolio_symbols = list(dict.fromkeys(h.code.upper() for h in asset_hubs if h.code))
    benchmarks = ["XAUUSD", "USTEC", "BTCUSD", "ETHUSD", "EURUSD", "DXY", "US10Y", "US500"]
    ticker_symbols = list(dict.fromkeys([*portfolio_symbols, *benchmarks]))[:10]

    # Treemap caches (US Sectors + Crypto Top) — strictly exclude non-live 0% stubs
    def _extract_treemap_items(cache_row: MarketCache | None) -> list[dict[str, Any]]:
        if not cache_row or not isinstance(cache_row.payload_json, dict):
            return []
        items_out: list[dict[str, Any]] = []
        for sec in cache_row.payload_json.get("sectors", []):
            sec_name = str(sec.get("sector") or "")
            for it in sec.get("items") or []:
                chg = it.get("change_pct")
                price = it.get("price")
                is_live = bool(it.get("live"))
                if price is None and not is_live:
                    continue
                val = float(it.get("market_cap") or it.get("weight") or 1.0)
                sym = str(it.get("symbol") or it.get("ticker") or "")
                if not sym or chg is None:
                    continue
                items_out.append(
                    {
                        "name": sym,
                        "sector": sec_name,
                        "value": max(1.0, val),
                        "change_pct": round(float(chg), 2),
                        "price": price,
                    }
                )
        return items_out[:24]

    us_cache = await db.get(MarketCache, "treemap:sp500_top:1D") or await db.get(MarketCache, "treemap:nasdaq100:1D")
    crypto_cache = await db.get(MarketCache, "treemap:crypto_majors:1D")
    treemap_us = _extract_treemap_items(us_cache)
    treemap_crypto = _extract_treemap_items(crypto_cache)

    # Initial cached quotes fallback for Live Ticker Strip (used before first /ws/market tick or on weekends)
    initial_ticker_quotes: dict[str, dict[str, float | None]] = {}
    for item in [*treemap_us, *treemap_crypto]:
        sym_key = str(item.get("name") or "").upper()
        if sym_key and item.get("price") is not None:
            initial_ticker_quotes[sym_key] = {
                "price": float(item["price"]),
                "change_pct": float(item.get("change_pct") or 0.0),
            }
    forex_cache = await db.get(MarketCache, "treemap:forex_majors:1D")
    for item in _extract_treemap_items(forex_cache):
        sym_key = str(item.get("name") or "").upper()
        if sym_key and item.get("price") is not None and sym_key not in initial_ticker_quotes:
            initial_ticker_quotes[sym_key] = {
                "price": float(item["price"]),
                "change_pct": float(item.get("change_pct") or 0.0),
            }

    sector_pulse: list[dict[str, Any]] = []
    if us_cache and us_cache.payload_json:
        for sec in us_cache.payload_json.get("sectors", []):
            items = sec.get("items") or []
            changes = [float(i["change_pct"]) for i in items if i.get("change_pct") is not None]
            avg_chg = round(sum(changes) / len(changes), 2) if changes else 0.0
            sector_pulse.append({"sector": sec.get("sector", ""), "avg_change_pct": avg_chg, "count": len(items)})

    breaking_news = (
        (await db.execute(select(NewsItem).order_by(NewsItem.published_at.desc()).limit(10))).scalars().all()
    )
    upcoming_rows = (
        (
            await db.execute(
                select(EconomicEvent)
                .where(EconomicEvent.event_time >= now)
                .order_by(EconomicEvent.event_time.asc())
                .limit(3)
            )
        )
        .scalars()
        .all()
    )
    next_event = upcoming_rows[0] if upcoming_rows else None
    fear_greed = await _get_crypto_fear_greed()

    stale_robots_count = 0
    robots_pulse_out: list[dict[str, Any]] = []
    for r in robots:
        st = r.live_state_json or {}
        hb = r.last_heartbeat_at
        resolved_status = effective_robot_status(r, acc_map.get(r.account_id), now)
        is_stale = resolved_status == "OFFLINE"
        if is_stale and r.is_active:
            stale_robots_count += 1
        robots_pulse_out.append(
            {
                "id": r.id,
                "account_id": r.account_id,
                "name": r.name,
                "symbol": r.symbol,
                "magic_number": r.magic_number,
                "live_status": resolved_status,
                "is_active": r.is_active,
                "seq": int(st.get("seq") or 0),
                "updated_at_utc": str(st.get("updated_at_utc") or (hb.isoformat() if hb else "")),
                "regime": str(st.get("regime") or ""),
                "rsi_m5": st.get("rsi_m5"),
                "er_h1": st.get("er_h1"),
                "day_pnl": st.get("day_pnl"),
                "last_heartbeat_at": hb.isoformat() if hb else None,
            }
        )

    return {
        "server_time_utc": now.isoformat(),
        "period": period,
        "ticker_symbols": ticker_symbols,
        "portfolio_symbols": portfolio_symbols,
        "initial_ticker_quotes": initial_ticker_quotes,
        "kpis": {
            "total_balance_usd": total_balance_usd,
            "total_equity_usd": total_equity_usd,
            "total_floating_pnl_usd": total_floating_usd,
            "today_pnl_usd": today_pnl_usd,
            "week_pnl_usd": week_pnl_usd,
            "month_pnl_usd": stats_30d["net_pnl_usd"],
            "win_rate_30d_pct": stats_30d["win_rate_pct"],
            "profit_factor_30d": stats_30d["profit_factor"],
            "expectancy_30d_usd": expectancy_30d,
            "accounts_count": len(accounts),
            "connected_accounts_count": sum(1 for a in accounts if _account_is_bridge_online(a, now)),
            "open_positions_count": len(open_positions),
            "active_robots_count": sum(1 for r in robots if r.is_active),
            "stale_robots_count": stale_robots_count,
        },
        "equity_curve": equity_curve,
        "accounts_pulse": [
            {
                "id": a.id,
                "name": a.name,
                "mt5_login": a.mt5_login,
                "currency": a.currency,
                "balance_usd": account_amount_to_usd(a.last_balance, a.currency, a.currency_divisor),
                "equity_usd": account_amount_to_usd(a.last_equity, a.currency, a.currency_divisor),
                "floating_pnl_usd": account_amount_to_usd(a.last_floating_pnl, a.currency, a.currency_divisor),
                "terminal_connected": _account_is_bridge_online(a, now),
                "algo_trading_enabled": a.algo_trading_enabled,
                "last_seen_at": a.last_seen_at.isoformat() if a.last_seen_at else None,
            }
            for a in accounts
        ],
        "robots_pulse": robots_pulse_out,
        "market_sessions": _compute_market_sessions(now),
        "treemap_us": treemap_us,
        "treemap_crypto": treemap_crypto,
        "fear_greed": fear_greed,
        "sector_pulse": sector_pulse,
        "breaking_news": [
            {
                "id": n.id,
                "title": _strip_html(n.title),
                "source": n.source,
                "sentiment": n.sentiment,
                "impact_score": n.impact_score,
                "is_breaking": n.is_breaking,
                "affected_assets": n.affected_assets,
                "published_at": n.published_at.isoformat(),
            }
            for n in breaking_news
        ],
        "upcoming_events": [
            {
                "id": ev.id,
                "title": _strip_html(ev.title),
                "currency": ev.currency,
                "impact": ev.impact,
                "forecast": ev.forecast,
                "previous": ev.previous,
                "actual": getattr(ev, "actual", ""),
                "event_time": ev.event_time.isoformat(),
            }
            for ev in upcoming_rows
        ],
        "next_macro_event": {
            "id": next_event.id,
            "title": _strip_html(next_event.title),
            "currency": next_event.currency,
            "impact": next_event.impact,
            "forecast": next_event.forecast,
            "previous": next_event.previous,
            "event_time": next_event.event_time.isoformat(),
        }
        if next_event
        else None,
    }


# ---------------------------------------------------------------------------
# Deep Analytics & Risk Lab (8 Charts + Filters + USC Divisor Fix)
# ---------------------------------------------------------------------------


@router.get("/analytics/overview")
async def get_analytics_overview(
    broker: str | None = Query(default=None),
    broker_id: str | None = Query(default=None),
    account_id: str | None = None,
    symbol: str | None = None,
    magic_number: int | None = None,
    side: str | None = Query(default=None, pattern="^(BUY|SELL|LONG|SHORT)$"),
    env: str = Query(default="live", pattern="^(live|demo|all)$"),
    include_archived: bool = Query(default=True),
    days: int = Query(default=90, ge=1, le=3650),
    from_date: str | None = Query(default=None, alias="from"),
    to_date: str | None = Query(default=None, alias="to"),
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Comprehensive institutional analytics across all brokers, USD & USC accounts, assets, and robots."""
    all_accounts = (await db.execute(select(TradingAccount))).scalars().all()
    eff_broker = broker_id or broker
    accounts = list(all_accounts)
    if not account_id:
        if not include_archived:
            accounts = [a for a in accounts if not getattr(a, "is_archived", False)]
        if env == "live":
            accounts = [a for a in accounts if not a.is_demo]
        elif env == "demo":
            accounts = [a for a in accounts if a.is_demo]
    if eff_broker:
        accounts = [a for a in accounts if a.profile_id == eff_broker]
    if account_id:
        accounts = [a for a in accounts if a.id == account_id]
    acc_map = {a.id: a for a in all_accounts}
    allowed_acc_ids = {a.id for a in accounts}

    from_msc = _parse_iso_to_msc(from_date) or int((datetime.now(UTC) - timedelta(days=days)).timestamp() * 1000)
    to_msc = _parse_iso_to_msc(to_date, end_of_day=True)

    deal_stmt = select(Deal).where(
        Deal.entry_type.in_([1, 2, 3]), Deal.deal_type.in_([0, 1]), Deal.time_msc >= from_msc
    )
    if to_msc is not None:
        deal_stmt = deal_stmt.where(Deal.time_msc < to_msc)
    if account_id:
        deal_stmt = deal_stmt.where(Deal.account_id == account_id)
    elif eff_broker or env != "all":
        if allowed_acc_ids:
            deal_stmt = deal_stmt.where(Deal.account_id.in_(allowed_acc_ids))
        else:
            deal_stmt = deal_stmt.where(Deal.account_id == "__none__")
    if symbol:
        deal_stmt = deal_stmt.where(
            or_(Deal.symbol.ilike(f"%{symbol.strip()}%"), sql_symbol_match(Deal.symbol, symbol))
        )
    if magic_number is not None:
        deal_stmt = deal_stmt.where(Deal.magic_number == magic_number)
    if side:
        norm_side = side.upper()
        deal_stmt = deal_stmt.where(Deal.deal_type == (0 if norm_side in ("BUY", "LONG") else 1))
    raw_closed = (await db.execute(deal_stmt)).scalars().all()
    closed_deals = [d for d in raw_closed if not _is_internal_transfer_deal(d)]

    robots = [r for r in (await db.execute(select(Robot))).scalars().all() if not _is_bridge_robot_row(r)]
    robot_map = {(r.account_id, r.magic_number): r.name for r in robots}
    brokers = (await db.execute(select(Broker))).scalars().all()
    broker_map = {b.id: b.name for b in brokers}

    total_balance_usd = sum_accounts_usd(accounts, "last_balance")
    total_equity_usd = sum_accounts_usd(accounts, "last_equity")
    total_floating_usd = sum_accounts_usd(accounts, "last_floating_pnl")

    # Load window external cashflows (BalanceOperation + Deal deal_type=2) for true starting capital & chained TWR
    await attach_statement_quotes(db, closed_deals, acc_map)
    cf_events: list[tuple[int, float]] = []
    if allowed_acc_ids:
        bal_stmt = select(BalanceOperation).where(
            BalanceOperation.account_id.in_(allowed_acc_ids),
            BalanceOperation.time_msc >= from_msc,
        )
        if to_msc is not None:
            bal_stmt = bal_stmt.where(BalanceOperation.time_msc < to_msc)
        bal_ops = (await db.execute(bal_stmt)).scalars().all()
        seen_cf_tickets: set[tuple[str | None, int]] = set()
        await attach_statement_quotes(db, bal_ops, acc_map)
        for op in bal_ops:
            seen_cf_tickets.add((op.account_id, int(op.mt5_deal_ticket or 0)))
            if op.op_kind in ("INTERNAL_IN", "INTERNAL_OUT", "INTERNAL_TRANSFER"):
                continue
            amt_usd = event_usd(op, acc_map, op.amount)
            cf_events.append((int(op.time_msc), amt_usd))

        bal_deal_stmt = select(Deal).where(
            Deal.account_id.in_(allowed_acc_ids),
            Deal.deal_type == 2,
            Deal.time_msc >= from_msc,
        )
        if to_msc is not None:
            bal_deal_stmt = bal_deal_stmt.where(Deal.time_msc < to_msc)
        balance_deals = (await db.execute(bal_deal_stmt)).scalars().all()
        await attach_statement_quotes(db, balance_deals, acc_map)
        for bd in balance_deals:
            if (bd.account_id, int(bd.mt5_deal_ticket or 0)) in seen_cf_tickets:
                continue
            if _is_internal_transfer_deal(bd):
                continue
            cf_events.append((int(bd.time_msc), _deal_net_usd(bd, acc_map)))

    if any(value is None for _, value in cf_events) or any(_deal_net_usd(d, acc_map) is None for d in closed_deals):
        return {
            "valuation_status": "MISSING_HISTORICAL_FX",
            "portfolio": {"total_balance_usd": total_balance_usd, "total_equity_usd": total_equity_usd,
                          "total_floating_pnl_usd": total_floating_usd, "accounts_count": len(accounts)},
            "metrics": _compute_trade_stats(closed_deals, acc_map),
            **{key: [] for key in ("equity_curve", "drawdown_curve", "daily_calendar", "daily_pnl", "hourly_heatmap",
                                   "hourly_pnl", "weekday_pnl", "by_symbol", "by_broker", "by_account", "by_robot",
                                   "rolling_sharpe_winrate", "mae_mfe_scatter", "rolling_win_rate")},
        }
    period_net_cf = sum(amt for _, amt in cf_events)
    period_net_pnl = sum(_deal_net_usd(d, acc_map) for d in closed_deals)
    starting_capital_usd = max(0.0, total_balance_usd - period_net_pnl - period_net_cf)

    stats = _compute_trade_stats(list(closed_deals), acc_map, starting_capital=starting_capital_usd)

    daily_map: dict[str, dict[str, Any]] = defaultdict(
        lambda: {"net_pnl_usd": 0.0, "trades": 0, "wins": 0, "losses": 0}
    )
    hourly_map: dict[int, dict[str, Any]] = {
        h: {"hour": h, "net_pnl_usd": 0.0, "trades": 0, "wins": 0, "losses": 0, "win_rate_pct": 0.0} for h in range(24)
    }
    weekday_names = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"]
    weekday_map: dict[int, dict[str, Any]] = {
        w: {"day_idx": w, "day": weekday_names[w], "net_pnl_usd": 0.0, "trades": 0, "wins": 0} for w in range(7)
    }
    by_symbol: dict[str, list[Deal]] = defaultdict(list)
    by_account: dict[str, list[Deal]] = defaultdict(list)
    by_broker: dict[str, list[Deal]] = defaultdict(list)
    by_robot: dict[tuple[str, int], list[Deal]] = defaultdict(list)
    long_deals: list[Deal] = []
    short_deals: list[Deal] = []

    for d in closed_deals:
        pnl_usd = _deal_net_usd(d, acc_map)
        dt = datetime.fromtimestamp(d.time_msc / 1000, tz=UTC)
        day_key = dt.strftime("%Y-%m-%d")
        daily_map[day_key]["net_pnl_usd"] = round(daily_map[day_key]["net_pnl_usd"] + pnl_usd, 2)
        daily_map[day_key]["trades"] += 1
        wd = dt.weekday()
        weekday_map[wd]["net_pnl_usd"] = round(weekday_map[wd]["net_pnl_usd"] + pnl_usd, 2)
        weekday_map[wd]["trades"] += 1
        if pnl_usd > 0:
            daily_map[day_key]["wins"] += 1
            hourly_map[dt.hour]["wins"] += 1
            weekday_map[wd]["wins"] += 1
        elif pnl_usd < 0:
            daily_map[day_key]["losses"] += 1
            hourly_map[dt.hour]["losses"] += 1

        hourly_map[dt.hour]["net_pnl_usd"] = round(hourly_map[dt.hour]["net_pnl_usd"] + pnl_usd, 2)
        hourly_map[dt.hour]["trades"] += 1

        by_symbol[d.symbol].append(d)
        by_account[d.account_id].append(d)
        acc_obj = acc_map.get(d.account_id)
        bid_key = (acc_obj.profile_id if acc_obj and acc_obj.profile_id else "unassigned")
        by_broker[bid_key].append(d)
        if d.magic_number is not None:
            by_robot[(d.account_id, d.magic_number)].append(d)
        if d.deal_type == 0:
            long_deals.append(d)
        else:
            short_deals.append(d)

    for h in range(24):
        t = hourly_map[h]["trades"]
        hourly_map[h]["win_rate_pct"] = round((hourly_map[h]["wins"] / t) * 100.0, 2) if t else 0.0

    # Extra institutional risk metrics: Sortino, Chained TWR %, Calmar, Daily VaR (95%)
    daily_pnls = [v["net_pnl_usd"] for v in daily_map.values()]
    neg_daily = [x for x in daily_pnls if x < 0]
    downside_std = math.sqrt(sum(x * x for x in neg_daily) / len(neg_daily)) if neg_daily else 0.0
    mean_daily = (sum(daily_pnls) / len(daily_pnls)) if daily_pnls else 0.0
    sortino = round((mean_daily / downside_std) * math.sqrt(252.0), 2) if downside_std > 0 else 0.0

    base_cap = max(1.0, starting_capital_usd if starting_capital_usd > 0 else total_balance_usd - period_net_pnl)

    # True Time-Weighted Return (TWR): chain sub-period returns between cashflows
    timeline: list[tuple[int, int, float]] = [(int(d.time_msc), 0, _deal_net_usd(d, acc_map)) for d in closed_deals]
    for ts_cf, cf_amt in cf_events:
        timeline.append((ts_cf, 1, cf_amt))
    timeline.sort(key=lambda item: (item[0], item[1]))

    sub_start = max(0.0, starting_capital_usd)
    sub_pnl = 0.0
    twr_factor = 1.0
    for _, kind, val in timeline:
        if kind == 0:
            sub_pnl += val
        else:
            if sub_start > 1e-6:
                period_ret = max(-0.9999, sub_pnl / sub_start)
                twr_factor *= 1.0 + period_ret
            sub_start = max(0.0, sub_start + sub_pnl + val)
            sub_pnl = 0.0
    if sub_start > 1e-6:
        period_ret = max(-0.9999, sub_pnl / sub_start)
        twr_factor *= 1.0 + period_ret
    elif period_net_pnl != 0.0 and total_balance_usd > 1e-6:
        twr_factor = max(0.0001, 1.0 + (period_net_pnl / base_cap))
    twr_total_pct = round((twr_factor - 1.0) * 100.0, 2)
    calmar = (
        round(twr_total_pct / stats["max_drawdown_pct"], 2)
        if stats["max_drawdown_pct"] > 0
        else (round(twr_total_pct, 2) if twr_total_pct > 0 else 0.0)
    )
    if daily_pnls:
        sorted_dp = sorted(daily_pnls)
        var_idx = max(0, int(len(sorted_dp) * 0.05))
        daily_var_95 = round(sorted_dp[var_idx], 2)
    else:
        daily_var_95 = 0.0
    stats["sortino_ratio"] = sortino
    stats["calmar_ratio"] = calmar
    stats["daily_var_95_usd"] = daily_var_95
    stats["twr_pct"] = twr_total_pct

    # Cumulative Equity / TWR, Underwater Drawdown, Rolling Win-Rate & Rolling Sharpe (30), R-Multiple & MAE/MFE
    ordered = sorted(closed_deals, key=lambda d: d.time_msc)
    equity_curve: list[dict[str, Any]] = []
    drawdown_curve: list[dict[str, Any]] = []
    rolling_win_rate: list[dict[str, Any]] = []
    rolling_sharpe_winrate: list[dict[str, Any]] = []
    mae_mfe_scatter: list[dict[str, Any]] = []

    # R-Multiple unit (1R = avg losing trade in USD, fallback = max(10, 1% of base_cap))
    unit_r = abs(stats["avg_loss_usd"]) if abs(stats["avg_loss_usd"]) > 0.01 else max(10.0, base_cap * 0.01)
    r_edges = [-3.0, -2.5, -2.0, -1.5, -1.0, -0.5, 0.0, 0.5, 1.0, 1.5, 2.0, 2.5, 3.0, 4.0, 5.0]
    r_labels = [
        "≤-3R", "-2.5R", "-2R", "-1.5R", "-1R", "-0.5R", "0R",
        "+0.5R", "+1R", "+1.5R", "+2R", "+2.5R", "+3R", "+4R", "≥+5R",
    ]
    r_counts = [0] * len(r_labels)
    r_values: list[float] = []

    cum = peak = 0.0
    peak_eq = base_cap
    window = 10
    win30 = 30
    recent_outcomes: list[int] = []
    recent_pnls_30: list[float] = []
    for idx, d in enumerate(ordered, start=1):
        pnl_usd = _deal_net_usd(d, acc_map)
        cum += pnl_usd
        cur_eq = base_cap + cum
        peak = max(peak, cum)
        peak_eq = max(peak_eq, cur_eq)
        dd_usd = round(cur_eq - peak_eq, 2)
        dd_pct = round((dd_usd / peak_eq) * 100.0, 2) if peak_eq > 0 else 0.0
        twr_pct = round((cum / base_cap) * 100.0, 2)
        date_str = datetime.fromtimestamp(d.time_msc / 1000, tz=UTC).strftime("%Y-%m-%d %H:%M")

        # R-Multiple bucket
        r_mult = pnl_usd / unit_r if unit_r > 0 else 0.0
        r_values.append(r_mult)
        b_idx = len(r_labels) - 1
        for k, edge in enumerate(r_edges):
            if r_mult <= edge:
                b_idx = k
                break
        r_counts[b_idx] += 1

        equity_curve.append(
            {
                "time_sec": d.time_msc // 1000,
                "date": date_str,
                "cum_pnl_usd": round(cum, 2),
                "twr_pct": twr_pct,
                "drawdown_usd": dd_usd,
            }
        )
        drawdown_curve.append(
            {
                "time_sec": d.time_msc // 1000,
                "date": date_str,
                "drawdown_usd": dd_usd,
                "drawdown_pct": dd_pct,
            }
        )

        recent_outcomes.append(1 if pnl_usd > 0 else 0)
        if len(recent_outcomes) > window:
            recent_outcomes.pop(0)
        rolling_win_rate.append(
            {
                "trade_index": idx,
                "time_sec": d.time_msc // 1000,
                "date": date_str,
                "rolling_win_rate_pct": round((sum(recent_outcomes) / len(recent_outcomes)) * 100.0, 2),
                "window": len(recent_outcomes),
            }
        )

        recent_pnls_30.append(pnl_usd)
        if len(recent_pnls_30) > win30:
            recent_pnls_30.pop(0)
        n30 = len(recent_pnls_30)
        wr30 = round((sum(1 for x in recent_pnls_30 if x > 0) / n30) * 100.0, 1) if n30 else 0.0
        mu30 = sum(recent_pnls_30) / n30 if n30 else 0.0
        var30 = sum((x - mu30) ** 2 for x in recent_pnls_30) / max(1, n30 - 1) if n30 >= 2 else 0.0
        sd30 = math.sqrt(max(0.0, var30))
        sh30 = round((mu30 / sd30) * math.sqrt(n30), 2) if sd30 > 1e-6 else 0.0
        rolling_sharpe_winrate.append(
            {
                "trade_index": idx,
                "date": date_str,
                "rolling_sharpe": sh30,
                "rolling_winrate_pct": wr30,
            }
        )

        mae_mfe_scatter.append(
            {
                "deal_id": d.id,
                "symbol": d.symbol,
                "side": "BUY" if d.deal_type == 0 else "SELL",
                "volume": d.volume,
                "net_profit_usd": round(pnl_usd, 2),
                "mae_usd": round(min(0.0, pnl_usd), 2),
                "mfe_usd": round(max(0.0, pnl_usd), 2),
                "time_sec": d.time_msc // 1000,
            }
        )

    pos_stmt = select(OpenPositionLive)
    if account_id:
        pos_stmt = pos_stmt.where(OpenPositionLive.account_id == account_id)
    elif eff_broker or env != "all":
        if allowed_acc_ids:
            pos_stmt = pos_stmt.where(OpenPositionLive.account_id.in_(allowed_acc_ids))
        else:
            pos_stmt = pos_stmt.where(OpenPositionLive.account_id == "__none__")
    if symbol:
        pos_stmt = pos_stmt.where(OpenPositionLive.symbol.ilike(f"%{symbol.strip()}%"))
    if magic_number is not None:
        pos_stmt = pos_stmt.where(OpenPositionLive.magic_number == magic_number)
    for pos in (await db.execute(pos_stmt)).scalars().all():
        mae_mfe_scatter.append(
            {
                "deal_id": f"pos-{pos.position_ticket}",
                "symbol": pos.symbol,
                "side": pos.side,
                "volume": pos.volume,
                "net_profit_usd": round(pos.profit_usd, 2),
                "mae_usd": round(pos.mae_usd, 2),
                "mfe_usd": round(pos.mfe_usd, 2),
                "time_sec": pos.open_time,
                "is_open": True,
            }
        )

    snap_count = min(500, int((await db.execute(select(func.count(EquitySnapshot.id)))).scalar_one() or 0))
    daily_list = [{"date": k, **v} for k, v in sorted(daily_map.items())]
    hourly_list = [hourly_map[h] for h in range(24)]
    weekday_list = [weekday_map[w] for w in range(7)]
    abs_total_pnl = sum(abs(_compute_trade_stats(items, acc_map)["net_pnl_usd"]) for items in by_symbol.values()) or 1.0

    by_symbol_out = []
    for sym, items in sorted(by_symbol.items()):
        st = _compute_trade_stats(items, acc_map)
        st["profit_share_pct"] = round((st["net_pnl_usd"] / abs_total_pnl) * 100.0, 1)
        by_symbol_out.append({"symbol": sym, **st})
    by_symbol_out.sort(key=lambda x: x["net_pnl_usd"], reverse=True)

    by_broker_out = [
        {
            "broker_id": bid,
            "broker_name": broker_map.get(bid, "Без брокера" if bid == "unassigned" else bid),
            **_compute_trade_stats(items, acc_map),
        }
        for bid, items in by_broker.items()
    ]
    by_broker_out.sort(key=lambda x: x["net_pnl_usd"], reverse=True)

    return {
        "portfolio": {
            "total_balance_usd": round(total_balance_usd, 2),
            "total_equity_usd": round(total_equity_usd, 2),
            "total_floating_pnl_usd": round(total_floating_usd, 2),
            "accounts_count": len(accounts),
            "snapshots_recorded": snap_count,
        },
        "metrics": stats,
        "equity_curve": equity_curve,
        "drawdown_curve": drawdown_curve,
        "daily_calendar": daily_list,
        "daily_pnl": daily_list,
        "hourly_heatmap": hourly_list,
        "hourly_pnl": hourly_list,
        "weekday_pnl": weekday_list,
        "by_symbol": by_symbol_out,
        "by_broker": by_broker_out,
        "by_account": [
            {
                "account_id": aid,
                "account_name": acc_map[aid].name if aid in acc_map else aid,
                "currency": acc_map[aid].currency if aid in acc_map else "USD",
                **_compute_trade_stats(items, acc_map),
            }
            for aid, items in by_account.items()
        ],
        "by_robot": [
            {
                "account_id": aid,
                "magic_number": magic,
                "robot_name": robot_map.get((aid, magic), "Ручная торговля" if magic == 0 else f"Magic #{magic}"),
                **_compute_trade_stats(items, acc_map),
            }
            for (aid, magic), items in by_robot.items()
        ],
        "long_short_breakdown": {
            "long": _compute_trade_stats(long_deals, acc_map),
            "short": _compute_trade_stats(short_deals, acc_map),
        },
        "r_multiple_dist": {
            "bins": r_labels,
            "counts": r_counts,
            "unit_r_usd": round(unit_r, 2),
            "avg_r": round(sum(r_values) / len(r_values), 2) if r_values else 0.0,
        },
        "rolling_sharpe_winrate": rolling_sharpe_winrate,
        "mae_mfe_scatter": mae_mfe_scatter,
        "rolling_win_rate": rolling_win_rate,
    }


# ---------------------------------------------------------------------------
# Trading Journal (Deals, Notes/Tags CRUD, Live Positions)
# ---------------------------------------------------------------------------


class DealUpdateRequest(BaseModel):
    notes: str | None = Field(default=None, max_length=4000)
    tags: list[str] | None = None


def _serialize_deal(
    d: Deal,
    acc_map: dict[str, TradingAccount],
    robot_map: dict[tuple[str, int], str],
) -> dict[str, Any]:
    acc = acc_map.get(d.account_id) if d.account_id else None
    div = _deal_divisor(d, acc_map)
    snap_name = getattr(d, "account_name_snapshot", "") or ""
    snap_login = getattr(d, "mt5_login_snapshot", "") or ""
    currency = d.currency_snapshot or (acc.currency if acc else "")
    acc_label = acc.name if acc else (f"{snap_name} (удалён)" if snap_name else (d.account_id or "Удалённый счёт"))
    return {
        "id": d.id,
        "account_id": d.account_id,
        "account_name": acc_label,
        "account_login": acc.mt5_login if acc else snap_login,
        "currency": currency,
        "currency_divisor": div,
        "mt5_deal_ticket": d.mt5_deal_ticket,
        "order_ticket": d.order_ticket,
        "position_id": d.position_id,
        "magic_number": d.magic_number,
        "robot_name": robot_map.get((d.account_id, d.magic_number), f"Magic #{d.magic_number}")
        if d.magic_number not in (None, 0)
        else ("Manual" if d.magic_number == 0 else "—"),
        "symbol": d.symbol,
        "side": "BUY" if d.deal_type == 0 else "SELL",
        "entry": {0: "IN", 1: "OUT", 2: "INOUT", 3: "OUT_BY"}.get(d.entry_type, "INOUT"),
        "entry_type": d.entry_type,
        "volume": d.volume,
        "price": d.price,
        "profit": d.profit,
        "profit_usd": report_usd(d.profit, currency, d.time_msc, getattr(d, "_statement_quote", None)),
        "commission": d.commission,
        "commission_usd": report_usd(d.commission, currency, d.time_msc, getattr(d, "_statement_quote", None)),
        "swap": d.swap,
        "swap_usd": report_usd(d.swap, currency, d.time_msc, getattr(d, "_statement_quote", None)),
        "fee": d.fee,
        "fee_usd": report_usd(d.fee, currency, d.time_msc, getattr(d, "_statement_quote", None)),
        "net_profit": d.net_profit,
        "net_profit_usd": report_usd(d.net_profit, currency, d.time_msc, getattr(d, "_statement_quote", None)),
        "comment": d.comment,
        "notes": d.notes or "",
        "tags": d.tags or [],
        "time_msc": d.time_msc,
        "timestamp": datetime.fromtimestamp(d.time_msc / 1000, tz=UTC).isoformat(),
    }


@router.get("/journal/deals")
async def list_journal_deals(
    account_id: str | None = None,
    symbol: str | None = None,
    magic_number: int | None = None,
    side: str | None = Query(default=None, pattern="^(BUY|SELL)$"),
    entry_type: int | None = None,
    q: str | None = None,
    from_date: str | None = Query(default=None, alias="from"),
    to_date: str | None = Query(default=None, alias="to"),
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    page: Page = Depends(),
) -> list[dict[str, Any]]:
    stmt = select(Deal).order_by(Deal.time_msc.desc())
    if account_id:
        stmt = stmt.where(Deal.account_id == account_id)
    if symbol:
        stmt = stmt.where(or_(Deal.symbol.ilike(f"%{symbol.strip()}%"), sql_symbol_match(Deal.symbol, symbol)))
    if magic_number is not None:
        stmt = stmt.where(Deal.magic_number == magic_number)
    if side:
        stmt = stmt.where(Deal.deal_type == (0 if side == "BUY" else 1))
    if entry_type is not None:
        stmt = stmt.where(Deal.entry_type == entry_type)
    from_msc = _parse_iso_to_msc(from_date)
    to_msc = _parse_iso_to_msc(to_date, end_of_day=True)
    if from_msc is not None:
        stmt = stmt.where(Deal.time_msc >= from_msc)
    if to_msc is not None:
        stmt = stmt.where(Deal.time_msc < to_msc)

    rows = (await db.execute(stmt)).scalars().all()
    if q and q.strip():
        ql = q.strip().lower()
        rows = [
            d
            for d in rows
            if ql in d.symbol.lower()
            or ql in (d.comment or "").lower()
            or ql in (d.notes or "").lower()
            or any(ql in str(t).lower() for t in (d.tags or []))
        ]

    acc_map = {a.id: a for a in (await db.execute(select(TradingAccount))).scalars().all()}
    robot_map = {(r.account_id, r.magic_number): r.name for r in (await db.execute(select(Robot))).scalars().all()}
    await attach_statement_quotes(db, rows, acc_map)
    return await enrich(db, page.apply([_serialize_deal(d, acc_map, robot_map) for d in rows]))


@router.get("/journal/deals/{deal_id}")
async def get_journal_deal(
    deal_id: str,
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    deal = await db.get(Deal, deal_id)
    if not deal:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Deal not found")
    acc_map = {a.id: a for a in (await db.execute(select(TradingAccount))).scalars().all()}
    robot_map = {(r.account_id, r.magic_number): r.name for r in (await db.execute(select(Robot))).scalars().all()}
    await attach_statement_quotes(db, [deal], acc_map)
    return (await enrich(db, [_serialize_deal(deal, acc_map, robot_map)]))[0]


@router.patch("/journal/deals/{deal_id}")
async def update_journal_deal(
    deal_id: str,
    body: DealUpdateRequest,
    request: Request,
    user: User = Depends(require_operator),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    deal = await db.get(Deal, deal_id)
    if not deal:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Deal not found")

    if body.notes is not None:
        deal.notes = body.notes.strip()
    if body.tags is not None:
        deal.tags = [str(t).strip() for t in body.tags if str(t).strip()][:20]

    await record_audit(
        db,
        action="journal.deal_annotated",
        user_id=user.id,
        resource_type="deal",
        resource_id=deal.id,
        ip_address=extract_client_ip(request),
        details={"tags": deal.tags},
    )
    await db.commit()
    acc_map = {a.id: a for a in (await db.execute(select(TradingAccount))).scalars().all()}
    robot_map = {(r.account_id, r.magic_number): r.name for r in (await db.execute(select(Robot))).scalars().all()}
    await attach_statement_quotes(db, [deal], acc_map)
    return (await enrich(db, [_serialize_deal(deal, acc_map, robot_map)]))[0]


@router.get("/journal/trades")
async def list_journal_round_trip_trades(
    period: str = Query(default="30D", pattern="^(TODAY|7D|30D|90D|YTD|ALL)$"),
    broker: str | None = Query(default=None),
    broker_id: str | None = Query(default=None),
    account_id: str | None = None,
    symbol: str | None = None,
    robot: str | None = None,
    side: str | None = Query(default=None, pattern="^(LONG|SHORT)$"),
    result: str | None = Query(default=None, pattern="^(WIN|LOSS)$"),
    tag: str | None = None,
    q: str | None = None,
    sort_by: str = Query(default="close_time_msc"),
    sort_dir: str = Query(default="desc", pattern="^(asc|desc|ASC|DESC)$"),
    from_date: str | None = Query(default=None, alias="from"),
    to_date: str | None = Query(default=None, alias="to"),
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Server-side Round-Trip Trade Journal (IN + OUT pairing by position_id, USC ÷ 100, zero ALLINT/balance ops)."""
    now = datetime.now(UTC)
    from_msc = _parse_iso_to_msc(from_date)
    to_msc = _parse_iso_to_msc(to_date, end_of_day=True)
    if from_msc is None:
        if period == "TODAY":
            from_msc = int(now.replace(hour=0, minute=0, second=0, microsecond=0).timestamp() * 1000)
        elif period == "7D":
            from_msc = int((now - timedelta(days=7)).timestamp() * 1000)
        elif period == "30D":
            from_msc = int((now - timedelta(days=30)).timestamp() * 1000)
        elif period == "90D":
            from_msc = int((now - timedelta(days=90)).timestamp() * 1000)
        elif period == "YTD":
            from_msc = int(now.replace(month=1, day=1, hour=0, minute=0, second=0, microsecond=0).timestamp() * 1000)

    acc_map = {a.id: a for a in (await db.execute(select(TradingAccount))).scalars().all()}
    broker_map = {b.id: b for b in (await db.execute(select(Broker))).scalars().all()}
    eff_broker = broker_id or broker

    stmt = select(Deal).where(Deal.deal_type.in_([0, 1])).order_by(Deal.time_msc.asc())
    if account_id:
        stmt = stmt.where(Deal.account_id == account_id)
    elif eff_broker:
        b_acc_ids = [a.id for a in acc_map.values() if a.profile_id == eff_broker]
        if not b_acc_ids:
            return {
                "summary": {
                    "total_trades": 0,
                    "net_pnl_usd": 0.0,
                    "win_rate_pct": 0.0,
                    "profit_factor": 0.0,
                    "avg_win_usd": 0.0,
                    "avg_loss_usd": 0.0,
                    "avg_duration_sec": 0,
                },
                "trades": [],
            }
        stmt = stmt.where(Deal.account_id.in_(b_acc_ids))
    if symbol and symbol.strip():
        stmt = stmt.where(or_(Deal.symbol.ilike(f"%{symbol.strip()}%"), sql_symbol_match(Deal.symbol, symbol.strip())))
    all_deals = (await db.execute(stmt)).scalars().all()
    await attach_statement_quotes(db, all_deals, acc_map)

    robot_map = {
        (r.account_id, r.magic_number): r.name
        for r in (await db.execute(select(Robot))).scalars().all()
        if not _is_bridge_robot_row(r)
    }

    # Group clean trading deals by (account_id, position_id)
    by_pos: dict[tuple[str, int], list[Deal]] = defaultdict(list)
    standalone_out: list[Deal] = []
    for d in all_deals:
        if _is_internal_transfer_deal(d):
            continue
        if d.position_id and d.position_id > 0:
            by_pos[(d.account_id, int(d.position_id))].append(d)
        elif d.entry_type in (1, 2, 3):
            standalone_out.append(d)

    def _build_trade(group: list[Deal]) -> dict[str, Any] | None:
        outs = [x for x in group if x.entry_type in (1, 2, 3)]
        if not outs:
            return None
        ins = [x for x in group if x.entry_type == 0]
        first_in = ins[0] if ins else outs[0]
        last_out = outs[-1]

        close_msc = last_out.time_msc
        if from_msc is not None and close_msc < from_msc:
            return None
        if to_msc is not None and close_msc >= to_msc:
            return None

        acc = acc_map.get(last_out.account_id)
        brk = broker_map.get(acc.profile_id) if acc else None
        if ins:
            trade_side = "LONG" if first_in.deal_type == 0 else "SHORT"
        else:
            trade_side = "SHORT" if last_out.deal_type == 0 else "LONG"

        gross_usd = total_usd(event_usd(x, acc_map, x.profit) for x in outs)
        comm_usd = total_usd(event_usd(x, acc_map, x.commission) for x in group)
        swap_usd = total_usd(event_usd(x, acc_map, x.swap) for x in group)
        fee_usd = total_usd(event_usd(x, acc_map, x.fee) for x in group)
        net_usd = total_usd(event_usd(x, acc_map, x.net_profit) for x in group)

        native_by_currency = {}
        for posting in group:
            code = posting.currency_snapshot or (acc.currency if acc else "")
            native_by_currency[code] = native_by_currency.get(code, 0.0) + posting.net_profit

        open_msc = first_in.time_msc if ins else None
        dur_sec = max(0, int((close_msc - open_msc) // 1000)) if open_msc is not None else None
        vol = round(sum(float(x.volume or 0.0) for x in outs), 4)

        raw_tags = [str(t) for t in (last_out.tags or [])]
        rating: int | None = None
        clean_tags: list[str] = []
        for t in raw_tags:
            if t.startswith("rating:"):
                with contextlib.suppress(ValueError):
                    rating = max(1, min(5, int(t.split(":", 1)[1])))
            else:
                clean_tags.append(t)

        magic = None if any(deal.magic_number is None for deal in group) else (
            last_out.magic_number or first_in.magic_number or 0
        )
        rob_name = (
            robot_map.get((last_out.account_id, magic), "Ручная" if magic == 0 else f"EA #{magic}")
            if magic is not None else "—"
        )
        broker_name = brk.name if brk else ""
        account_display = serialize_broker_badge(broker_name, acc.mt5_login if acc else "", acc.name if acc else "")

        return {
            "id": last_out.id,
            **({"mt5_deal_ticket": last_out.mt5_deal_ticket} if visible() else {}),
            "account_id": last_out.account_id,
            "account_name": acc.name if acc else last_out.account_id,
            "account_login": acc.mt5_login if acc else "",
            "broker_id": acc.profile_id if acc else "",
            "broker_name": broker_name,
            "account_display": account_display,
            "currency": last_out.currency_snapshot or (acc.currency if acc else ""),
            "native_net_by_currency": native_by_currency,
            "position_id": int(last_out.position_id or last_out.mt5_deal_ticket),
            "symbol": last_out.symbol,
            "side": trade_side,
            "open_time_utc": (datetime.fromtimestamp(open_msc / 1000, tz=UTC).isoformat()
                              if open_msc is not None else None),
            "close_time_utc": datetime.fromtimestamp(close_msc / 1000, tz=UTC).isoformat(),
            "close_time_msc": close_msc,
            "duration_sec": dur_sec,
            "volume_lots": vol,
            "entry_price": first_in.price if ins else None,
            "exit_price": last_out.price,
            "mae_usd": None,
            "mfe_usd": None,
            "r_multiple": 0.0,
            "gross_pnl_usd": gross_usd,
            "fee_usd": fee_usd,
            "commission_usd": comm_usd,
            "swap_usd": swap_usd,
            "commission_swap_usd": total_usd((comm_usd, swap_usd)),
            "net_pnl_usd": net_usd,
            "magic_number": magic,
            "robot_name": rob_name,
            "notes": last_out.notes or "",
            "tags": clean_tags,
            "rating": rating,
            "comment": last_out.comment or "",
        }

    trades: list[dict[str, Any]] = []
    for grp in by_pos.values():
        t = _build_trade(grp)
        if t is not None:
            trades.append(t)
    for d in standalone_out:
        t = _build_trade([d])
        if t is not None:
            trades.append(t)

    # Apply post-pairing filters
    if robot and robot != "ALL":
        if robot == "MANUAL":
            trades = [t for t in trades if t["magic_number"] == 0]
        elif robot.isdigit():
            m = int(robot)
            trades = [t for t in trades if t["magic_number"] == m]
    if side:
        trades = [t for t in trades if t["side"] == side]
    if result == "WIN":
        trades = [t for t in trades if t["net_pnl_usd"] is not None and t["net_pnl_usd"] > 0]
    elif result == "LOSS":
        trades = [t for t in trades if t["net_pnl_usd"] is not None and t["net_pnl_usd"] <= 0]
    if tag and tag.strip():
        tl = tag.strip().lower()
        trades = [t for t in trades if any(tl in x.lower() for x in t["tags"])]
    if q and q.strip():
        ql = q.strip().lower()
        trades = [
            t
            for t in trades
            if ql in t["symbol"].lower()
            or ql in t["robot_name"].lower()
            or ql in t["broker_name"].lower()
            or ql in t["account_display"].lower()
            or ql in t["notes"].lower()
            or ql in t["comment"].lower()
            or any(ql in x.lower() for x in t["tags"])
        ]

    # Compute R-Multiple relative to average loss (1R)
    loss_vals = [abs(t["net_pnl_usd"]) for t in trades if t["net_pnl_usd"] is not None and t["net_pnl_usd"] < 0]
    avg_r_unit = (sum(loss_vals) / len(loss_vals)) if loss_vals else None
    for t in trades:
        t["r_multiple"] = (round(t["net_pnl_usd"] / avg_r_unit, 2)
                           if t["net_pnl_usd"] is not None and avg_r_unit and avg_r_unit > 1e-6 else None)

    # Server-side sorting across all columns (ASC / DESC)
    reverse_sort = sort_dir.lower() == "desc"
    valid_sort_keys = {
        "close_time_msc",
        "open_time_utc",
        "account_display",
        "broker_name",
        "symbol",
        "side",
        "volume_lots",
        "entry_price",
        "exit_price",
        "duration_sec",
        "mae_usd",
        "mfe_usd",
        "r_multiple",
        "commission_swap_usd",
        "net_pnl_usd",
        "robot_name",
    }
    sk = sort_by if sort_by in valid_sort_keys else "close_time_msc"
    trades.sort(key=lambda x: (x.get(sk) is not None, x.get(sk)), reverse=reverse_sort)

    # Server-computed summary bar
    pnls = [t["net_pnl_usd"] for t in trades]
    wins = [p for p in pnls if p is not None and p > 0]
    losses = [p for p in pnls if p is not None and p < 0]
    gross_win = sum(wins)
    gross_loss = abs(sum(losses))
    pf = round(gross_win / gross_loss, 2) if gross_loss > 0 else (99.99 if gross_win > 0 else 0.0)
    wr = round((len(wins) / len(pnls)) * 100.0, 1) if pnls else 0.0
    avg_win = round(gross_win / len(wins), 2) if wins else 0.0
    avg_loss = round(gross_loss / len(losses), 2) if losses else 0.0
    durations = [t["duration_sec"] for t in trades if t["duration_sec"] is not None]
    avg_dur = int(sum(durations) / len(durations)) if durations else None

    # Per-symbol PnL breakdown (supports multi-asset accounts in Journal)
    sym_agg: dict[str, dict[str, Any]] = {}
    for t in trades:
        sym = str(t.get("symbol") or "UNKNOWN")
        bucket = sym_agg.get(sym)
        if bucket is None:
            bucket = {"symbol": sym, "trades": 0, "wins": 0, "losses": 0, "volume": 0.0, "net_pnl_usd": 0.0}
            sym_agg[sym] = bucket
        bucket["trades"] += 1
        bucket["volume"] += float(t["volume_lots"])
        pnl_v = t["net_pnl_usd"]
        if pnl_v is None:
            bucket["net_pnl_usd"] = None
            continue
        if pnl_v > 0:
            bucket["wins"] += 1
        elif pnl_v < 0:
            bucket["losses"] += 1
        if bucket["net_pnl_usd"] is not None:
            bucket["net_pnl_usd"] += pnl_v

    by_symbol_summary = [
        {
            "symbol": b["symbol"],
            "trades": b["trades"],
            "wins": b["wins"],
            "losses": b["losses"],
            "win_rate_pct": round((b["wins"] / b["trades"]) * 100.0, 1) if b["trades"] else 0.0,
            "volume": round(b["volume"], 2),
            "net_pnl_usd": round(b["net_pnl_usd"], 2) if b["net_pnl_usd"] is not None else None,
        }
        for b in sorted(sym_agg.values(),
                        key=lambda x: abs(x["net_pnl_usd"]) if x["net_pnl_usd"] is not None else -1, reverse=True)
    ]

    return {
        "summary": {
            "total_trades": len(trades),
            "net_pnl_usd": total_usd(pnls),
            "win_rate_pct": wr if None not in pnls else None,
            "profit_factor": pf if None not in pnls else None,
            "avg_win_usd": avg_win if None not in pnls else None,
            "avg_loss_usd": avg_loss if None not in pnls else None,
            "avg_duration_sec": avg_dur,
            "symbols_count": len(by_symbol_summary),
            "by_symbol": by_symbol_summary,
        },
        "trades": await enrich(db, trades[:500]),
    }


@router.get("/journal/positions")
async def list_journal_positions(
    account_id: str | None = None,
    symbol: str | None = None,
    magic_number: int | None = None,
    side: str | None = Query(default=None, pattern="^(BUY|SELL)$"),
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    page: Page = Depends(),
) -> list[dict[str, Any]]:
    stmt = select(OpenPositionLive).order_by(OpenPositionLive.updated_at.desc())
    if account_id:
        stmt = stmt.where(OpenPositionLive.account_id == account_id)
    if symbol:
        stmt = stmt.where(
            or_(OpenPositionLive.symbol.ilike(f"%{symbol.strip()}%"), sql_symbol_match(OpenPositionLive.symbol, symbol))
        )
    if magic_number is not None:
        stmt = stmt.where(OpenPositionLive.magic_number == magic_number)
    if side:
        stmt = stmt.where(OpenPositionLive.side == side)
    rows = (await db.execute(stmt)).scalars().all()
    acc_map = {a.id: a for a in (await db.execute(select(TradingAccount))).scalars().all()}
    return page.apply(
        [
            {
                "id": p.id,
                "account_id": p.account_id,
                "account_name": acc_map[p.account_id].name if p.account_id in acc_map else p.account_id,
                "currency": acc_map[p.account_id].currency if p.account_id in acc_map else "USD",
                "position_ticket": p.position_ticket,
                "magic_number": p.magic_number,
                "symbol": p.symbol,
                "side": p.side,
                "volume": p.volume,
                "open_price": p.open_price,
                "current_price": p.current_price,
                "sl": p.sl,
                "tp": p.tp,
                "swap": p.swap,
                "profit": p.profit,
                "profit_usd": round(p.profit_usd, 2),
                "mae_usd": round(p.mae_usd, 2),
                "mfe_usd": round(p.mfe_usd, 2),
                "open_time": p.open_time,
                "comment": p.comment,
                "updated_at": p.updated_at.isoformat(),
            }
            for p in rows
        ]
    )


# ---------------------------------------------------------------------------
# Treasury & Manual Balance Operations CRUD
# ---------------------------------------------------------------------------


class TreasuryOpCreate(BaseModel):
    account_id: str
    op_kind: str = Field(
        default="DEPOSIT",
        pattern="^(DEPOSIT|WITHDRAWAL|INTERNAL_TRANSFER|EXNESS_VAULT|REBATE)$",
    )
    amount: float
    comment: str = Field(default="", max_length=255)
    notes: str = Field(default="", max_length=2000)
    time_msc: int | None = None


class TreasuryOpUpdate(BaseModel):
    op_kind: str | None = Field(
        default=None,
        pattern="^(DEPOSIT|WITHDRAWAL|INTERNAL_TRANSFER|EXNESS_VAULT|REBATE)$",
    )
    amount: float | None = None
    comment: str | None = Field(default=None, max_length=255)
    notes: str | None = Field(default=None, max_length=2000)


async def treasury_values(db, rows):
    await enrich(db, rows)
    for row in rows:
        if row.get("currency") not in {"USD", "USC"}:
            quote = (row.get("ledger") or {}).get("historical_fx")
            row["amount_usd"] = report_usd(row["amount"], row["currency"], row["time_msc"], quote)
    return rows


def _serialize_treasury_op(o: BalanceOperation, acc_map: dict[str, TradingAccount]) -> dict[str, Any]:
    acc = acc_map.get(o.account_id) if o.account_id else None
    snap_name = getattr(o, "account_name_snapshot", "") or ""
    snap_login = getattr(o, "mt5_login_snapshot", "") or ""
    currency = o.currency_snapshot or (acc.currency if acc else "")
    return {
        "id": o.id,
        "account_id": o.account_id,
        "account_name": acc.name if acc else (f"{snap_name} (удалён)" if snap_name else "Удалённый счёт"),
        "account_login": acc.mt5_login if acc else snap_login,
        "currency": currency,
        "mt5_deal_ticket": o.mt5_deal_ticket,
        "op_kind": o.op_kind,
        "amount": o.amount,
        "amount_usd": report_usd(o.amount, o.currency_snapshot or (acc.currency if acc else ""), o.time_msc),
        "comment": o.comment,
        "is_manual": bool(o.is_manual),
        "notes": o.notes or "",
        "time_msc": o.time_msc,
        "timestamp": datetime.fromtimestamp(o.time_msc / 1000, tz=UTC).isoformat(),
    }


@router.get("/analytics/treasury")
async def get_treasury_report(
    broker: str | None = Query(default=None),
    broker_id: str | None = Query(default=None),
    account_id: str | None = None,
    env: str = Query(default="live", pattern="^(live|demo|all)$"),
    include_archived: bool = Query(default=True),
    sort: str = Query(default="timestamp", pattern="^(timestamp|amount_usd|effective_kind|account_name)$"),
    dir: str = Query(default="desc", pattern="^(asc|desc)$"),
    vault_target_usd: float = Query(default=500.0, gt=0),
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Treasury & Transfers Ledger — strict ALLINT / 60s pair exclusion, reconciliation & Net Invested cashflow."""
    eff_broker = broker_id or broker
    acc_stmt = select(TradingAccount)
    if not account_id:
        if not include_archived:
            acc_stmt = acc_stmt.where(TradingAccount.is_archived.is_(False))
        if env == "live":
            acc_stmt = acc_stmt.where(TradingAccount.is_demo.is_(False))
        elif env == "demo":
            acc_stmt = acc_stmt.where(TradingAccount.is_demo.is_(True))
    if eff_broker:
        acc_stmt = acc_stmt.where(TradingAccount.profile_id == eff_broker)
    if account_id:
        acc_stmt = acc_stmt.where(TradingAccount.id == account_id)
    accounts = (await db.execute(acc_stmt)).scalars().all()
    acc_map = {a.id: a for a in accounts}
    allowed_acc_ids = set(acc_map.keys())
    include_detached = not account_id and not eff_broker and env == "all"

    op_stmt = select(BalanceOperation).order_by(BalanceOperation.time_msc.desc())
    if account_id:
        op_stmt = op_stmt.where(BalanceOperation.account_id == account_id)
    elif eff_broker or env != "all":
        op_stmt = op_stmt.where(
            BalanceOperation.account_id.in_(allowed_acc_ids)
            if allowed_acc_ids
            else BalanceOperation.account_id == "__none__"
        )
    elif not include_detached and allowed_acc_ids:
        op_stmt = op_stmt.where(BalanceOperation.account_id.in_(allowed_acc_ids))
    ops = (await db.execute(op_stmt)).scalars().all()

    deal_stmt = select(Deal).where(Deal.entry_type.in_([1, 2, 3]), Deal.deal_type.in_([0, 1]))
    if account_id:
        deal_stmt = deal_stmt.where(Deal.account_id == account_id)
    elif eff_broker or env != "all":
        deal_stmt = deal_stmt.where(
            Deal.account_id.in_(allowed_acc_ids) if allowed_acc_ids else Deal.account_id == "__none__"
        )
    deals = [d for d in (await db.execute(deal_stmt)).scalars().all() if not _is_internal_transfer_deal(d)]

    # Also query MT5 balance deals (`DEAL_TYPE_BALANCE`, deal_type == 2) so deposits/withdrawals
    # synced via deal history are always aggregated even if not yet mirrored in balance_operations.
    bal_deal_stmt = select(Deal).where(Deal.deal_type == 2).order_by(Deal.time_msc.desc())
    if account_id:
        bal_deal_stmt = bal_deal_stmt.where(Deal.account_id == account_id)
    elif eff_broker or env != "all":
        bal_deal_stmt = bal_deal_stmt.where(
            Deal.account_id.in_(allowed_acc_ids) if allowed_acc_ids else Deal.account_id == "__none__"
        )
    balance_deals = (await db.execute(bal_deal_stmt)).scalars().all()

    # Build unified list of cashflow events (BalanceOperation + non-duplicate Deal deal_type=2)
    # so 60-second paired internal transfer detection works ACROSS both sources.
    seen_tickets: set[tuple[str | None, int]] = {
        (o.account_id, int(o.mt5_deal_ticket)) for o in ops if o.mt5_deal_ticket
    }
    extra_bal_deals: list[tuple[Deal, float, float]] = []
    for bd in balance_deals:
        if (bd.account_id, int(bd.mt5_deal_ticket or 0)) in seen_tickets:
            continue
        acc = acc_map.get(bd.account_id) if bd.account_id else None
        ccy = bd.currency_snapshot or (acc.currency if acc else "")
        raw_amt = float(bd.profit or 0.0) + float(bd.commission or 0.0) + float(bd.swap or 0.0) + float(bd.fee or 0.0)
        amt_usd = report_usd(raw_amt, ccy, bd.time_msc)
        if raw_amt == 0.0:
            continue
        extra_bal_deals.append((bd, raw_amt, amt_usd))

    _internal_keywords = ("allint", "internal", "transfer between", "transfer from", "transfer to", "int. transfer")

    def _effective_kind(o: BalanceOperation) -> str:
        if getattr(o, "kind_overridden", False) and o.op_kind:
            return o.op_kind
        if o.op_kind == "EXNESS_VAULT":
            return "EXNESS_VAULT"
        if o.op_kind == "INTERNAL_TRANSFER":
            return "INTERNAL_TRANSFER"
        c = (o.comment or "").lower()
        if any(k in c for k in _internal_keywords):
            return "INTERNAL_TRANSFER"
        if o.op_kind not in {"DEPOSIT", "WITHDRAWAL"}:
            return o.op_kind
        if o.amount > 0:
            return "DEPOSIT"
        if o.amount < 0:
            return "WITHDRAWAL"
        return o.op_kind

    classified_ops: list[dict[str, Any]] = []
    for o in ops:
        eff = _effective_kind(o)
        row = _serialize_treasury_op(o, acc_map)
        row["effective_kind"] = eff
        classified_ops.append(row)
    # Fold in MT5 DEAL_TYPE_BALANCE (deal_type == 2) deals not already mirrored in BalanceOperation
    for bd, raw_amt, amt_usd in extra_bal_deals:
        acc = acc_map.get(bd.account_id) if bd.account_id else None
        snap_name = getattr(bd, "account_name_snapshot", "") or ""
        snap_login = getattr(bd, "mt5_login_snapshot", "") or ""
        snap_ccy = bd.currency_snapshot or (acc.currency if acc else "")
        c_low = (bd.comment or "").lower()
        row_id = f"deal-{bd.id}"
        if _is_internal_transfer_deal(bd) or any(
            k in c_low for k in _internal_keywords
        ):
            eff = "INTERNAL_TRANSFER"
        elif raw_amt > 0:
            eff = "DEPOSIT"
        else:
            eff = "WITHDRAWAL"
        classified_ops.append(
            {
                "id": row_id,
                "account_id": bd.account_id,
                "account_name": acc.name if acc else (f"{snap_name} (удалён)" if snap_name else "Удалённый счёт"),
                "account_login": acc.mt5_login if acc else snap_login,
                "currency": snap_ccy,
                "mt5_deal_ticket": int(bd.mt5_deal_ticket or 0),
                "op_kind": eff,
                "effective_kind": eff,
                "amount_raw": round(raw_amt, 2),
                "amount": round(raw_amt, 2),
                "amount_usd": amt_usd,
                "comment": bd.comment or "MT5 Balance",
                "notes": bd.notes or "",
                "timestamp": datetime.fromtimestamp(bd.time_msc / 1000, tz=UTC).isoformat(),
                "time_msc": bd.time_msc,
                "is_manual": False,
                "source": "DEAL_TYPE_BALANCE",
            }
        )

    await treasury_values(db, classified_ops)
    buckets = defaultdict(list)
    monthly = defaultdict(lambda: {"deposits": [], "withdrawals": []})
    for operation in classified_ops:
        kind = operation["effective_kind"]
        value = operation["amount_usd"]
        if kind not in ("BONUS", "REBATE") and value is not None:
            value = abs(value)
        buckets[kind].append(value)
        if kind in ("DEPOSIT", "WITHDRAWAL"):
            month = operation["timestamp"][:7]
            monthly[month]["deposits" if kind == "DEPOSIT" else "withdrawals"].append(value)

    def total(values):
        values = list(values)
        return None if None in values else round(sum(values), 2)

    dep_list, wd_list = buckets["DEPOSIT"], buckets["WITHDRAWAL"]
    int_list, vault_list = buckets["INTERNAL_TRANSFER"], buckets["EXNESS_VAULT"]
    rebate_list = buckets["BONUS"] + buckets["REBATE"]
    rev = dir == "desc"
    if sort == "amount_usd":
        classified_ops.sort(key=lambda r: (r["amount_usd"] is not None, r["amount_usd"]), reverse=rev)
    elif sort == "effective_kind":
        classified_ops.sort(key=lambda r: str(r.get("effective_kind") or ""), reverse=rev)
    elif sort == "account_name":
        classified_ops.sort(key=lambda r: str(r.get("account_name") or ""), reverse=rev)
    else:
        classified_ops.sort(key=lambda r: str(r.get("timestamp") or ""), reverse=rev)

    active_accounts = [a for a in accounts if not getattr(a, "is_archived", False)]
    total_deposited, total_withdrawn = total(dep_list), total(wd_list)
    net_invested = total([total_deposited, -total_withdrawn]) if total_withdrawn is not None else None
    total_internal, total_vault, total_rebates = total(int_list), total(vault_list), total(rebate_list)
    working_capital = sum_accounts_usd(active_accounts, "last_equity")
    actual_balance_usd = sum_accounts_usd(active_accounts, "last_balance")
    await attach_statement_quotes(db, deals, acc_map)
    realized_profit = total(event_usd(d, acc_map, d.net_profit) for d in deals)
    expected_balance_usd = total([net_invested, realized_profit, total_rebates])
    discrepancy_usd = round(actual_balance_usd - expected_balance_usd, 2) if expected_balance_usd is not None else None
    profit_ready = (round(max(0.0, realized_profit - total_vault - total_withdrawn), 2)
                    if None not in (realized_profit, total_vault, total_withdrawn) else None)

    balance_reconciliation = {
        "net_deposits_usd": net_invested,
        "realized_trading_pnl_usd": realized_profit,
        "rebates_and_bonuses_usd": total_rebates,
        "expected_balance_usd": expected_balance_usd,
        "actual_balance_usd": actual_balance_usd,
        "discrepancy_usd": discrepancy_usd,
    }

    cashflow_series: list[dict[str, Any]] = []
    cum_net = 0.0
    for ym in sorted(monthly.keys()):
        dep = total(monthly[ym]["deposits"])
        wd = total(monthly[ym]["withdrawals"])
        net_flow = round(dep - wd, 2) if dep is not None and wd is not None else None
        cum_net = total([cum_net, net_flow])
        cashflow_series.append(
            {
                "month": ym,
                "deposits_usd": dep,
                "withdrawals_usd": wd,
                "net_flow_usd": net_flow,
                "net_invested_cum_usd": cum_net,
            }
        )

    return {
        "summary": {
            "working_capital_usd": working_capital,
            "net_invested_usd": net_invested,
            "total_deposited_usd": total_deposited,
            "deposits_count": len(dep_list),
            "total_withdrawn_usd": total_withdrawn,
            "withdrawals_count": len(wd_list),
            "total_internal_transfers_usd": total_internal,
            "internal_transfers_count": len(int_list),
            "total_vault_usd": total_vault,
            "total_rebates_usd": total_rebates,
            "realized_trading_profit_usd": realized_profit,
            "profit_ready_for_vault_usd": profit_ready,
            "vault_target_usd": vault_target_usd,
            "vault_target_reached": profit_ready >= vault_target_usd if profit_ready is not None else None,
            "actual_balance_usd": actual_balance_usd,
            "expected_balance_usd": expected_balance_usd,
            "balance_discrepancy_usd": discrepancy_usd,
        },
        **(
            {"ledger_flows": await portfolio_flows(db, allowed_acc_ids & await effective_accounts(db))}
            if visible() else {}
        ),
        "balance_reconciliation": balance_reconciliation,
        "cashflow_series": cashflow_series,
        "operations": classified_ops,
        "sort": sort,
        "dir": dir,
    }


@router.get("/treasury/operations")
async def list_treasury_operations(
    q: str | None = Query(default=None),
    account_id: str | None = None,
    op_kind: str | None = None,
    limit: int = Query(default=200, ge=1, le=500),
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    page: Page = Depends(),
) -> list[dict[str, Any]]:
    stmt = select(BalanceOperation).order_by(BalanceOperation.time_msc.desc())
    if not visible():
        stmt = stmt.limit(limit)
    if account_id:
        stmt = stmt.where(BalanceOperation.account_id == account_id)
    if op_kind:
        stmt = stmt.where(BalanceOperation.op_kind == op_kind.upper())
    if q and q.strip():
        pat = f"%{q.strip()}%"
        stmt = stmt.where(
            BalanceOperation.id.ilike(pat)
            | BalanceOperation.op_kind.ilike(pat)
            | BalanceOperation.comment.ilike(pat)
            | BalanceOperation.notes.ilike(pat)
        )
    ops = (await db.execute(stmt)).scalars().all()
    acc_map = {a.id: a for a in (await db.execute(select(TradingAccount))).scalars().all()}
    rows = [_serialize_treasury_op(o, acc_map) for o in ops]
    seen_tickets: set[tuple[str | None, int]] = {
        (o.account_id, int(o.mt5_deal_ticket)) for o in ops if o.mt5_deal_ticket
    }

    # Unify with MT5 DEAL_TYPE_BALANCE (deal_type == 2) not already in BalanceOperation
    bd_stmt = select(Deal).where(Deal.deal_type == 2).order_by(Deal.time_msc.desc()).limit(limit)
    if visible():
        bd_stmt = select(Deal).where(Deal.deal_type == 2, ~select(BalanceOperation.id).where(
            BalanceOperation.account_id == Deal.account_id, BalanceOperation.mt5_deal_ticket == Deal.mt5_deal_ticket
        ).exists())
    if account_id:
        bd_stmt = bd_stmt.where(Deal.account_id == account_id)
    for bd in (await db.execute(bd_stmt)).scalars().all():
        if (bd.account_id, int(bd.mt5_deal_ticket or 0)) in seen_tickets:
            continue
        acc = acc_map.get(bd.account_id) if bd.account_id else None
        ccy = bd.currency_snapshot or (acc.currency if acc else "")
        raw_amt = float(bd.profit or 0.0) + float(bd.commission or 0.0) + float(bd.swap or 0.0) + float(bd.fee or 0.0)
        amt_usd = report_usd(raw_amt, ccy, bd.time_msc)
        if raw_amt == 0.0:
            continue
        inferred_kind = (
            "INTERNAL_TRANSFER"
            if _is_internal_transfer_deal(bd)
            else ("DEPOSIT" if raw_amt > 0 else "WITHDRAWAL")
        )
        if op_kind and inferred_kind != op_kind.upper():
            continue
        if q and q.strip():
            ql = q.strip().lower()
            if (
                ql not in (bd.comment or "").lower()
                and ql not in (bd.notes or "").lower()
                and ql not in inferred_kind.lower()
            ):
                continue
        snap_name = getattr(bd, "account_name_snapshot", "") or ""
        snap_login = getattr(bd, "mt5_login_snapshot", "") or ""
        rows.append(
            {
                "id": f"deal-{bd.id}",
                "account_id": bd.account_id,
                "account_name": acc.name if acc else (f"{snap_name} (удалён)" if snap_name else "Удалённый счёт"),
                "account_login": acc.mt5_login if acc else snap_login,
                "currency": ccy,
                "mt5_deal_ticket": int(bd.mt5_deal_ticket or 0),
                "op_kind": inferred_kind,
                "amount": round(raw_amt, 2),
                "amount_usd": amt_usd,
                "comment": bd.comment or "MT5 Balance",
                "is_manual": False,
                "notes": bd.notes or "",
                "time_msc": bd.time_msc,
                "timestamp": datetime.fromtimestamp(bd.time_msc / 1000, tz=UTC).isoformat(),
                "source": "DEAL_TYPE_BALANCE",
            }
        )
    rows.sort(key=lambda r: int(r.get("time_msc") or 0), reverse=True)
    return await treasury_values(db, page.apply(rows if visible() else rows[:limit]))


@router.post("/treasury/operations", status_code=status.HTTP_201_CREATED)
async def create_treasury_operation(
    body: TreasuryOpCreate,
    request: Request,
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    account = await db.get(TradingAccount, body.account_id)
    if not account:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Account not found")

    now_msc = body.time_msc or int(time.time() * 1000)
    # Manual entries use a unique negative synthetic ticket so they never collide with MT5 tickets
    synthetic_ticket = -int(time.time_ns() // 1000)
    op = BalanceOperation(
        account_id=account.id,
        mt5_deal_ticket=synthetic_ticket,
        op_kind=body.op_kind,
        amount=body.amount,
        amount_usd=report_usd(body.amount, account.currency, now_msc),
        currency_snapshot=account.currency,
        comment=body.comment.strip(),
        is_manual=True,
        notes=body.notes.strip(),
        time_msc=now_msc,
    )
    db.add(op)
    await db.flush()
    if await capture_registered(db, account.id):
        await manual_revision(db, account, op, "create")
    await record_audit(
        db,
        action="treasury.operation_created",
        user_id=user.id,
        resource_type="balance_operation",
        resource_id=op.id,
        ip_address=extract_client_ip(request),
        details={"op_kind": op.op_kind, "amount_usd": op.amount_usd},
    )
    await db.commit()
    return _serialize_treasury_op(op, {account.id: account})


@router.get("/treasury/operations/{op_id}")
async def get_treasury_operation(
    op_id: str,
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    op = await db.get(BalanceOperation, op_id)
    synthetic_deal: Deal | None = None
    if not op and op_id.startswith("deal-"):
        synthetic_deal = await db.get(Deal, op_id[5:])
        if synthetic_deal is not None:
            op = (
                await db.execute(
                    select(BalanceOperation).where(
                        BalanceOperation.account_id == synthetic_deal.account_id,
                        BalanceOperation.mt5_deal_ticket == int(synthetic_deal.mt5_deal_ticket or 0),
                    )
                )
            ).scalar_one_or_none()
    if not op and synthetic_deal is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Treasury operation not found")

    target_account_id = op.account_id if op else synthetic_deal.account_id  # type: ignore[union-attr]
    target_time_msc = op.time_msc if op else int(synthetic_deal.time_msc or 0)  # type: ignore[union-attr]
    acc = await db.get(TradingAccount, target_account_id)
    acc_map = {acc.id: acc} if acc else {}

    if op is not None:
        payload = _serialize_treasury_op(op, acc_map)
    else:
        assert synthetic_deal is not None
        currency = synthetic_deal.currency_snapshot or (acc.currency if acc else "")
        raw_amt = (
            float(synthetic_deal.profit or 0.0)
            + float(synthetic_deal.commission or 0.0)
            + float(synthetic_deal.swap or 0.0)
            + float(synthetic_deal.fee or 0.0)
        )
        amt_usd = report_usd(raw_amt, currency, target_time_msc)
        eff = (
            "INTERNAL_TRANSFER"
            if _is_internal_transfer_deal(synthetic_deal)
            else ("DEPOSIT" if raw_amt >= 0 else "WITHDRAWAL")
        )
        payload = {
            "id": f"deal-{synthetic_deal.id}",
            "account_id": synthetic_deal.account_id,
            "account_name": acc.name if acc else synthetic_deal.account_id,
            "account_login": acc.mt5_login if acc else "",
            "currency": currency,
            "mt5_deal_ticket": int(synthetic_deal.mt5_deal_ticket or 0),
            "op_kind": eff,
            "effective_kind": eff,
            "amount": round(raw_amt, 2),
            "amount_usd": amt_usd,
            "comment": synthetic_deal.comment or "MT5 Balance",
            "notes": synthetic_deal.notes or "",
            "timestamp": datetime.fromtimestamp(target_time_msc / 1000, tz=UTC).isoformat(),
            "time_msc": target_time_msc,
            "is_manual": False,
        }
    await treasury_values(db, [payload])
    ledger = payload.get("ledger") or {}
    for field in ("balance_before_usd", "balance_after_usd"):
        value = ledger.get(field)
        payload[field] = float(value) if value is not None else None
    return payload


@router.patch("/treasury/operations/{op_id}")
async def update_treasury_operation(
    op_id: str,
    body: TreasuryOpUpdate,
    request: Request,
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    op = await db.get(BalanceOperation, op_id)
    if not op and op_id.startswith("deal-"):
        deal_id = op_id[5:]
        bd = await db.get(Deal, deal_id)
        if bd is not None:
            existing = (
                await db.execute(
                    select(BalanceOperation).where(
                        BalanceOperation.account_id == bd.account_id,
                        BalanceOperation.mt5_deal_ticket == int(bd.mt5_deal_ticket or 0),
                    )
                )
            ).scalar_one_or_none()
            if existing is not None:
                op = existing
            else:
                acc_ref = await db.get(TradingAccount, bd.account_id)
                currency = bd.currency_snapshot or (acc_ref.currency if acc_ref else "")
                raw_amt = (
                    float(bd.profit or 0.0)
                    + float(bd.commission or 0.0)
                    + float(bd.swap or 0.0)
                    + float(bd.fee or 0.0)
                )
                amt_usd = report_usd(raw_amt, currency, bd.time_msc)
                default_kind = "DEPOSIT" if raw_amt >= 0 else "WITHDRAWAL"
                op = BalanceOperation(
                    account_id=bd.account_id,
                    mt5_deal_ticket=int(bd.mt5_deal_ticket or 0),
                    op_kind=body.op_kind or default_kind,
                    currency_snapshot=currency,
                    amount=raw_amt,
                    amount_usd=amt_usd,
                    comment=(bd.comment or "MT5 Balance")[:255],
                    is_manual=False,
                    kind_overridden=body.op_kind is not None,
                    notes=bd.notes or "",
                    time_msc=int(bd.time_msc or 0),
                )
                db.add(op)
                await db.flush()
    if not op:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Treasury operation not found")
    if not op.is_manual and (body.amount is not None or body.comment is not None):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=(
                "Broker-synced transaction amount/comment cannot be edited; "
                "only op_kind reclassification and notes are allowed"
            ),
        )
    acc = await db.get(TradingAccount, op.account_id)

    if await capture_registered(db, op.account_id) and op.is_manual and acc:
        await manual_revision(db, acc, op, "before_edit")
    if body.op_kind is not None:
        op.op_kind = body.op_kind
        op.kind_overridden = True
    if body.amount is not None and op.is_manual:
        op.amount = body.amount
        op.amount_usd = report_usd(body.amount, op.currency_snapshot or (acc.currency if acc else ""), op.time_msc)
    if body.comment is not None and op.is_manual:
        op.comment = body.comment.strip()
    if body.notes is not None:
        op.notes = body.notes.strip()

    if await capture_registered(db, op.account_id) and op.is_manual and acc:
        await manual_revision(db, acc, op, "edit")
    await record_audit(
        db,
        action="treasury.operation_updated",
        user_id=user.id,
        resource_type="balance_operation",
        resource_id=op.id,
        ip_address=extract_client_ip(request),
        details={"op_kind": op.op_kind, "amount_usd": op.amount_usd, "kind_overridden": op.kind_overridden},
    )
    await db.commit()
    with contextlib.suppress(Exception):
        from app.core.ws_hub import ws_hub

        await ws_hub.broadcast("treasury_update", {"id": op.id, "op_kind": op.op_kind})
    return _serialize_treasury_op(op, {acc.id: acc} if acc else {})


@router.delete("/treasury/operations/{op_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_treasury_operation(
    op_id: str,
    request: Request,
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
) -> None:
    op = await db.get(BalanceOperation, op_id)
    if not op:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Treasury operation not found")
    if await capture_registered(db, op.account_id) and not op.is_manual:
        raise HTTPException(403, "Broker evidence is immutable")
    if await capture_registered(db, op.account_id) and op.is_manual:
        account = await db.get(TradingAccount, op.account_id)
        if not account:
            raise HTTPException(409, "Archived manual evidence requires review")
        await manual_revision(db, account, op, "void")
    await db.delete(op)
    await record_audit(
        db,
        action="treasury.operation_deleted",
        user_id=user.id,
        resource_type="balance_operation",
        resource_id=op_id,
        ip_address=extract_client_ip(request),
    )
    await db.commit()


# ---------------------------------------------------------------------------
# Statement Exports (CSV & real openpyxl XLSX — works with Bearer, cookie, or ?dl_token=)
# ---------------------------------------------------------------------------


@router.get("/analytics/statement.csv")
async def export_full_exness_statement_csv(
    account_id: str | None = None,
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> StreamingResponse:
    """Export full Excel-compatible Exness statement (UTF-8 BOM CSV)."""
    accounts = {a.id: a for a in (await db.execute(select(TradingAccount))).scalars().all()}
    stmt = select(Deal).order_by(Deal.time_msc.desc())
    if account_id:
        stmt = stmt.where(Deal.account_id == account_id)
    deals = (await db.execute(stmt)).scalars().all()

    buf = io.StringIO()
    buf.write("\ufeff")
    await attach_statement_quotes(db, deals, accounts)
    projection = await export_rows(db, deals)
    writer = csv.writer(buf)
    writer.writerow(
        [
            "Timestamp (UTC)",
            "Account",
            "Currency",
            "MT5 Deal Ticket",
            "Position ID",
            "MagicNumber",
            "Symbol",
            "Side",
            "Entry",
            "Volume",
            "Price",
            "Gross Profit (Native)",
            "Commission (USD)",
            "Swap (USD)",
            "Net Profit (USD)",
            "Comment",
            "Notes",
            "Native Commission", "Native Swap", "Native Fee", "Native Net",
            *(FIELDS if visible() else ()),
        ]
    )
    for d in deals:
        acc = accounts.get(d.account_id)
        currency = d.currency_snapshot or (acc.currency if acc else "")
        writer.writerow(
            [
                datetime.fromtimestamp(d.time_msc / 1000, tz=UTC).strftime("%Y-%m-%d %H:%M:%S"),
                safe_text(acc.name if acc else d.account_id),
                currency,
                str(d.mt5_deal_ticket) if projection else d.mt5_deal_ticket,
                str(d.position_id) if projection else d.position_id,
                str(d.magic_number) if projection else d.magic_number,
                safe_text(d.symbol),
                "BUY" if d.deal_type == 0 else "SELL",
                {0: "IN", 1: "OUT", 2: "INOUT", 3: "OUT_BY"}.get(d.entry_type, "INOUT"),
                d.volume,
                d.price,
                d.profit,
                report_usd(d.commission, currency, d.time_msc, getattr(d, "_statement_quote", None)),
                report_usd(d.swap, currency, d.time_msc, getattr(d, "_statement_quote", None)),
                report_usd(d.net_profit, currency, d.time_msc, getattr(d, "_statement_quote", None)),
                safe_text(d.comment),
                safe_text(d.notes or ""),
                d.commission, d.swap, d.fee, d.net_profit,
                *projection.get(d.id, ()),
            ]
        )

    export_accounts = {k: a for k, a in accounts.items() if not account_id or k == account_id}
    async for row in recovered_statement_rows(db, export_accounts, native_gross=True):
        writer.writerow(row)

    buf.seek(0)
    filename = f"exness_statement_{datetime.now(UTC).strftime('%Y%m%d')}.csv"
    return StreamingResponse(
        iter([buf.getvalue()]),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.get("/analytics/statement.xlsx")
async def export_full_exness_statement_xlsx(
    account_id: str | None = None,
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> StreamingResponse:
    """Export institutional multi-sheet Excel (.xlsx) workbook: Summary, Deals, Positions, Treasury."""
    all_accounts = (await db.execute(select(TradingAccount))).scalars().all()
    acc_map = {a.id: a for a in all_accounts}
    accounts = [a for a in all_accounts if a.id == account_id] if account_id else list(all_accounts)

    deal_stmt = select(Deal).order_by(Deal.time_msc.desc())
    pos_stmt = select(OpenPositionLive).order_by(OpenPositionLive.updated_at.desc())
    op_stmt = select(BalanceOperation).order_by(BalanceOperation.time_msc.desc())
    if account_id:
        deal_stmt = deal_stmt.where(Deal.account_id == account_id)
        pos_stmt = pos_stmt.where(OpenPositionLive.account_id == account_id)
        op_stmt = op_stmt.where(BalanceOperation.account_id == account_id)

    deals = (await db.execute(deal_stmt)).scalars().all()
    positions = (await db.execute(pos_stmt)).scalars().all()
    ops = (await db.execute(op_stmt)).scalars().all()

    await attach_statement_quotes(db, [*deals, *ops], acc_map)
    closed_deals = [d for d in deals if d.entry_type in (1, 2, 3)]
    stats = _compute_trade_stats(closed_deals, acc_map)

    projection = await export_rows(db, [*deals, *ops])
    wb = Workbook()
    header_font = Font(bold=True, color="FFFFFF")
    header_fill = PatternFill(start_color="EA580C", end_color="EA580C", fill_type="solid")

    def _style_headers(ws: Any) -> None:
        for cell in ws[1]:
            cell.font = header_font
            cell.fill = header_fill
            cell.alignment = Alignment(horizontal="center", vertical="center")

    # Sheet 1: Summary
    ws_sum = wb.active
    ws_sum.title = "Summary"
    ws_sum.append(["Metric", "Value"])
    _style_headers(ws_sum)
    total_bal = sum_accounts_usd(accounts, "last_balance")
    total_eq = sum_accounts_usd(accounts, "last_equity")
    total_fl = sum_accounts_usd(accounts, "last_floating_pnl")
    summary_rows = [
        ("Generated At (UTC)", datetime.now(UTC).strftime("%Y-%m-%d %H:%M:%S")),
        ("Accounts Included", len(accounts)),
        ("Total Balance (USD)", total_bal),
        ("Total Equity (USD)", total_eq),
        ("Floating PnL (USD)", total_fl),
        ("Closed Trades", stats["total_trades"]),
        ("Win Rate (%)", stats["win_rate_pct"]),
        ("Net Realized PnL (USD)", stats["net_pnl_usd"]),
        ("Gross Profit (USD)", stats["gross_profit_usd"]),
        ("Gross Loss (USD)", stats["gross_loss_usd"]),
        ("Total Commission (USD)", stats["total_commission_usd"]),
        ("Total Swap (USD)", stats["total_swap_usd"]),
        ("Profit Factor", stats["profit_factor"]),
        ("Max Drawdown (USD)", stats["max_drawdown_usd"]),
        ("Sharpe Ratio", stats["sharpe_ratio"]),
        ("Total Lots", stats["total_lots"]),
    ]
    for row in summary_rows:
        ws_sum.append(list(row))

    # Sheet 2: Deals
    ws_deals = wb.create_sheet("Deals")
    ws_deals.append(
        [
            "Timestamp (UTC)",
            "Account",
            "Currency",
            "Ticket",
            "Position ID",
            "Magic",
            "Symbol",
            "Side",
            "Entry",
            "Volume",
            "Price",
            "Profit (USD)",
            "Commission (USD)",
            "Swap (USD)",
            "Net PnL (USD)",
            "Comment",
            "Notes",
            "Native Commission", "Native Swap", "Native Fee", "Native Net",
            *(FIELDS if visible() else ()),
        ]
    )
    _style_headers(ws_deals)
    for d in deals:
        acc = acc_map.get(d.account_id)
        currency = d.currency_snapshot or (acc.currency if acc else "")
        ws_deals.append(
            [
                datetime.fromtimestamp(d.time_msc / 1000, tz=UTC).strftime("%Y-%m-%d %H:%M:%S"),
                safe_text(acc.name if acc else d.account_id),
                currency,
                str(d.mt5_deal_ticket) if projection else d.mt5_deal_ticket,
                str(d.position_id) if projection else d.position_id,
                str(d.magic_number) if projection else d.magic_number,
                safe_text(d.symbol),
                "BUY" if d.deal_type == 0 else "SELL",
                {0: "IN", 1: "OUT", 2: "INOUT", 3: "OUT_BY"}.get(d.entry_type, "INOUT"),
                d.volume,
                d.price,
                report_usd(d.profit, currency, d.time_msc, getattr(d, "_statement_quote", None)),
                report_usd(d.commission, currency, d.time_msc, getattr(d, "_statement_quote", None)),
                report_usd(d.swap, currency, d.time_msc, getattr(d, "_statement_quote", None)),
                report_usd(d.net_profit, currency, d.time_msc, getattr(d, "_statement_quote", None)),
                safe_text(d.comment),
                safe_text(d.notes or ""),
                d.commission, d.swap, d.fee, d.net_profit,
                *projection.get(d.id, ()),
            ]
        )

    async for row in recovered_statement_rows(db, {a.id: a for a in accounts}):
        ws_deals.append(row)

    # Sheet 3: Positions
    ws_pos = wb.create_sheet("Positions")
    ws_pos.append(
        [
            "Account",
            "Ticket",
            "Magic",
            "Symbol",
            "Side",
            "Volume",
            "Open Price",
            "Current Price",
            "SL",
            "TP",
            "Floating PnL (USD)",
            "MAE (USD)",
            "MFE (USD)",
        ]
    )
    _style_headers(ws_pos)
    for p in positions:
        acc = acc_map.get(p.account_id)
        ws_pos.append(
            [
                acc.name if acc else p.account_id,
                p.position_ticket,
                p.magic_number,
                p.symbol,
                p.side,
                p.volume,
                p.open_price,
                p.current_price,
                p.sl,
                p.tp,
                round(p.profit_usd, 2),
                round(p.mae_usd, 2),
                round(p.mfe_usd, 2),
            ]
        )

    # Sheet 4: Treasury
    ws_tr = wb.create_sheet("Treasury")
    ws_tr.append(
        [
            "Timestamp (UTC)",
            "Account",
            "Currency",
            "Kind",
            "Amount (Native)",
            "Amount (USD)",
            "Manual",
            "Comment",
            "Notes",
            *(FIELDS if visible() else ()),
        ]
    )
    _style_headers(ws_tr)
    for o in ops:
        acc = acc_map.get(o.account_id)
        ws_tr.append(
            [
                datetime.fromtimestamp(o.time_msc / 1000, tz=UTC).strftime("%Y-%m-%d %H:%M:%S"),
                safe_text(acc.name if acc else o.account_id),
                o.currency_snapshot or (acc.currency if acc else None),
                o.op_kind,
                o.amount,
                event_usd(o, acc_map, o.amount),
                "YES" if o.is_manual else "NO",
                safe_text(o.comment),
                safe_text(o.notes or ""),
                *projection.get(o.id, ()),
            ]
        )

    out = io.BytesIO()
    wb.save(out)
    out.seek(0)
    filename = f"exness_statement_{datetime.now(UTC).strftime('%Y%m%d')}.xlsx"
    return StreamingResponse(
        iter([out.getvalue()]),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


# ---------------------------------------------------------------------------
# Provider-Agnostic AI Portfolio & Risk Review (60s timeout, NO Markdown tables)
# ---------------------------------------------------------------------------


class AiReviewRequest(BaseModel):
    account_id: str | None = None
    symbol: str | None = None
    magic_number: int | None = None
    side: str | None = None
    days: int = Field(default=90, ge=1, le=3650)


def _strip_markdown_tables(text: str) -> str:
    """Strictly forbid Markdown pipe tables in AI Review output (Section 5.3)."""
    cleaned_lines: list[str] = []
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("|") and stripped.endswith("|"):
            # Drop separator rows like |---|---|
            if re.fullmatch(r"[\|\s:\-]+", stripped):
                continue
            cells = [c.strip() for c in stripped.strip("|").split("|") if c.strip()]
            if cells:
                cleaned_lines.append("- " + " — ".join(cells))
            continue
        cleaned_lines.append(line)
    return "\n".join(cleaned_lines).strip()


def _deterministic_fallback_review(slice_data: dict[str, Any]) -> str:
    m = slice_data.get("metrics") or {}
    trades = int(m.get("total_trades") or 0)
    wr = float(m.get("win_rate_pct") or 0.0)
    pf = float(m.get("profit_factor") or 0.0)
    net = float(m.get("net_pnl_usd") or 0.0)
    dd = float(m.get("max_drawdown_pct") or 0.0)
    var95 = float(m.get("daily_var_95_usd") or 0.0)
    best_syms = slice_data.get("top_symbols") or []
    worst_syms = slice_data.get("worst_symbols") or []

    s1 = [
        f"- Обработано {trades} закрытых сделок (без ALLINT, нормализация USC ÷ 100); итог: {net:+.2f} USD.",
        f"- Текущий Winrate составляет {wr:.1f}% при Profit Factor {pf:.2f}.",
    ]
    if best_syms:
        b = best_syms[0]
        s1.append(f"- Лучший вклад по тикеру {b['symbol']}: {b['net_pnl_usd']:+.2f} USD (WR {b['win_rate_pct']:.1f}%).")

    s2 = [
        f"- Максимальная просадка портфеля достигла {dd:.2f}%, дневной VaR (95%): {var95:+.2f} USD.",
    ]
    if worst_syms and float(worst_syms[0].get("net_pnl_usd") or 0) < 0:
        w = worst_syms[0]
        s2.append(
            f"- Основной источник просадки — {w['symbol']} ({w['net_pnl_usd']:+.2f} USD за {w['trades']} сделок)."
        )
    if pf < 1.1 and trades >= 5:
        s2.append("- Profit Factor ниже 1.10 указывает на слабый запас прочности по соотношению прибыль/риск.")

    s3 = [
        "- Ограничьте торговлю в наименее результативные часы UTC (см. график атрибуции по часам).",
        "- Зафиксируйте дневной стоп-лосс на уровне 1.5× от Daily VaR (95%) для защиты капитала.",
        "- Для детального LLM-анализа укажите API-ключ провайдера (OpenAI / Gemini / Anthropic) в настройках.",
    ]

    return (
        "### 1. Сильные стороны и рабочие паттерны\n"
        + "\n".join(s1)
        + "\n\n### 2. Уязвимости и аномалии риска\n"
        + "\n".join(s2)
        + "\n\n### 3. Конкретные рекомендации по параметрам\n"
        + "\n".join(s3)
    )


@router.post("/analytics/ai-review")
async def generate_analytics_ai_review(
    body: AiReviewRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Provider-agnostic AI Risk & Performance Review (60s timeout, compact JSON slice, zero Markdown tables)."""
    import json


    settings = get_settings()
    overview = await get_analytics_overview(
        account_id=body.account_id,
        symbol=body.symbol,
        magic_number=body.magic_number,
        side=body.side,
        days=body.days,
        from_date=None,
        to_date=None,
        _=user,
        db=db,
    )

    m = overview["metrics"]
    by_sym = overview.get("by_symbol") or []
    by_rob = overview.get("by_robot") or []
    hourly = [h for h in (overview.get("hourly_pnl") or []) if h.get("trades", 0) > 0]
    worst_hours = sorted(hourly, key=lambda x: x["net_pnl_usd"])[:3]
    best_hours = sorted(hourly, key=lambda x: x["net_pnl_usd"], reverse=True)[:3]

    compact_slice = {
        "period_days": body.days,
        "portfolio": overview["portfolio"],
        "metrics": {
            "total_trades": m.get("total_trades"),
            "net_pnl_usd": m.get("net_pnl_usd"),
            "twr_pct": m.get("twr_pct"),
            "win_rate_pct": m.get("win_rate_pct"),
            "profit_factor": m.get("profit_factor"),
            "expectancy_usd": m.get("expectancy_usd"),
            "sharpe_ratio": m.get("sharpe_ratio"),
            "sortino_ratio": m.get("sortino_ratio"),
            "calmar_ratio": m.get("calmar_ratio"),
            "recovery_factor": m.get("recovery_factor"),
            "max_drawdown_pct": m.get("max_drawdown_pct"),
            "max_drawdown_usd": m.get("max_drawdown_usd"),
            "daily_var_95_usd": m.get("daily_var_95_usd"),
            "max_consecutive_wins": m.get("max_consecutive_wins"),
            "max_consecutive_losses": m.get("max_consecutive_losses"),
        },
        "top_symbols": [
            {
                "symbol": s["symbol"],
                "net_pnl_usd": s["net_pnl_usd"],
                "win_rate_pct": s["win_rate_pct"],
                "trades": s["total_trades"],
            }
            for s in by_sym[:5]
        ],
        "worst_symbols": [
            {
                "symbol": s["symbol"],
                "net_pnl_usd": s["net_pnl_usd"],
                "win_rate_pct": s["win_rate_pct"],
                "trades": s["total_trades"],
            }
            for s in sorted(by_sym, key=lambda x: x["net_pnl_usd"])[:3]
        ],
        "robots_summary": [
            {
                "name": r["robot_name"],
                "net_pnl_usd": r["net_pnl_usd"],
                "win_rate_pct": r["win_rate_pct"],
                "trades": r["total_trades"],
            }
            for r in by_rob[:6]
        ],
        "best_hours_utc": [{"hour": h["hour"], "net_pnl_usd": h["net_pnl_usd"]} for h in best_hours],
        "worst_hours_utc": [{"hour": h["hour"], "net_pnl_usd": h["net_pnl_usd"]} for h in worst_hours],
    }

    system_prompt = (
        "Ты — институциональный риск-аналитик торгового терминала. "
        "Дай краткий и конкретный разбор портфеля на русском языке строго по данным JSON. "
        "ФОРМАТ ВЫВОДА (СТРОГО): ровно 3 раздела с заголовками:\n"
        "### 1. Сильные стороны и рабочие паттерны\n"
        "### 2. Уязвимости и аномалии риска\n"
        "### 3. Конкретные рекомендации по параметрам\n"
        "Используй ТОЛЬКО краткий текст и маркированные списки (- ...). "
        "КАТЕГОРИЧЕСКИ ЗАПРЕЩЕНЫ Markdown-таблицы (никаких символов |)."
    )
    user_prompt = f"Срез метрик портфеля (JSON):\n{json.dumps(compact_slice, ensure_ascii=False)}"

    text_out: str | None = None
    provider_used = "deterministic-risk-engine"

    # 1. OpenAI-compatible provider (OpenAI / Anthropic proxy / Local LLM) — 60s timeout
    if settings.llm_api_key and settings.llm_base_url:
        try:
            url = settings.llm_base_url.rstrip("/")
            if not url.endswith("/chat/completions"):
                url = f"{url}/chat/completions"
            async with httpx.AsyncClient(timeout=60.0) as http:
                resp = await http.post(
                    url,
                    headers={"Authorization": f"Bearer {settings.llm_api_key}"},
                    json={
                        "model": settings.llm_model or "gpt-4o-mini",
                        "messages": [
                            {"role": "system", "content": system_prompt},
                            {"role": "user", "content": user_prompt},
                        ],
                        "temperature": 0.25,
                    },
                )
                if resp.status_code == 200:
                    choices = (resp.json() or {}).get("choices") or []
                    if choices:
                        text_out = str((choices[0].get("message") or {}).get("content") or "").strip()
                        provider_used = settings.llm_model or "openai-compatible"
        except Exception:  # noqa: BLE001
            text_out = None

    # 2. Gemini API fallback — 60s timeout
    if not text_out and settings.google_ai_api_key:
        model_name = (settings.google_ai_default_model or "gemini-2.5-flash").strip()
        try:
            g_url = (
                f"https://generativelanguage.googleapis.com/v1beta/models/"
                f"{model_name}:generateContent?key={settings.google_ai_api_key}"
            )
            async with httpx.AsyncClient(timeout=60.0) as http:
                resp = await http.post(
                    g_url,
                    json={
                        "system_instruction": {"parts": [{"text": system_prompt}]},
                        "contents": [{"role": "user", "parts": [{"text": user_prompt}]}],
                        "generationConfig": {"temperature": 0.25},
                    },
                )
                if resp.status_code == 200:
                    cands = (resp.json() or {}).get("candidates") or []
                    if cands:
                        parts = ((cands[0].get("content") or {}).get("parts")) or []
                        text_out = "\n".join(str(p.get("text") or "") for p in parts).strip()
                        provider_used = model_name
        except Exception:  # noqa: BLE001
            text_out = None

    if not text_out:
        text_out = _deterministic_fallback_review(compact_slice)

    return {
        "provider": provider_used,
        "generated_at_utc": datetime.now(UTC).isoformat(),
        "review": _strip_markdown_tables(text_out),
    }


# ---------------------------------------------------------------------------
# Custom 12-Column Dashboard Widget Layouts (fix-chunk-1 §6.3)
# ---------------------------------------------------------------------------

CURRENT_DASHBOARD_GRID_VERSION = 4

DEFAULT_DASHBOARD_WIDGETS: list[dict[str, Any]] = [
    # Row A (12): Core Portfolio KPI Strip
    {"instance_id": "w_kpi_strip", "widget_type": "kpi_strip", "x": 0, "y": 0, "w": 12, "h": 2, "config": {}},
    # Row B (8 + 4): Equity Curve + Accounts Pulse
    {
        "instance_id": "w_equity",
        "widget_type": "equity_curve",
        "x": 0,
        "y": 2,
        "w": 8,
        "h": 6,
        "config": {"period": "30d"},
    },
    {"instance_id": "w_accounts", "widget_type": "accounts_pulse", "x": 8, "y": 2, "w": 4, "h": 6, "config": {}},
    # Row C (4 + 4 + 4): Net Worth + Daily DD Guard, Open Risk Guard, Robots & Bridges Live HUD
    {"instance_id": "w_net_worth_dd", "widget_type": "net_worth_dd", "x": 0, "y": 8, "w": 4, "h": 4, "config": {}},
    {"instance_id": "w_open_risk", "widget_type": "open_risk_guard", "x": 4, "y": 8, "w": 4, "h": 4, "config": {}},
    {"instance_id": "w_robots", "widget_type": "robots_pulse", "x": 8, "y": 8, "w": 4, "h": 4, "config": {}},
    # Row D (6 + 6): Trading Sessions Timeline + Market Sector Heatmap
    {"instance_id": "w_sessions", "widget_type": "sessions_timeline", "x": 0, "y": 12, "w": 6, "h": 5, "config": {}},
    {
        "instance_id": "w_treemap",
        "widget_type": "market_treemap",
        "x": 6,
        "y": 12,
        "w": 6,
        "h": 5,
        "config": {"segment": "us"},
    },
    # Row E (4 + 4 + 4): Macro Events Top-3 + Breaking News + Active Alerts
    {"instance_id": "w_macro_events", "widget_type": "macro_events", "x": 0, "y": 17, "w": 4, "h": 5, "config": {}},
    {"instance_id": "w_news", "widget_type": "breaking_news", "x": 4, "y": 17, "w": 4, "h": 5, "config": {}},
    {"instance_id": "w_alerts", "widget_type": "active_alerts", "x": 8, "y": 17, "w": 4, "h": 5, "config": {}},
    # Row F (12): Compact MT5 & Docker Infrastructure Health Strip
    {"instance_id": "w_mt5_health", "widget_type": "mt5_health", "x": 0, "y": 22, "w": 12, "h": 3, "config": {}},
]


class DashboardLayoutCreate(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    layout_json: list[dict[str, Any]] = Field(default_factory=list, max_length=30)
    is_active: bool = True


class DashboardLayoutPatch(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    layout_json: list[dict[str, Any]] | None = Field(default=None, max_length=30)


def _serialize_layout(row: UserDashboardLayout) -> dict[str, Any]:
    return {
        "id": row.id,
        "name": row.name,
        "is_default": row.is_default,
        "is_active": row.is_active,
        "grid_version": row.grid_version,
        "layout_json": row.layout_json or [],
        "updated_at": row.updated_at.isoformat() if row.updated_at else None,
    }


@router.get("/dashboard/layouts")
async def list_dashboard_layouts(
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    rows = (
        (
            await db.execute(
                select(UserDashboardLayout)
                .where(UserDashboardLayout.user_id == current_user.id)
                .order_by(UserDashboardLayout.is_default.desc(), UserDashboardLayout.updated_at.desc())
            )
        )
        .scalars()
        .all()
    )
    if not rows:
        default_row = UserDashboardLayout(
            user_id=current_user.id,
            name="Основной",
            is_default=True,
            is_active=True,
            grid_version=CURRENT_DASHBOARD_GRID_VERSION,
            layout_json=DEFAULT_DASHBOARD_WIDGETS,
        )
        db.add(default_row)
        await db.commit()
        await db.refresh(default_row)
        rows = [default_row]
    else:
        upgraded = False
        for r in rows:
            if r.is_default and (r.grid_version or 1) < CURRENT_DASHBOARD_GRID_VERSION:
                r.layout_json = DEFAULT_DASHBOARD_WIDGETS
                r.grid_version = CURRENT_DASHBOARD_GRID_VERSION
                r.updated_at = datetime.now(UTC)
                upgraded = True
        if upgraded:
            await db.commit()
            for r in rows:
                await db.refresh(r)
    return {"items": [_serialize_layout(r) for r in rows]}


@router.post("/dashboard/layouts", status_code=status.HTTP_201_CREATED)
async def create_dashboard_layout(
    body: DashboardLayoutCreate,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    if body.is_active:
        existing = (
            (await db.execute(select(UserDashboardLayout).where(UserDashboardLayout.user_id == current_user.id)))
            .scalars()
            .all()
        )
        for r in existing:
            r.is_active = False

    row = UserDashboardLayout(
        user_id=current_user.id,
        name=body.name.strip(),
        is_default=False,
        is_active=body.is_active,
        grid_version=1,
        layout_json=body.layout_json[:16],
    )
    db.add(row)
    await db.commit()
    await db.refresh(row)
    serialized = _serialize_layout(row)
    await ws_hub.broadcast_entity_changed("dashboard_layout", "created", serialized)
    return serialized


@router.patch("/dashboard/layouts/{layout_id}")
async def update_dashboard_layout(
    layout_id: str,
    body: DashboardLayoutPatch,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    row = await db.get(UserDashboardLayout, layout_id)
    if not row or row.user_id != current_user.id:
        raise HTTPException(status_code=404, detail="Раскладка не найдена")
    if body.name is not None:
        row.name = body.name.strip()
    if body.layout_json is not None:
        row.layout_json = body.layout_json[:16]
    row.updated_at = datetime.now(UTC)
    await db.commit()
    await db.refresh(row)
    serialized = _serialize_layout(row)
    await ws_hub.broadcast_entity_changed("dashboard_layout", "updated", serialized)
    return serialized


@router.delete("/dashboard/layouts/{layout_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_dashboard_layout(
    layout_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> None:
    row = await db.get(UserDashboardLayout, layout_id)
    if not row or row.user_id != current_user.id:
        raise HTTPException(status_code=404, detail="Раскладка не найдена")
    if row.is_default:
        raise HTTPException(status_code=400, detail="Нельзя удалить базовую раскладку")
    await db.delete(row)
    await db.commit()
    await ws_hub.broadcast_entity_changed("dashboard_layout", "deleted", {"id": layout_id})


@router.post("/dashboard/layouts/{layout_id}/activate")
async def activate_dashboard_layout(
    layout_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    rows = (
        (await db.execute(select(UserDashboardLayout).where(UserDashboardLayout.user_id == current_user.id)))
        .scalars()
        .all()
    )
    target: UserDashboardLayout | None = None
    for r in rows:
        is_target = r.id == layout_id
        r.is_active = is_target
        if is_target:
            target = r
    if target is None:
        raise HTTPException(status_code=404, detail="Раскладка не найдена")
    await db.commit()
    await db.refresh(target)
    serialized = _serialize_layout(target)
    await ws_hub.broadcast_entity_changed("dashboard_layout", "activated", serialized)
    return serialized


@router.post("/dashboard/layouts/reset-default")
async def reset_default_dashboard_layout(
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    rows = (
        (await db.execute(select(UserDashboardLayout).where(UserDashboardLayout.user_id == current_user.id)))
        .scalars()
        .all()
    )
    default_row: UserDashboardLayout | None = None
    for r in rows:
        if r.is_default:
            default_row = r
            r.layout_json = DEFAULT_DASHBOARD_WIDGETS
            r.grid_version = CURRENT_DASHBOARD_GRID_VERSION
            r.is_active = True
            r.updated_at = datetime.now(UTC)
        else:
            r.is_active = False
    if default_row is None:
        default_row = UserDashboardLayout(
            user_id=current_user.id,
            name="Основной",
            is_default=True,
            is_active=True,
            grid_version=CURRENT_DASHBOARD_GRID_VERSION,
            layout_json=DEFAULT_DASHBOARD_WIDGETS,
        )
        db.add(default_row)
    await db.commit()
    await db.refresh(default_row)
    serialized = _serialize_layout(default_row)
    await ws_hub.broadcast_entity_changed("dashboard_layout", "reset", serialized)
    return serialized
