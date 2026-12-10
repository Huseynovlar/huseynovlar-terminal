"""FastAPI router for MT5 Quant Lab (v2.2-1) — strictly read-only relative to trading."""

from __future__ import annotations

from collections import defaultdict
from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import get_db
from app.core.deps import get_current_user, require_operator
from app.core.market_ws_hub import market_ws_hub
from app.core.symbols import canonical_asset_code
from app.db.models import Deal, OpenPositionLive, Robot, RobotRejection, TradingAccount, User
from app.modules.balance_ledger.domain import deal_usd, total_usd
from app.modules.balance_ledger.router import attach_statement_quotes
from app.modules.quant_lab.service import (
    compute_competing_risks_sl_tp,
    compute_executable_liquidity_profile,
    compute_filter_price_table,
    compute_stop_out_stress,
    evaluate_shadow_outcome_from_ticks,
    load_exness_ticks,
    parse_exness_tick_bytes,
    parse_strategy_tester_rejections,
    save_exness_ticks,
)

router = APIRouter(prefix="/quant-lab", tags=["quant-lab"])


class ImportRejectionsLogRequest(BaseModel):
    account_id: str | None = None
    magic_number: int = 0
    symbol: str = "XAUUSD"
    log_text: str = Field(min_length=1, max_length=2_000_000)


class PlannedOrderSim(BaseModel):
    symbol: str = Field(default="XAUUSD", min_length=1, max_length=32)
    side: str = Field(default="BUY", pattern="^(BUY|SELL|buy|sell)$")
    lots: float = Field(default=0.0, ge=0.0, le=1000.0)
    entry_price: float | None = Field(default=None, gt=0.0)


class StopOutStressRequest(BaseModel):
    account_id: str | None = None
    stop_out_level_pct: float = Field(default=0.0, ge=0.0, le=100.0)
    planned_order: PlannedOrderSim | None = None


def _collect_symbol_ticks(symbol: str) -> list[dict[str, Any]]:
    """Merge persisted Exness Bid/Ask archive ticks with live MT5 feeder ring buffer (read-only)."""
    canon = canonical_asset_code(symbol) or symbol.strip().upper()
    archived = load_exness_ticks(canon)
    live = market_ws_hub.get_mt5_live_recent_ticks(canon, limit=500)
    if not live:
        live = [
            t
            for t in market_ws_hub.get_recent_ticks(canon, limit=500)
            if t.get("bid") and t.get("ask") and float(t["ask"]) >= float(t["bid"]) > 0
        ]
    merged: dict[int, dict[str, Any]] = {}
    for t in archived:
        merged[int(t["ts_ms"])] = t
    for t in live:
        ts_ms = int(t.get("ts_ms") or t.get("source_time_ms_raw") or 0)
        if ts_ms > 0 and t.get("bid") and t.get("ask"):
            merged[ts_ms] = {
                "ts_ms": ts_ms,
                "bid": float(t["bid"]),
                "ask": float(t["ask"]),
                "mid": (float(t["bid"]) + float(t["ask"])) * 0.5,
                "spread": float(t["ask"]) - float(t["bid"]),
                "source": str(t.get("source") or "mt5_live"),
                "symbol": canon,
            }
    return [merged[k] for k in sorted(merged.keys())]


# ---------------------------------------------------------------------------
# Section 1 (Card #13): E1 Filter Rejections & Price of Each Filter
# ---------------------------------------------------------------------------


@router.get("/rejections")
async def get_robot_rejections(
    account_id: str | None = Query(default=None),
    magic_number: int | None = Query(default=None),
    symbol: str | None = Query(default=None),
    reason: str | None = Query(default=None),
    days: int = Query(default=30, ge=1, le=365),
    limit: int = Query(default=200, ge=1, le=1000),
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Return E1 filter rejection journal + server-computed 'Price of Each Filter' table."""
    cutoff_ms = int((datetime.now(UTC) - timedelta(days=days)).timestamp() * 1000)
    stmt = (
        select(RobotRejection)
        .where(RobotRejection.timestamp_utc_ms >= cutoff_ms)
        .order_by(RobotRejection.timestamp_utc_ms.desc())
        .limit(min(2000, max(limit, 500)))
    )
    if account_id:
        stmt = stmt.where(RobotRejection.account_id == account_id)
    if magic_number is not None:
        stmt = stmt.where(RobotRejection.magic_number == magic_number)
    if symbol:
        canon_sym = canonical_asset_code(symbol) or symbol.strip().upper()
        stmt = stmt.where(RobotRejection.symbol == canon_sym)

    rows = (await db.execute(stmt)).scalars().all()

    # Load account & robot name lookup maps for human-readable display
    accts = (await db.execute(select(TradingAccount))).scalars().all()
    acct_map = {a.id: a.name for a in accts}
    robots = (await db.execute(select(Robot))).scalars().all()
    robot_map = {(r.account_id, r.magic_number): r.name for r in robots}

    serialized: list[dict[str, Any]] = []
    for r in rows:
        reasons_list = list(r.reason_mask or [])
        if reason and reason not in reasons_list:
            continue
        serialized.append(
            {
                "id": r.id,
                "account_id": r.account_id,
                "account_name": acct_map.get(r.account_id, "MT5 Счёт"),
                "magic_number": r.magic_number,
                "robot_name": robot_map.get((r.account_id, r.magic_number), f"EA #{r.magic_number}"),
                "symbol": r.symbol,
                "timestamp_utc_ms": r.timestamp_utc_ms,
                "side": r.side,
                "entry_price": r.entry_price,
                "reason_mask": reasons_list,
                "is_solo": len(reasons_list) == 1,
                "features_json": dict(r.features_json or {}),
                "shadow_outcome_r": r.shadow_outcome_r,
                "shadow_mfe_r": r.shadow_mfe_r,
                "shadow_mae_r": r.shadow_mae_r,
                "shadow_status": r.shadow_status,
                "source": r.source,
            }
        )

    analytics = compute_filter_price_table(serialized)
    return {
        "summary": analytics["summary"],
        "filters": analytics["filters"],
        "combos": analytics["combos"],
        "items": serialized[:limit],
        "total_matched": len(serialized),
    }


@router.post("/rejections/import-log")
async def import_rejections_log(
    body: ImportRejectionsLogRequest,
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(require_operator),
) -> dict[str, Any]:
    """Import candidate filter rejections from MT5 Strategy Tester / EA log and evaluate shadow R on real ticks."""
    target_account_id = body.account_id
    if not target_account_id:
        first_acct = (
            await db.execute(
                select(TradingAccount)
                .where(TradingAccount.is_archived.is_(False))
                .order_by(TradingAccount.is_demo.asc(), TradingAccount.created_at.asc())
                .limit(1)
            )
        ).scalar_one_or_none()
        if not first_acct:
            raise HTTPException(status_code=400, detail="Нет активного торгового счёта для привязки журнала отказов")
        target_account_id = first_acct.id

    parsed = parse_strategy_tester_rejections(
        body.log_text,
        account_id=target_account_id,
        default_magic=body.magic_number,
        default_symbol=body.symbol,
    )
    if not parsed:
        raise HTTPException(
            status_code=422,
            detail="Не удалось распознать строки отказов (ожидается JSON/JSONL или лог с REJECT/FILTER)",
        )

    ticks_cache: dict[str, list[dict[str, Any]]] = {}
    dialect = db.bind.dialect.name if db.bind is not None else "postgresql"
    inserted = 0
    evaluated = 0

    for item in parsed[:2000]:
        sym = item["symbol"]
        if item["shadow_outcome_r"] is None:
            if sym not in ticks_cache:
                ticks_cache[sym] = _collect_symbol_ticks(sym)
            sh_r, sh_mfe, sh_mae, sh_status = evaluate_shadow_outcome_from_ticks(
                side=item["side"],
                timestamp_utc_ms=item["timestamp_utc_ms"],
                entry_price=item["entry_price"],
                features=item["features_json"],
                ticks=ticks_cache[sym],
            )
            item["shadow_outcome_r"] = sh_r
            item["shadow_mfe_r"] = sh_mfe
            item["shadow_mae_r"] = sh_mae
            item["shadow_status"] = sh_status
        if item["shadow_status"] == "EVALUATED_TICKS":
            evaluated += 1

        values = {
            "account_id": item["account_id"],
            "magic_number": item["magic_number"],
            "symbol": item["symbol"],
            "timestamp_utc_ms": item["timestamp_utc_ms"],
            "side": item["side"],
            "entry_price": item["entry_price"],
            "reason_mask": item["reason_mask"],
            "features_json": item["features_json"],
            "shadow_outcome_r": item["shadow_outcome_r"],
            "shadow_mfe_r": item["shadow_mfe_r"],
            "shadow_mae_r": item["shadow_mae_r"],
            "shadow_status": item["shadow_status"],
            "source": item["source"],
        }
        if dialect == "postgresql":
            stmt = (
                pg_insert(RobotRejection)
                .values(**values)
                .on_conflict_do_nothing(constraint="uq_robot_rejection_identity")
            )
        else:
            stmt = sqlite_insert(RobotRejection).values(**values).prefix_or_ignore()
        res = await db.execute(stmt)
        if res.rowcount:
            inserted += int(res.rowcount)

    await db.commit()
    return {
        "parsed": len(parsed),
        "inserted": inserted,
        "evaluated_on_ticks": evaluated,
        "account_id": target_account_id,
    }


# ---------------------------------------------------------------------------
# Section 2 (Card #04): Account-Wide Stop Out Boundary & Stress Test
# ---------------------------------------------------------------------------


@router.post("/stop-out-stress")
async def run_stop_out_stress(
    body: StopOutStressRequest,
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Run joint margin / Stop Out stress test across all open positions (+ optional planned order)."""
    accounts = (
        (
            await db.execute(
                select(TradingAccount)
                .where(TradingAccount.is_archived.is_(False))
                .order_by(TradingAccount.is_demo.asc(), TradingAccount.last_equity.desc())
            )
        )
        .scalars()
        .all()
    )
    if not accounts:
        raise HTTPException(status_code=404, detail="Нет активных торговых счетов")

    selected: TradingAccount | None = None
    if body.account_id:
        selected = next((a for a in accounts if a.id == body.account_id), None)
        if selected is None:
            raise HTTPException(status_code=404, detail="Торговый счёт не найден")
    else:
        selected = accounts[0]

    open_rows = (
        (
            await db.execute(
                select(OpenPositionLive)
                .where(OpenPositionLive.account_id == selected.id)
                .order_by(OpenPositionLive.updated_at.desc())
            )
        )
        .scalars()
        .all()
    )

    # Gather live quotes for all involved symbols
    symbols_needed = {canonical_asset_code(p.symbol) or p.symbol.upper() for p in open_rows}
    if body.planned_order and body.planned_order.lots > 0:
        symbols_needed.add(canonical_asset_code(body.planned_order.symbol) or body.planned_order.symbol.upper())

    live_quotes: dict[str, dict[str, float]] = {}
    for sym in symbols_needed:
        q = market_ws_hub.get_latest_quote(sym)
        if q:
            bid = float(q.get("bid") or 0.0)
            ask = float(q.get("ask") or 0.0)
            px = float(q.get("price") or ((bid + ask) * 0.5 if bid > 0 and ask > 0 else 0.0))
            sp = (ask - bid) if (bid > 0 and ask >= bid) else 0.0
            live_quotes[sym] = {"price": px, "mid": px, "bid": bid, "ask": ask, "spread": sp}

    positions_payload = [
        {
            "symbol": p.symbol,
            "side": p.side,
            "volume": p.volume,
            "open_price": p.open_price,
            "current_price": p.current_price,
            "profit": p.profit,
            "sl": p.sl,
            "tp": p.tp,
        }
        for p in open_rows
    ]

    result = compute_stop_out_stress(
        account_name=selected.name,
        currency=selected.currency,
        currency_divisor=selected.currency_divisor,
        leverage=selected.leverage,
        balance_acct=selected.last_balance,
        equity_acct=selected.last_equity,
        margin_level_live=selected.last_margin_level,
        open_positions=positions_payload,
        stop_out_level_pct=body.stop_out_level_pct,
        planned_order=body.planned_order.model_dump() if (body.planned_order and body.planned_order.lots > 0) else None,
        live_quotes=live_quotes,
    )
    result["account_id"] = selected.id
    result["available_accounts"] = [
        {
            "id": a.id,
            "name": a.name,
            "currency": a.currency,
            "currency_divisor": a.currency_divisor,
            "leverage": a.leverage,
            "is_demo": a.is_demo,
            "last_equity": a.last_equity,
        }
        for a in accounts
    ]
    return result


# ---------------------------------------------------------------------------
# Section 3 (Card #01): Executable Liquidity & Session Profile
# ---------------------------------------------------------------------------


@router.get("/liquidity-profile/{symbol}")
async def get_executable_liquidity_profile(
    symbol: str,
    _user: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Return 5-min DST London/NY liquidity profile, weighted p50/p90 spread, TPO & 5s/1m/5m outcomes."""
    canon = canonical_asset_code(symbol) or symbol.strip().upper()
    ticks = _collect_symbol_ticks(canon)

    # Best-effort bounded tick fetch from mt5_feed if live buffer is sparse (read-only, non-blocking fallback)
    if len(ticks) < 100:
        try:
            from app.modules.mt5_feed.router import mt5_feed_manager, request_mt5_ticks

            if mt5_feed_manager.is_connected():
                mt5_ticks = await request_mt5_ticks(canon, limit=1000, timeout=2.0)
                if mt5_ticks:
                    by_ts = {int(t["ts_ms"]): t for t in ticks}
                    for mt in mt5_ticks:
                        ts_ms = int(mt.get("ts_ms") or mt.get("source_time_ms_raw") or 0)
                        if ts_ms > 0 and mt.get("bid") and mt.get("ask"):
                            by_ts[ts_ms] = {
                                "ts_ms": ts_ms,
                                "bid": float(mt["bid"]),
                                "ask": float(mt["ask"]),
                                "mid": (float(mt["bid"]) + float(mt["ask"])) * 0.5,
                                "spread": float(mt["ask"]) - float(mt["bid"]),
                                "source": "mt5_feeder_rpc",
                                "symbol": canon,
                            }
                    ticks = [by_ts[k] for k in sorted(by_ts.keys())]
        except Exception:  # noqa: BLE001
            pass

    q = market_ws_hub.get_latest_quote(canon)
    cur_bid = float(q["bid"]) if (q and q.get("bid")) else None
    cur_ask = float(q["ask"]) if (q and q.get("ask")) else None

    return compute_executable_liquidity_profile(
        symbol=canon,
        ticks=ticks,
        current_bid=cur_bid,
        current_ask=cur_ask,
    )


@router.post("/liquidity-profile/{symbol}/upload-exness-zip")
async def upload_exness_tick_archive(
    symbol: str,
    file: UploadFile = File(...),
    _user: User = Depends(require_operator),
) -> dict[str, Any]:
    """Upload a free Exness Bid/Ask .zip or .csv tick archive for multi-day liquidity & competing risks analysis."""
    canon = canonical_asset_code(symbol) or symbol.strip().upper()
    max_upload_bytes = 50 * 1024 * 1024
    chunks: list[bytes] = []
    total_read = 0
    while True:
        chunk = await file.read(1024 * 1024)
        if not chunk:
            break
        total_read += len(chunk)
        if total_read > max_upload_bytes:
            raise HTTPException(status_code=413, detail="Размер файла превышает 50 МБ")
        chunks.append(chunk)
    raw = b"".join(chunks)
    if not raw:
        raise HTTPException(status_code=400, detail="Пустой файл архива тиков")

    try:
        parsed = parse_exness_tick_bytes(file.filename or "ticks.csv", raw, fallback_symbol=canon)
    except ValueError as exc:
        raise HTTPException(status_code=413, detail=str(exc)) from exc
    if not parsed:
        raise HTTPException(status_code=422, detail="Не удалось распознать Bid/Ask тики Exness из файла")

    total_stored = save_exness_ticks(canon, parsed)
    return {
        "symbol": canon,
        "imported_ticks": len(parsed),
        "total_stored_ticks": total_stored,
    }


# ---------------------------------------------------------------------------
# Section 4 (Card #14): SL/TP First-Touch Probability & Cost of Time
# ---------------------------------------------------------------------------


@router.get("/competing-risks")
async def get_competing_risks_sl_tp(
    account_id: str | None = Query(default=None),
    magic_number: int | None = Query(default=None),
    symbol: str | None = Query(default=None),
    side: str | None = Query(default=None),
    bar_minutes: int = Query(default=5, ge=1, le=240),
    max_bars: int = Query(default=20, ge=5, le=40),
    days: int = Query(default=180, ge=1, le=730),
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Compute P(TP first | age >= k) vs P(SL first | age >= k) and time-stop expectancy comparison."""
    cutoff_ms = int((datetime.now(UTC) - timedelta(days=days)).timestamp() * 1000)
    stmt = (
        select(Deal)
        .where(
            Deal.deal_type.in_([0, 1]),
            Deal.time_msc >= cutoff_ms,
        )
        .order_by(Deal.time_msc.asc())
        .limit(10_000)
    )
    if account_id:
        stmt = stmt.where(Deal.account_id == account_id)
    if magic_number is not None:
        stmt = stmt.where(Deal.magic_number == magic_number)
    if symbol:
        canon_sym = canonical_asset_code(symbol) or symbol.strip().upper()
        stmt = stmt.where(Deal.symbol == canon_sym)

    deals = (await db.execute(stmt)).scalars().all()

    accounts = {a.id: a for a in (await db.scalars(select(TradingAccount))).all()}
    await attach_statement_quotes(db, deals, accounts)
    missing_fx = 0

    # Pair IN and OUT deals by (account_id, position_id)
    by_pos: defaultdict[tuple[str, int], list[Deal]] = defaultdict(list)
    for d in deals:
        if d.position_id and d.position_id > 0:
            by_pos[(d.account_id, d.position_id)].append(d)

    # Estimate typical risk (1R in USD) per (account_id, magic_number) from median losing trade
    losses_by_key: defaultdict[tuple[str, int], list[float]] = defaultdict(list)
    raw_trades: list[dict[str, Any]] = []
    for (_acct_id, _pos_id), pos_deals in by_pos.items():
        pos_deals.sort(key=lambda x: x.time_msc)
        in_deals = [d for d in pos_deals if d.entry_type == 0]
        out_deals = [d for d in pos_deals if d.entry_type in (1, 2)]
        if not in_deals or not out_deals:
            continue
        entry_d = in_deals[0]
        exit_d = out_deals[-1]
        tr_side = "BUY" if entry_d.deal_type == 0 else "SELL"
        if side and side.upper() in ("BUY", "SELL") and tr_side != side.upper():
            continue
        net_usd = total_usd(deal_usd(d, accounts) for d in out_deals)
        if net_usd is None:
            missing_fx += 1
            continue
        if net_usd < 0:
            losses_by_key[(entry_d.account_id, entry_d.magic_number)].append(abs(net_usd))
        raw_trades.append(
            {
                "account_id": entry_d.account_id,
                "magic_number": entry_d.magic_number,
                "symbol": canonical_asset_code(entry_d.symbol) or entry_d.symbol.upper(),
                "side": tr_side,
                "open_time_ms": entry_d.time_msc,
                "close_time_ms": exit_d.time_msc,
                "open_price": entry_d.price,
                "close_price": exit_d.price,
                "net_usd": net_usd,
                "comment": exit_d.comment or entry_d.comment or "",
            }
        )

    risk_1r_map: dict[tuple[str, int], float] = {}
    for k, vals in losses_by_key.items():
        s_vals = sorted(vals)
        risk_1r_map[k] = s_vals[len(s_vals) // 2] if s_vals else 1.0

    trades_for_calc: list[dict[str, Any]] = []
    symbols_present: set[str] = set()
    for tr in raw_trades:
        r_unit = risk_1r_map.get((tr["account_id"], tr["magic_number"]), 1.0)
        if r_unit <= 0:
            r_unit = 1.0
        tr["r_multiple"] = round(tr["net_usd"] / r_unit, 3)
        trades_for_calc.append(tr)
        symbols_present.add(tr["symbol"])

    ticks_by_symbol = {sym: _collect_symbol_ticks(sym) for sym in symbols_present}
    result = compute_competing_risks_sl_tp(
        trades=trades_for_calc,
        ticks_by_symbol=ticks_by_symbol,
        bar_minutes=bar_minutes,
        max_bars=max_bars,
    )
    return dict(result, excluded_missing_fx=missing_fx)
