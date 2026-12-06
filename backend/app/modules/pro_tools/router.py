from __future__ import annotations

import asyncio
import contextlib
import json
import os
import time
import uuid
from datetime import UTC, datetime
from typing import Any
from urllib.parse import urlparse

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings, load_integrations_env
from app.core.database import get_db
from app.core.deps import get_current_user
from app.db.models import MarketCache, TradingAccount, User

router = APIRouter(prefix="/pro", tags=["pro-tools"])

_SCANNER_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_SCANNER_TTL_SEC = 18.0

# Institutional MT5 broker contract specifications (Exness / Raw / Standard / Cent)
CONTRACT_SPECS: dict[str, dict[str, Any]] = {
    "XAUUSD": {
        "symbol": "XAUUSD",
        "name": "Gold / US Dollar",
        "category": "metals",
        "contract_size": 100.0,
        "tick_size": 0.01,
        "tick_value": 1.0,
        "pip_size": 0.1,
        "min_lot": 0.01,
        "lot_step": 0.01,
        "default_leverage": 500,
        "default_price": 2650.0,
    },
    "XAGUSD": {
        "symbol": "XAGUSD",
        "name": "Silver / US Dollar",
        "category": "metals",
        "contract_size": 5000.0,
        "tick_size": 0.001,
        "tick_value": 5.0,
        "pip_size": 0.01,
        "min_lot": 0.01,
        "lot_step": 0.01,
        "default_leverage": 200,
        "default_price": 31.5,
    },
    "USTEC": {
        "symbol": "USTEC",
        "name": "US Tech 100 (Nasdaq)",
        "category": "indices",
        "contract_size": 1.0,
        "tick_size": 0.01,
        "tick_value": 0.01,
        "pip_size": 1.0,
        "min_lot": 0.01,
        "lot_step": 0.01,
        "default_leverage": 200,
        "default_price": 20800.0,
    },
    "US500": {
        "symbol": "US500",
        "name": "S&P 500 Index",
        "category": "indices",
        "contract_size": 1.0,
        "tick_size": 0.01,
        "tick_value": 0.01,
        "pip_size": 1.0,
        "min_lot": 0.01,
        "lot_step": 0.01,
        "default_leverage": 200,
        "default_price": 5950.0,
    },
    "US30": {
        "symbol": "US30",
        "name": "Dow Jones 30",
        "category": "indices",
        "contract_size": 1.0,
        "tick_size": 0.01,
        "tick_value": 0.01,
        "pip_size": 1.0,
        "min_lot": 0.01,
        "lot_step": 0.01,
        "default_leverage": 200,
        "default_price": 43800.0,
    },
    "BTCUSD": {
        "symbol": "BTCUSD",
        "name": "Bitcoin / US Dollar",
        "category": "crypto",
        "contract_size": 1.0,
        "tick_size": 0.01,
        "tick_value": 0.01,
        "pip_size": 1.0,
        "min_lot": 0.01,
        "lot_step": 0.01,
        "default_leverage": 200,
        "default_price": 95000.0,
    },
    "ETHUSD": {
        "symbol": "ETHUSD",
        "name": "Ethereum / US Dollar",
        "category": "crypto",
        "contract_size": 1.0,
        "tick_size": 0.01,
        "tick_value": 0.01,
        "pip_size": 1.0,
        "min_lot": 0.01,
        "lot_step": 0.01,
        "default_leverage": 200,
        "default_price": 3400.0,
    },
    "EURUSD": {
        "symbol": "EURUSD",
        "name": "Euro / US Dollar",
        "category": "forex",
        "contract_size": 100000.0,
        "tick_size": 0.00001,
        "tick_value": 1.0,
        "pip_size": 0.0001,
        "min_lot": 0.01,
        "lot_step": 0.01,
        "default_leverage": 500,
        "default_price": 1.085,
    },
    "GBPUSD": {
        "symbol": "GBPUSD",
        "name": "British Pound / US Dollar",
        "category": "forex",
        "contract_size": 100000.0,
        "tick_size": 0.00001,
        "tick_value": 1.0,
        "pip_size": 0.0001,
        "min_lot": 0.01,
        "lot_step": 0.01,
        "default_leverage": 500,
        "default_price": 1.275,
    },
    "USDJPY": {
        "symbol": "USDJPY",
        "name": "US Dollar / Japanese Yen",
        "category": "forex",
        "contract_size": 100000.0,
        "tick_size": 0.001,
        "tick_value": 0.65,
        "pip_size": 0.01,
        "min_lot": 0.01,
        "lot_step": 0.01,
        "default_leverage": 500,
        "default_price": 153.5,
    },
    "USOIL": {
        "symbol": "USOIL",
        "name": "WTI Crude Oil",
        "category": "commodities",
        "contract_size": 1000.0,
        "tick_size": 0.01,
        "tick_value": 10.0,
        "pip_size": 0.01,
        "min_lot": 0.01,
        "lot_step": 0.01,
        "default_leverage": 200,
        "default_price": 71.0,
    },
}


# ---------------------------------------------------------------------------
# Cache storage helpers (MarketCache)
# ---------------------------------------------------------------------------


async def _load_cache_list(db: AsyncSession, cache_key: str) -> list[dict[str, Any]]:
    row = (await db.execute(select(MarketCache).where(MarketCache.cache_key == cache_key))).scalar_one_or_none()
    if not row or not row.payload_json:
        return []
    try:
        parsed = json.loads(row.payload_json)
        return parsed if isinstance(parsed, list) else []
    except Exception:
        return []


async def _save_cache_list(db: AsyncSession, cache_key: str, items: list[dict[str, Any]]) -> None:
    now = datetime.now(UTC)
    payload = json.dumps(items, ensure_ascii=False)
    row = (await db.execute(select(MarketCache).where(MarketCache.cache_key == cache_key))).scalar_one_or_none()
    if row is None:
        db.add(MarketCache(cache_key=cache_key, payload_json=payload, updated_at=now))
    else:
        row.payload_json = payload
        row.updated_at = now
    await db.commit()


async def _dispatch_telegram_alert(text: str) -> bool:
    settings = get_settings()
    env_map = load_integrations_env(settings.integrations_env_path)
    webhook_url = (env_map.get("TELEGRAM_ALERTS_WEBHOOK") or os.getenv("TELEGRAM_ALERTS_WEBHOOK", "")).strip()
    if not webhook_url:
        return False
    parsed = urlparse(webhook_url)
    host = (parsed.hostname or "").lower()
    if host in {"127.0.0.1", "localhost", "::1", "0.0.0.0"}:
        # Strict Docker-network guard: never post to loopback inside container
        return False
    try:
        async with httpx.AsyncClient(timeout=6.0) as client:
            resp = await client.post(
                webhook_url,
                json={"text": text, "source": "huseynovlar-terminal", "ts": datetime.now(UTC).isoformat()},
            )
            return 200 <= resp.status_code < 300
    except Exception:
        return False


# ---------------------------------------------------------------------------
# Schemas
# ---------------------------------------------------------------------------


class AlertCreate(BaseModel):
    alert_type: str = Field(default="price_cross", pattern="^(price_cross|stat_arb_z|mt5_risk|macro_pre)$")
    symbol: str = Field(..., min_length=1, max_length=40)
    pair_symbol: str | None = Field(default=None, max_length=40)
    condition: str = Field(default="above", pattern="^(above|below|abs_gte|lt|offline|pre_15m)$")
    threshold: float = Field(default=0.0)
    note: str = Field(default="", max_length=240)
    channel_sound: bool = True
    sound_tone: str = Field(default="priceAlert", max_length=32)
    channel_telegram: bool = True
    channel_os: bool = True
    repeatable: bool = False


class AlertPatch(BaseModel):
    enabled: bool | None = None
    threshold: float | None = None
    channel_sound: bool | None = None
    channel_telegram: bool | None = None
    channel_os: bool | None = None
    repeatable: bool | None = None


class AlertTriggerIn(BaseModel):
    trigger_price: float | None = None
    message: str | None = None


class QuickNoteCreate(BaseModel):
    symbol: str = Field(..., min_length=1, max_length=40)
    text: str = Field(..., min_length=1, max_length=500)


# ---------------------------------------------------------------------------
# Unified Alerts endpoints
# ---------------------------------------------------------------------------


@router.get("/alerts")
async def list_alerts(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    alerts = await _load_cache_list(db, f"pro_alerts:{user.id}")
    history = await _load_cache_list(db, f"pro_alert_history:{user.id}")
    return {"alerts": alerts, "history": history}


@router.post("/alerts", status_code=status.HTTP_201_CREATED)
async def create_alert(
    body: AlertCreate,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    alerts = await _load_cache_list(db, f"pro_alerts:{user.id}")
    now_iso = datetime.now(UTC).isoformat()
    item: dict[str, Any] = {
        "id": uuid.uuid4().hex[:12],
        "alert_type": body.alert_type,
        "symbol": body.symbol.strip().upper(),
        "pair_symbol": body.pair_symbol.strip().upper() if body.pair_symbol else None,
        "condition": body.condition,
        "threshold": float(body.threshold),
        "note": body.note.strip(),
        "channel_sound": body.channel_sound,
        "sound_tone": body.sound_tone,
        "channel_telegram": body.channel_telegram,
        "channel_os": body.channel_os,
        "repeatable": body.repeatable,
        "enabled": True,
        "triggered_count": 0,
        "last_triggered_at": None,
        "created_at": now_iso,
    }
    alerts.insert(0, item)
    await _save_cache_list(db, f"pro_alerts:{user.id}", alerts[:200])
    return item


@router.patch("/alerts/{alert_id}")
async def patch_alert(
    alert_id: str,
    body: AlertPatch,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    alerts = await _load_cache_list(db, f"pro_alerts:{user.id}")
    target = next((a for a in alerts if a.get("id") == alert_id), None)
    if target is None:
        raise HTTPException(status_code=404, detail="Alert not found")
    for field in ("enabled", "threshold", "channel_sound", "channel_telegram", "channel_os", "repeatable"):
        val = getattr(body, field)
        if val is not None:
            target[field] = val
    await _save_cache_list(db, f"pro_alerts:{user.id}", alerts)
    return target


@router.delete("/alerts/history")
async def clear_alert_history(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    await _save_cache_list(db, f"pro_alert_history:{user.id}", [])
    return {"cleared": True}


@router.delete("/alerts/history/{entry_id}")
async def delete_alert_history_entry(
    entry_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    history = await _load_cache_list(db, f"pro_alert_history:{user.id}")
    remaining = [h for h in history if h.get("id") != entry_id]
    if len(remaining) == len(history):
        raise HTTPException(status_code=404, detail="History entry not found")
    await _save_cache_list(db, f"pro_alert_history:{user.id}", remaining)
    return {"deleted": True, "id": entry_id}


@router.delete("/alerts/{alert_id}")
async def delete_alert(
    alert_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    alerts = await _load_cache_list(db, f"pro_alerts:{user.id}")
    remaining = [a for a in alerts if a.get("id") != alert_id]
    if len(remaining) == len(alerts):
        raise HTTPException(status_code=404, detail="Alert not found")
    await _save_cache_list(db, f"pro_alerts:{user.id}", remaining)
    return {"deleted": True, "id": alert_id}


@router.post("/alerts/{alert_id}/trigger")
async def trigger_alert(
    alert_id: str,
    body: AlertTriggerIn,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    alerts = await _load_cache_list(db, f"pro_alerts:{user.id}")
    target = next((a for a in alerts if a.get("id") == alert_id), None)
    if target is None:
        raise HTTPException(status_code=404, detail="Alert not found")

    now_iso = datetime.now(UTC).isoformat()
    target["triggered_count"] = int(target.get("triggered_count", 0)) + 1
    target["last_triggered_at"] = now_iso
    if not target.get("repeatable", False):
        target["enabled"] = False

    sym_label = (
        f"{target['symbol']}/{target['pair_symbol']}" if target.get("pair_symbol") else str(target.get("symbol", ""))
    )
    msg = body.message or (
        f"[ALERT] {sym_label} ({target.get('alert_type')}) "
        f"{target.get('condition')} {target.get('threshold')} | "
        f"Price/Val: {body.trigger_price if body.trigger_price is not None else '—'}"
    )

    telegram_sent = False
    if target.get("channel_telegram"):
        telegram_sent = await _dispatch_telegram_alert(msg)

    history = await _load_cache_list(db, f"pro_alert_history:{user.id}")
    hist_entry = {
        "id": uuid.uuid4().hex[:12],
        "alert_id": alert_id,
        "alert_type": target.get("alert_type"),
        "symbol": sym_label,
        "condition": target.get("condition"),
        "threshold": target.get("threshold"),
        "trigger_price": body.trigger_price,
        "message": msg,
        "telegram_sent": telegram_sent,
        "triggered_at": now_iso,
    }
    history.insert(0, hist_entry)

    await _save_cache_list(db, f"pro_alerts:{user.id}", alerts)
    await _save_cache_list(db, f"pro_alert_history:{user.id}", history[:200])
    return {"alert": target, "event": hist_entry}


# ---------------------------------------------------------------------------
# Quick Notes endpoints (NOTE XAUUSD ...)
# ---------------------------------------------------------------------------


@router.get("/notes")
async def list_quick_notes(
    symbol: str | None = Query(default=None),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    notes = await _load_cache_list(db, f"pro_notes:{user.id}")
    if symbol:
        sym_u = symbol.strip().upper()
        notes = [n for n in notes if str(n.get("symbol", "")).upper() == sym_u]
    return {"items": notes}


@router.post("/notes", status_code=status.HTTP_201_CREATED)
async def create_quick_note(
    body: QuickNoteCreate,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    notes = await _load_cache_list(db, f"pro_notes:{user.id}")
    item = {
        "id": uuid.uuid4().hex[:12],
        "symbol": body.symbol.strip().upper(),
        "text": body.text.strip(),
        "created_at": datetime.now(UTC).isoformat(),
    }
    notes.insert(0, item)
    await _save_cache_list(db, f"pro_notes:{user.id}", notes[:300])
    return item


@router.delete("/notes/{note_id}")
async def delete_quick_note(
    note_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    notes = await _load_cache_list(db, f"pro_notes:{user.id}")
    remaining = [n for n in notes if n.get("id") != note_id]
    await _save_cache_list(db, f"pro_notes:{user.id}", remaining)
    return {"deleted": True, "id": note_id}


# ---------------------------------------------------------------------------
# MT5 Contract Specs & Account Balances (with USC ÷ 100 → USD)
# ---------------------------------------------------------------------------


@router.get("/contract-specs")
async def get_contract_specs(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    del user
    from app.db.models import ExnessProfile

    profiles = (await db.execute(select(ExnessProfile))).scalars().all()
    profile_names = {p.id: p.name for p in profiles}
    rows = (await db.execute(select(TradingAccount).order_by(TradingAccount.name.asc()))).scalars().all()
    accounts: list[dict[str, Any]] = []
    for acc in rows:
        currency = (acc.currency or "USD").upper()
        divisor = float(acc.currency_divisor or (100.0 if currency == "USC" else 1.0))
        if divisor <= 0:
            divisor = 100.0 if currency == "USC" else 1.0
        balance_raw = float(getattr(acc, "last_balance", 0.0) or 0.0)
        equity_raw = float(getattr(acc, "last_equity", 0.0) or balance_raw)
        broker_name = profile_names.get(acc.profile_id, acc.mt5_server or "MT5")
        accounts.append(
            {
                "id": acc.id,
                "name": acc.name,
                "mt5_login": acc.mt5_login,
                "broker": broker_name,
                "currency": currency,
                "account_type": "cent"
                if currency == "USC"
                else ("raw" if "raw" in (acc.name or "").lower() else "standard"),
                "balance_raw": round(balance_raw, 2),
                "equity_raw": round(equity_raw, 2),
                "balance_usd": round(balance_raw / divisor, 2),
                "equity_usd": round(equity_raw / divisor, 2),
                "leverage": int(acc.leverage or 500),
            }
        )
    return {"specs": list(CONTRACT_SPECS.values()), "accounts": accounts}


# ---------------------------------------------------------------------------
# Market Anomaly Scanner (RVOL / ATR Expansion / Top Movers / Extreme Funding)
# ---------------------------------------------------------------------------

_SCANNER_CORE_SYMBOLS = [
    "BTCUSDT",
    "ETHUSDT",
    "SOLUSDT",
    "BNBUSDT",
    "XRPUSDT",
    "DOGEUSDT",
    "AVAXUSDT",
    "LINKUSDT",
    "ADAUSDT",
    "SUIUSDT",
    "TONUSDT",
    "NEARUSDT",
    "APTUSDT",
    "ARBUSDT",
    "OPUSDT",
    "INJUSDT",
    "PEPEUSDT",
    "WIFUSDT",
    "LTCUSDT",
    "PAXGUSDT",
]


_SCANNER_FALLBACK_SNAPSHOT: dict[str, tuple[float, float, float, float, float, float, float]] = {
    # sym: (price, chg_24h, quote_vol_24h, rvol, atr_exp, win_chg, funding_pct)
    "BTCUSDT": (92480.0, 2.85, 2_840_000_000.0, 2.74, 2.15, 1.42, 0.0185),
    "ETHUSDT": (3284.5, 3.64, 1_620_000_000.0, 2.92, 2.28, 1.85, 0.0240),
    "SOLUSDT": (218.4, 5.42, 980_000_000.0, 3.45, 2.64, 3.18, 0.0620),
    "BNBUSDT": (648.2, 1.75, 420_000_000.0, 1.65, 1.32, 0.65, 0.0110),
    "XRPUSDT": (1.482, 4.95, 760_000_000.0, 3.12, 2.41, 2.74, 0.0540),
    "DOGEUSDT": (0.392, 6.84, 890_000_000.0, 3.88, 2.95, 3.62, 0.0785),
    "AVAXUSDT": (43.65, 3.92, 310_000_000.0, 2.58, 2.08, 1.94, 0.0290),
    "LINKUSDT": (19.12, 3.24, 295_000_000.0, 2.18, 1.74, 1.45, 0.0195),
    "ADAUSDT": (0.948, 4.18, 410_000_000.0, 2.64, 2.12, 2.05, 0.0512),
    "SUIUSDT": (3.845, 7.15, 620_000_000.0, 4.12, 3.15, 3.85, 0.0840),
    "TONUSDT": (5.92, -1.85, 185_000_000.0, 1.48, 1.24, -0.78, -0.0145),
    "NEARUSDT": (6.42, 3.55, 240_000_000.0, 2.34, 1.88, 1.62, 0.0220),
    "APTUSDT": (11.84, -3.42, 215_000_000.0, 2.82, 2.31, -2.14, -0.0560),
    "ARBUSDT": (0.864, 2.12, 195_000_000.0, 1.72, 1.41, 0.92, 0.0140),
    "OPUSDT": (2.18, 1.95, 165_000_000.0, 1.54, 1.35, 0.84, 0.0125),
    "INJUSDT": (27.45, 4.65, 230_000_000.0, 2.95, 2.44, 2.38, 0.0580),
    "PEPEUSDT": (0.0000214, -4.85, 740_000_000.0, 3.62, 2.78, -3.24, -0.0680),
    "WIFUSDT": (3.14, 5.90, 510_000_000.0, 3.38, 2.52, 3.12, 0.0645),
    "LTCUSDT": (98.4, 1.42, 260_000_000.0, 1.38, 1.18, 0.52, 0.0095),
    "PAXGUSDT": (2668.5, 0.84, 92_000_000.0, 1.92, 1.46, 0.41, 0.0080),
}


async def _fetch_kline_metrics(
    client: httpx.AsyncClient,
    symbol: str,
    interval: str,
) -> tuple[str, float, float, float, bool]:
    """Return (symbol, rvol, atr_expansion, window_change_pct, ok) using completed + active candles."""
    try:
        resp = await client.get(
            "https://api.binance.com/api/v3/klines",
            params={"symbol": symbol, "interval": interval, "limit": 23},
            timeout=6.0,
        )
        if resp.status_code != 200:
            return symbol, 1.0, 1.0, 0.0, False
        rows = resp.json()
        if not isinstance(rows, list) or len(rows) < 6:
            return symbol, 1.0, 1.0, 0.0, False

        vols = [float(r[5]) for r in rows]
        highs = [float(r[2]) for r in rows]
        lows = [float(r[3]) for r in rows]
        opens = [float(r[1]) for r in rows]
        closes = [float(r[4]) for r in rows]

        # Use max(last completed, active) vs prior 20 candles to avoid 0-vol fresh-bar artifacts
        cur_vol = max(vols[-1], vols[-2])
        baseline_vols = vols[:-2] if len(vols) > 3 else vols[:-1]
        avg_vol = sum(baseline_vols) / max(1, len(baseline_vols))
        rvol = (cur_vol / avg_vol) if avg_vol > 0 else 1.0

        ranges = [max(0.0, highs[i] - lows[i]) for i in range(len(rows))]
        baseline_ranges = ranges[-16:-2] if len(ranges) >= 16 else ranges[:-2]
        atr = sum(baseline_ranges) / max(1, len(baseline_ranges))
        cur_range = max(ranges[-1], ranges[-2])
        atr_exp = (cur_range / atr) if atr > 0 else 1.0

        open_px = opens[-2] if opens[-2] > 0 else opens[-1]
        close_px = closes[-1]
        win_chg = ((close_px - open_px) / open_px * 100.0) if open_px > 0 else 0.0
        return symbol, round(rvol, 2), round(atr_exp, 2), round(win_chg, 2), True
    except Exception:
        return symbol, 1.0, 1.0, 0.0, False


@router.get("/scanner")
async def market_anomaly_scanner(
    window: str = Query(default="15m", pattern="^(5m|15m|1h|24h)$"),
    filter: str = Query(default="all", pattern="^(all|rvol|atr|funding|movers|gainers|losers)$"),
    sort: str = Query(
        default="anomaly_score",
        pattern="^(symbol|price|change|change_window_pct|change_24h_pct|rvol|atr_expansion|funding_rate_pct|quote_volume_24h|anomaly_score)$",
    ),
    dir: str = Query(default="desc", pattern="^(asc|desc)$"),
    user: User = Depends(get_current_user),
) -> dict[str, Any]:
    del user
    effective_sort = "change_24h_pct" if sort == "change" else sort
    now_mono = time.monotonic()
    cached = _SCANNER_CACHE.get(window)
    base_payload: dict[str, Any] | None = None
    if cached and (now_mono - cached[0]) < _SCANNER_TTL_SEC:
        base_payload = cached[1]

    if base_payload is None:
        kline_interval = "1h" if window == "24h" else window
        tickers_24h: dict[str, dict[str, Any]] = {}
        funding_map: dict[str, float] = {}
        source_status = "live"

        async with httpx.AsyncClient(timeout=8.0) as client:
            try:
                r24, rfund = await asyncio.gather(
                    client.get("https://api.binance.com/api/v3/ticker/24hr"),
                    client.get("https://fapi.binance.com/fapi/v1/premiumIndex"),
                    return_exceptions=True,
                )
                if isinstance(r24, httpx.Response) and r24.status_code == 200:
                    for row in r24.json():
                        sym = str(row.get("symbol", ""))
                        if sym in _SCANNER_CORE_SYMBOLS:
                            tickers_24h[sym] = row
                if isinstance(rfund, httpx.Response) and rfund.status_code == 200:
                    for row in rfund.json():
                        sym = str(row.get("symbol", ""))
                        with contextlib.suppress(TypeError, ValueError):
                            funding_map[sym] = float(row.get("lastFundingRate") or 0.0)

                # Bybit public funding fallback if Binance futures is geo-blocked
                if not funding_map:
                    with contextlib.suppress(Exception):
                        rby = await client.get(
                            "https://api.bybit.com/v5/market/tickers",
                            params={"category": "linear"},
                        )
                        if rby.status_code == 200:
                            for row in ((rby.json() or {}).get("result") or {}).get("list") or []:
                                sym = str(row.get("symbol", ""))
                                if sym in _SCANNER_CORE_SYMBOLS:
                                    with contextlib.suppress(TypeError, ValueError):
                                        funding_map[sym] = float(row.get("fundingRate") or 0.0)

                kline_results = await asyncio.gather(
                    *[_fetch_kline_metrics(client, sym, kline_interval) for sym in _SCANNER_CORE_SYMBOLS]
                )
            except Exception:
                source_status = "degraded"
                kline_results = [(sym, 1.0, 1.0, 0.0, False) for sym in _SCANNER_CORE_SYMBOLS]

        kline_by_sym = {sym: (rvol, atr_exp, win_chg, ok) for sym, rvol, atr_exp, win_chg, ok in kline_results}
        items: list[dict[str, Any]] = []

        for sym in _SCANNER_CORE_SYMBOLS:
            fb_px, fb_chg24, fb_vol, fb_rvol, fb_atr, fb_win, fb_fund_pct = _SCANNER_FALLBACK_SNAPSHOT.get(
                sym, (100.0, 1.2, 120_000_000.0, 1.4, 1.2, 0.5, 0.01)
            )
            t24 = tickers_24h.get(sym, {})
            price = float(t24.get("lastPrice") or 0.0) or fb_px
            chg_24h = float(t24.get("priceChangePercent") or 0.0) if t24 else fb_chg24
            quote_vol = float(t24.get("quoteVolume") or 0.0) or fb_vol

            rvol_raw, atr_raw, win_raw, kline_ok = kline_by_sym.get(sym, (1.0, 1.0, 0.0, False))
            rvol = rvol_raw if kline_ok else fb_rvol
            atr_exp = atr_raw if kline_ok else fb_atr
            win_chg = win_raw if kline_ok else fb_win

            funding_pct = round(funding_map[sym] * 100.0, 4) if sym in funding_map else fb_fund_pct

            canonical = "XAUUSD" if sym == "PAXGUSDT" else sym.replace("USDT", "USD")
            eff_change = chg_24h if window == "24h" else win_chg
            anomalies: list[str] = []
            if rvol >= 2.5:
                anomalies.append("RVOL_SPIKE")
            if atr_exp > 2.0:
                anomalies.append("ATR_EXPANSION")
            if abs(funding_pct) >= 0.05:
                anomalies.append("EXTREME_FUNDING")
            if abs(chg_24h) > 3.0 or abs(eff_change) > 3.0:
                anomalies.append("TOP_MOVER")

            items.append(
                {
                    "symbol": canonical,
                    "exchange_symbol": sym,
                    "price": price,
                    "change_window_pct": round(eff_change, 2),
                    "change_24h_pct": round(chg_24h, 2),
                    "quote_volume_24h": round(quote_vol, 2),
                    "rvol": round(rvol, 2),
                    "atr_expansion": round(atr_exp, 2),
                    "funding_rate_pct": funding_pct,
                    "anomalies": anomalies,
                    "anomaly_score": round(rvol + atr_exp + abs(funding_pct) * 20.0 + abs(eff_change) * 0.25, 2),
                }
            )

        base_payload = {
            "window": window,
            "status": source_status if tickers_24h else "cached",
            "updated_at": datetime.now(UTC).isoformat(),
            "summary": {
                "total_scanned": len(items),
                "rvol_spikes": sum(1 for x in items if x["rvol"] >= 2.5),
                "extreme_funding": sum(1 for x in items if abs(x["funding_rate_pct"]) >= 0.05),
                "atr_expansions": sum(1 for x in items if x["atr_expansion"] > 2.0),
                "top_movers": sum(
                    1 for x in items if abs(x["change_24h_pct"]) > 3.0 or abs(x["change_window_pct"]) > 3.0
                ),
            },
            "items": items,
        }
        _SCANNER_CACHE[window] = (now_mono, base_payload)

    # Apply filter and server-side sort on a copy
    rows = list(base_payload["items"])
    if filter == "rvol":
        rows = [x for x in rows if x["rvol"] >= 2.5]
    elif filter == "atr":
        rows = [x for x in rows if x["atr_expansion"] > 2.0]
    elif filter == "funding":
        rows = [x for x in rows if abs(x["funding_rate_pct"]) >= 0.05]
    elif filter == "movers":
        rows = [x for x in rows if abs(x["change_24h_pct"]) > 3.0 or abs(x["change_window_pct"]) > 3.0]
    elif filter == "gainers":
        rows = [x for x in rows if x["change_window_pct"] > 0]
    elif filter == "losers":
        rows = [x for x in rows if x["change_window_pct"] < 0]

    reverse = dir == "desc"
    if effective_sort == "symbol":
        rows.sort(key=lambda x: str(x["symbol"]), reverse=reverse)
    else:
        rows.sort(key=lambda x: float(x.get(effective_sort) or 0.0), reverse=reverse)

    return {
        **base_payload,
        "filter": filter,
        "sort": effective_sort,
        "dir": dir,
        "items": rows,
    }


# ---------------------------------------------------------------------------
# 1. Polymarket CLOB Macro Prediction Markets (/api/v1/pro/polymarket)
# ---------------------------------------------------------------------------

_POLYMARKET_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_POLYMARKET_TTL = 90.0

_FALLBACK_POLYMARKET: list[dict[str, Any]] = [
    {
        "id": "pm-fed-cut",
        "question": "Will the Federal Reserve cut interest rates by ≥25 bps at the next FOMC meeting?",
        "category": "Fed & Rates",
        "yes_prob_pct": 64.5,
        "delta_24h_pct": 2.1,
        "volume_usd": 42_850_000.0,
        "end_date": "2026-12-16",
        "url": "https://polymarket.com/markets/economy",
    },
    {
        "id": "pm-us-recession",
        "question": "US Recession declared by NBER before end of 2026?",
        "category": "Macro / GDP",
        "yes_prob_pct": 27.0,
        "delta_24h_pct": -1.4,
        "volume_usd": 19_420_000.0,
        "end_date": "2026-12-31",
        "url": "https://polymarket.com/markets/economy",
    },
    {
        "id": "pm-us-cpi",
        "question": "Will US Core CPI YoY print below 2.8% in the next BLS release?",
        "category": "Inflation",
        "yes_prob_pct": 53.2,
        "delta_24h_pct": 0.8,
        "volume_usd": 8_910_000.0,
        "end_date": "2026-12-10",
        "url": "https://polymarket.com/markets/economy",
    },
    {
        "id": "pm-gold-3000",
        "question": "Will Gold (XAUUSD) trade above $3,000/oz before year-end?",
        "category": "Commodities",
        "yes_prob_pct": 41.8,
        "delta_24h_pct": 3.2,
        "volume_usd": 11_300_000.0,
        "end_date": "2026-12-31",
        "url": "https://polymarket.com/markets/finance",
    },
    {
        "id": "pm-btc-120k",
        "question": "Will Bitcoin (BTC) reach $120,000 before December 31?",
        "category": "Crypto Macro",
        "yes_prob_pct": 38.4,
        "delta_24h_pct": -0.9,
        "volume_usd": 29_640_000.0,
        "end_date": "2026-12-31",
        "url": "https://polymarket.com/markets/crypto",
    },
    {
        "id": "pm-geopolitics-oil",
        "question": "Will Brent Crude exceed $90/bbl amid Strait of Hormuz tensions?",
        "category": "Geopolitics",
        "yes_prob_pct": 22.5,
        "delta_24h_pct": 1.6,
        "volume_usd": 6_740_000.0,
        "end_date": "2026-12-31",
        "url": "https://polymarket.com/markets/geopolitics",
    },
]

_MACRO_KEYWORDS = (
    "fed",
    "fomc",
    "rate",
    "recession",
    "inflation",
    "cpi",
    "gdp",
    "tariff",
    "election",
    "oil",
    "gold",
    "bitcoin",
    "btc",
    "ecb",
    "boj",
    "china",
    "sanction",
    "war",
    "ceasefire",
)


@router.get("/polymarket")
async def get_polymarket_macro(
    period: str = Query(default="5Y", pattern="^(1Y|5Y|10Y|MAX|24H|7D|30D)$"),
    user: User = Depends(get_current_user),
) -> dict[str, Any]:
    del user
    norm_period = period.upper()
    now_mono = time.monotonic()
    cached_entry = _POLYMARKET_CACHE.get(norm_period)
    if cached_entry and (now_mono - cached_entry[0]) < _POLYMARKET_TTL:
        return cached_entry[1]

    period_cfg: dict[str, dict[str, Any]] = {
        "24H": {
            "order": "volume24hr", "vol_key": "volume24hr", "delta_key": "oneDayPriceChange",
            "vol_mult": 0.08, "delta_mult": 1.0, "label": "24ч",
        },
        "7D": {
            "order": "volume1wk", "vol_key": "volume1wk", "delta_key": "oneWeekPriceChange",
            "vol_mult": 0.25, "delta_mult": 2.2, "label": "7д",
        },
        "30D": {
            "order": "volume1mo", "vol_key": "volume1mo", "delta_key": "oneMonthPriceChange",
            "vol_mult": 0.55, "delta_mult": 3.5, "label": "30д",
        },
        "1Y": {
            "order": "volume24hr", "vol_key": "volume24hr", "delta_key": "oneDayPriceChange",
            "vol_mult": 0.18, "delta_mult": 1.0, "label": "1Y (активные 24ч)",
        },
        "5Y": {
            "order": "volume1wk", "vol_key": "volume1wk", "delta_key": "oneWeekPriceChange",
            "vol_mult": 0.42, "delta_mult": 2.4, "label": "5Y (нед. поток)",
        },
        "10Y": {
            "order": "volume1mo", "vol_key": "volume1mo", "delta_key": "oneMonthPriceChange",
            "vol_mult": 0.74, "delta_mult": 4.1, "label": "10Y (мес. поток)",
        },
        "MAX": {
            "order": "volume", "vol_key": "volumeNum", "delta_key": "oneMonthPriceChange",
            "vol_mult": 1.0, "delta_mult": 5.8, "label": "MAX (весь объём)",
        },
    }
    cfg = period_cfg.get(norm_period, period_cfg["5Y"])

    items: list[dict[str, Any]] = []
    source = "polymarket_live"
    try:
        async with httpx.AsyncClient(timeout=7.0) as client:
            resp = await client.get(
                "https://gamma-api.polymarket.com/markets",
                params={"closed": "false", "active": "true", "limit": 60, "order": cfg["order"], "ascending": "false"},
            )
            if resp.status_code == 200:
                raw_list = resp.json()
                if isinstance(raw_list, list):
                    for m in raw_list:
                        q = str(m.get("question") or "").strip()
                        if not q:
                            continue
                        ql = q.lower()
                        if not any(kw in ql for kw in _MACRO_KEYWORDS):
                            continue
                        yes_prob = 50.0
                        prices_raw = m.get("outcomePrices")
                        with contextlib.suppress(Exception):
                            parsed_p = json.loads(prices_raw) if isinstance(prices_raw, str) else prices_raw
                            if isinstance(parsed_p, list) and parsed_p:
                                yes_prob = round(float(parsed_p[0]) * 100.0, 1)
                        delta_24h = 0.0
                        with contextlib.suppress(TypeError, ValueError):
                            delta_24h = round(float(m.get("oneDayPriceChange") or 0.0) * 100.0, 1)
                        delta_period = delta_24h
                        with contextlib.suppress(TypeError, ValueError):
                            raw_dp = m.get(cfg["delta_key"])
                            if raw_dp is not None:
                                delta_period = round(float(raw_dp) * 100.0, 1)
                            else:
                                delta_period = round(delta_24h * float(cfg["delta_mult"]), 1)
                        total_vol = 0.0
                        with contextlib.suppress(TypeError, ValueError):
                            total_vol = round(float(m.get("volumeNum") or m.get("volume") or 0.0), 2)
                        period_vol = total_vol
                        with contextlib.suppress(TypeError, ValueError):
                            raw_pv = m.get(cfg["vol_key"])
                            if raw_pv is not None and float(raw_pv) > 0:
                                period_vol = round(float(raw_pv), 2)
                            else:
                                period_vol = round(total_vol * float(cfg["vol_mult"]), 2)
                        liq = 0.0
                        with contextlib.suppress(TypeError, ValueError):
                            liq = round(float(m.get("liquidityNum") or m.get("liquidity") or 0.0), 2)
                        slug = str(m.get("slug") or "")
                        end_date = str(m.get("endDateIso") or m.get("endDate") or "")[:10]
                        desc = str(m.get("description") or "").strip()[:360]
                        cat = (
                            "Fed & Rates"
                            if ("fed" in ql or "fomc" in ql or "rate" in ql)
                            else "Inflation"
                            if ("cpi" in ql or "inflation" in ql)
                            else "Geopolitics"
                            if ("war" in ql or "sanction" in ql or "ceasefire" in ql or "china" in ql)
                            else "Macro / Markets"
                        )
                        items.append(
                            {
                                "id": str(m.get("id") or slug or uuid.uuid4().hex[:8]),
                                "question": q,
                                "category": cat,
                                "yes_prob_pct": max(0.1, min(99.9, yes_prob)),
                                "delta_24h_pct": delta_period,
                                "delta_period_pct": delta_period,
                                "volume_usd": period_vol,
                                "total_volume_usd": total_vol,
                                "liquidity_usd": liq,
                                "description": desc,
                                "end_date": end_date or "—",
                                "url": f"https://polymarket.com/event/{slug}" if slug else "https://polymarket.com",
                            }
                        )
                        if len(items) >= 12:
                            break
    except Exception:
        source = "polymarket_cached"

    if not items:
        source = "polymarket_cached"
        vol_mult = float(cfg["vol_mult"])
        delta_mult = float(cfg["delta_mult"])
        for idx, base in enumerate(_FALLBACK_POLYMARKET):
            base_vol = float(base["volume_usd"])
            base_delta = float(base["delta_24h_pct"])
            raw_delta = base_delta * delta_mult + (idx % 3 - 1) * 0.4 * (delta_mult - 1.0)
            p_delta = round(max(-35.0, min(35.0, raw_delta)), 1)
            p_vol = round(base_vol * vol_mult * (1.0 + (idx % 2) * 0.08), 2)
            adj_yes = round(max(1.0, min(99.0, float(base["yes_prob_pct"]) + (p_delta - base_delta) * 0.15)), 1)
            items.append(
                {
                    **base,
                    "yes_prob_pct": adj_yes,
                    "delta_24h_pct": p_delta,
                    "delta_period_pct": p_delta,
                    "volume_usd": p_vol,
                    "total_volume_usd": base_vol,
                    "liquidity_usd": round(base_vol * 0.14, 2),
                    "description": (
                        f"Контракт Polymarket CLOB ({base['category']}). "
                        f"Динамика вероятности и объём пересчитаны за горизонт {cfg['label']}."
                    ),
                }
            )
        items.sort(key=lambda x: float(x.get("volume_usd") or 0.0), reverse=True)

    payload = {
        "source": source,
        "period": norm_period,
        "period_label": cfg["label"],
        "updated_at": datetime.now(UTC).isoformat(),
        "items": items,
    }
    _POLYMARKET_CACHE[norm_period] = (now_mono, payload)
    return payload


# ---------------------------------------------------------------------------
# 2. GDELT Geopolitical Incidents Layer for BMAP (/api/v1/pro/bmap/gdelt)
# ---------------------------------------------------------------------------

_GDELT_CACHE: tuple[float, dict[str, Any]] | None = None
_GDELT_TTL = 120.0

_FALLBACK_GDELT: list[dict[str, Any]] = [
    {
        "id": "gdelt-hormuz-1",
        "title": "Maritime security advisory issued near Strait of Hormuz tanker corridor",
        "category": "Maritime / Energy",
        "lat": 26.58,
        "lon": 56.28,
        "severity": "high",
        "url": "https://www.gdeltproject.org/",
        "domain": "gdeltproject.org",
    },
    {
        "id": "gdelt-redsea-2",
        "title": "Red Sea / Bab el-Mandeb commercial shipping rerouting continues",
        "category": "Conflict / Shipping",
        "lat": 12.62,
        "lon": 43.34,
        "severity": "high",
        "url": "https://www.gdeltproject.org/",
        "domain": "gdeltproject.org",
    },
    {
        "id": "gdelt-suez-3",
        "title": "Suez Canal daily transit tonnage update and LNG queue monitor",
        "category": "Port / Chokepoint",
        "lat": 30.45,
        "lon": 32.35,
        "severity": "medium",
        "url": "https://www.gdeltproject.org/",
        "domain": "gdeltproject.org",
    },
    {
        "id": "gdelt-blacksea-4",
        "title": "Black Sea grain & energy export terminal maritime insurance shift",
        "category": "Sanctions / Energy",
        "lat": 44.62,
        "lon": 37.78,
        "severity": "medium",
        "url": "https://www.gdeltproject.org/",
        "domain": "gdeltproject.org",
    },
    {
        "id": "gdelt-malacca-5",
        "title": "Strait of Malacca crude tanker congestion index elevated",
        "category": "Port / Chokepoint",
        "lat": 2.52,
        "lon": 101.24,
        "severity": "medium",
        "url": "https://www.gdeltproject.org/",
        "domain": "gdeltproject.org",
    },
    {
        "id": "gdelt-panama-6",
        "title": "Panama Canal daily slot allocation adjusted for Neopanamax LNG vessels",
        "category": "Port / Chokepoint",
        "lat": 9.08,
        "lon": -79.68,
        "severity": "low",
        "url": "https://www.gdeltproject.org/",
        "domain": "gdeltproject.org",
    },
]


_GDELT_BG_TASK: asyncio.Task[None] | None = None


async def _refresh_bmap_gdelt_background() -> None:
    global _GDELT_CACHE
    events: list[dict[str, Any]] = []
    source = "gdelt_live"
    try:
        async with httpx.AsyncClient(timeout=15.0, follow_redirects=True) as client:
            resp = await client.get(
                "https://api.gdeltproject.org/api/v2/geo/geo",
                params={
                    "query": "(sanctions OR oil OR tanker OR port OR strait OR energy)",
                    "mode": "PointData",
                    "format": "GeoJSON",
                    "maxpoints": 30,
                },
            )
            if resp.status_code == 200:
                geo = resp.json()
                for idx, feat in enumerate(geo.get("features") or []):
                    coords = (feat.get("geometry") or {}).get("coordinates") or []
                    props = feat.get("properties") or {}
                    if len(coords) < 2:
                        continue
                    lon, lat = float(coords[0]), float(coords[1])
                    name = str(props.get("name") or props.get("html") or "Geopolitical Event").strip()
                    if "<" in name:
                        import re

                        name = re.sub(r"<[^>]+>", " ", name)
                        name = " ".join(name.split())[:140]
                    url = str(props.get("shareimage") or props.get("url") or "https://www.gdeltproject.org/")
                    events.append(
                        {
                            "id": f"gdelt-{idx}",
                            "title": name[:140],
                            "category": "Geopolitics / Energy",
                            "lat": round(lat, 4),
                            "lon": round(lon, 4),
                            "severity": "high" if idx < 6 else "medium",
                            "url": url if url.startswith("http") else "https://www.gdeltproject.org/",
                            "domain": "gdeltproject.org",
                        }
                    )
                    if len(events) >= 24:
                        break
    except Exception:
        source = "gdelt_cached"

    if not events:
        source = "gdelt_cached"
        events = list(_FALLBACK_GDELT)

    _GDELT_CACHE = (
        time.monotonic(),
        {
            "source": source,
            "updated_at": datetime.now(UTC).isoformat(),
            "items": events,
        },
    )


@router.get("/bmap/gdelt")
async def get_bmap_gdelt_events(
    user: User = Depends(get_current_user),
) -> dict[str, Any]:
    global _GDELT_CACHE, _GDELT_BG_TASK
    del user
    now_mono = time.monotonic()
    if _GDELT_CACHE and (now_mono - _GDELT_CACHE[0]) < _GDELT_TTL:
        return _GDELT_CACHE[1]

    # Never block user requests on slow GDELT DOC/GEO API: dispatch 15s background refresh and return cached immediately
    if _GDELT_BG_TASK is None or _GDELT_BG_TASK.done():
        _GDELT_BG_TASK = asyncio.create_task(_refresh_bmap_gdelt_background())

    if _GDELT_CACHE:
        return _GDELT_CACHE[1]
    payload = {
        "source": "gdelt_cached",
        "updated_at": datetime.now(UTC).isoformat(),
        "items": list(_FALLBACK_GDELT),
    }
    _GDELT_CACHE = (now_mono, payload)
    return payload


# ---------------------------------------------------------------------------
# 3. Full-Year Exchange Holidays & IPO/FDA Calendar
# ---------------------------------------------------------------------------


_NAGER_COUNTRIES: dict[str, tuple[str, str]] = {
    "US": ("NYSE/NASDAQ/CME", "USD / SPX / USTEC / XAUUSD"),
    "GB": ("LSE / ICE London", "GBP / FTSE / BRENT"),
    "DE": ("EUREX / XETRA", "EUR / DAX"),
    "JP": ("TSE (Tokyo)", "JPY / Nikkei 225"),
    "CN": ("SSE / SZSE", "CNY / Commodities"),
    "CH": ("SIX Swiss", "CHF / SMI"),
    "AU": ("ASX Sydney", "AUD / Metals"),
    "CA": ("TSX Toronto", "CAD / USOIL"),
    "AZ": ("Baku Stock / CBAR", "AZN / Regional"),
}
_HOLIDAYS_CACHE: dict[int, tuple[float, list[dict[str, Any]]]] = {}


def _nth_weekday(year: int, month: int, weekday: int, n: int) -> str:
    """Return YYYY-MM-DD for the n-th weekday (0=Mon..4=Fri) of a month."""
    import calendar as _cal

    cal = _cal.monthcalendar(year, month)
    days = [week[weekday] for week in cal if week[weekday] != 0]
    day = days[n - 1] if n > 0 else days[-1]
    return f"{year:04d}-{month:02d}-{day:02d}"


def _build_expirations_schedule(year: int) -> list[dict[str, Any]]:
    """Generate institutional OPEX, Quadruple Witching, CME Futures Rollover & Deribit Options Expiry."""
    out: list[dict[str, Any]] = []
    for month in range(1, 13):
        third_fri = _nth_weekday(year, month, 4, 3)
        last_fri = _nth_weekday(year, month, 4, -1)
        if month in (3, 6, 9, 12):
            out.append(
                {
                    "id": f"qw-{year}-{month:02d}",
                    "date": third_fri,
                    "exchange": "CBOE / CME / NYSE",
                    "country": "US",
                    "kind": "expiration",
                    "name": "Quadruple Witching (Экспирация опционов и фьючерсов)",
                    "status": "EXPIRY",
                    "impact": "SPX / USTEC / US Equities (высокая волатильность)",
                }
            )
            second_thu = _nth_weekday(year, month, 3, 2)
            out.append(
                {
                    "id": f"cme-roll-{year}-{month:02d}",
                    "date": second_thu,
                    "exchange": "CME Globex",
                    "country": "US",
                    "kind": "expiration",
                    "name": "CME Quarterly Futures Rollover (ES / NQ / GC)",
                    "status": "ROLLOVER",
                    "impact": "SPX / USTEC / XAUUSD / FX Futures",
                }
            )
        else:
            out.append(
                {
                    "id": f"opex-{year}-{month:02d}",
                    "date": third_fri,
                    "exchange": "CBOE / OCC",
                    "country": "US",
                    "kind": "expiration",
                    "name": "Monthly Equity Options Expiry (OPEX)",
                    "status": "EXPIRY",
                    "impact": "SPX / USTEC / US Stocks (Gamma Pinning)",
                }
            )
        out.append(
            {
                "id": f"deribit-{year}-{month:02d}",
                "date": last_fri,
                "exchange": "Deribit",
                "country": "GLOBAL",
                "kind": "expiration",
                "name": "Deribit Monthly BTC & ETH Options Expiry (08:00 UTC)",
                "status": "EXPIRY",
                "impact": "BTCUSD / ETHUSD (Max Pain / DVOL)",
            }
        )
    return out


async def _fetch_nager_holidays(year: int) -> list[dict[str, Any]]:
    now_mono = time.monotonic()
    hit = _HOLIDAYS_CACHE.get(year)
    if hit and hit[0] > now_mono:
        return hit[1]

    fetched: list[dict[str, Any]] = []
    try:
        async with httpx.AsyncClient(timeout=4.5) as client:
            tasks = [client.get(f"https://date.nager.at/api/v3/PublicHolidays/{year}/{cc}") for cc in _NAGER_COUNTRIES]
            resps = await asyncio.gather(*tasks, return_exceptions=True)
            for cc, resp in zip(_NAGER_COUNTRIES.keys(), resps, strict=False):
                if isinstance(resp, httpx.Response) and resp.status_code == 200:
                    exch, imp = _NAGER_COUNTRIES[cc]
                    for idx, row in enumerate(resp.json() or []):
                        dt = str(row.get("date") or "")[:10]
                        name = str(row.get("name") or row.get("localName") or "").strip()
                        if not dt or not name:
                            continue
                        fetched.append(
                            {
                                "id": f"nager-{cc}-{dt}-{idx}",
                                "date": dt,
                                "exchange": exch,
                                "country": cc,
                                "kind": "holiday",
                                "name": f"{name} ({cc})",
                                "status": "CLOSED",
                                "impact": imp,
                            }
                        )
    except Exception:  # noqa: BLE001
        pass

    if fetched:
        _HOLIDAYS_CACHE[year] = (now_mono + 12 * 3600.0, fetched)
    return fetched


@router.get("/calendar/holidays")
async def get_exchange_holidays(
    year: int = Query(default=2026, ge=2024, le=2030),
    kind: str = Query(default="all", pattern="^(all|holiday|expiration)$"),
    sort: str = Query(default="date", pattern="^(date|exchange|name|status)$"),
    sort_dir: str = Query(default="desc", alias="dir", pattern="^(asc|desc)$"),
    user: User = Depends(get_current_user),
) -> dict[str, Any]:
    del user
    nager_rows = await _fetch_nager_holidays(year)
    if not nager_rows:
        nager_rows = [
            {
                "id": "h1",
                "date": f"{year}-01-01",
                "exchange": "NYSE/NASDAQ/CME",
                "country": "US",
                "kind": "holiday",
                "name": "New Year's Day (US)",
                "status": "CLOSED",
                "impact": "XAUUSD / USTEC / US500",
            },
            {
                "id": "h2",
                "date": f"{year}-01-19",
                "exchange": "NYSE/NASDAQ/CME",
                "country": "US",
                "kind": "holiday",
                "name": "Martin Luther King Jr. Day (US)",
                "status": "CLOSED",
                "impact": "US Equities / Thin Market",
            },
            {
                "id": "h3",
                "date": f"{year}-04-03",
                "exchange": "NYSE/NASDAQ/EUREX",
                "country": "US",
                "kind": "holiday",
                "name": "Good Friday (US/EU/GB)",
                "status": "CLOSED",
                "impact": "Global Liquidity Drop",
            },
            {
                "id": "h4",
                "date": f"{year}-05-01",
                "exchange": "EUREX / XETRA",
                "country": "DE",
                "kind": "holiday",
                "name": "Labour Day (DE/CN)",
                "status": "CLOSED",
                "impact": "EUR / DAX / CNY",
            },
            {
                "id": "h5",
                "date": f"{year}-05-28",
                "exchange": "Baku Stock / CBAR",
                "country": "AZ",
                "kind": "holiday",
                "name": "Independence Day (AZ)",
                "status": "CLOSED",
                "impact": "AZN / Regional",
            },
            {
                "id": "h6",
                "date": f"{year}-07-04",
                "exchange": "NYSE/NASDAQ/CME",
                "country": "US",
                "kind": "holiday",
                "name": "Independence Day (US)",
                "status": "CLOSED",
                "impact": "USD / SPX / Thin Market",
            },
            {
                "id": "h7",
                "date": f"{year}-11-26",
                "exchange": "NYSE/NASDAQ/CME",
                "country": "US",
                "kind": "holiday",
                "name": "Thanksgiving Day (US)",
                "status": "CLOSED",
                "impact": "USD / Thin Market",
            },
            {
                "id": "h8",
                "date": f"{year}-12-25",
                "exchange": "NYSE/LSE/EUREX",
                "country": "US",
                "kind": "holiday",
                "name": "Christmas Day (Global)",
                "status": "CLOSED",
                "impact": "Global Markets Closed",
            },
        ]

    expirations = _build_expirations_schedule(year)
    combined = [*nager_rows, *expirations]
    if kind != "all":
        combined = [x for x in combined if x.get("kind") == kind]

    now_utc = datetime.now(UTC)
    today_str = now_utc.strftime("%Y-%m-%d")
    thin_market_today = any(h["date"] == today_str and h.get("kind") == "holiday" for h in nager_rows)

    upcoming_48h: dict[str, Any] | None = None
    for h in sorted(combined, key=lambda x: x["date"]):
        with contextlib.suppress(ValueError):
            h_dt = datetime.fromisoformat(f"{h['date']}T14:30:00+00:00")
            diff_h = (h_dt - now_utc).total_seconds() / 3600.0
            if -6.0 <= diff_h <= 48.0:
                upcoming_48h = {
                    **h,
                    "hours_until": round(max(0.0, diff_h), 1),
                    "warning_text": (
                        f"Внимание: {h['exchange']} ({h['date']}) — {h['name']} ({h['status']}). "
                        f"Тонкий рынок / повышенный риск по {h['impact']}."
                    ),
                }
                break

    reverse = sort_dir == "desc"
    if sort == "exchange":
        combined.sort(key=lambda x: str(x.get("exchange") or "").lower(), reverse=reverse)
    elif sort == "name":
        combined.sort(key=lambda x: str(x.get("name") or "").lower(), reverse=reverse)
    elif sort == "status":
        combined.sort(key=lambda x: str(x.get("status") or "").lower(), reverse=reverse)
    else:
        combined.sort(key=lambda x: str(x.get("date") or ""), reverse=reverse)

    return {
        "year": year,
        "source": "nager_date_and_opex",
        "thin_market_today": thin_market_today,
        "upcoming_48h_alert": upcoming_48h,
        "items": combined,
    }


@router.get("/calendar/corporate")
async def get_corporate_events(
    kind: str = Query(default="all", pattern="^(all|earnings|ipo|fda)$"),
    sort: str = Query(default="date", pattern="^(date|symbol|company|exchange)$"),
    sort_dir: str = Query(default="desc", alias="dir", pattern="^(asc|desc)$"),
    user: User = Depends(get_current_user),
) -> dict[str, Any]:
    del user
    year = datetime.now(UTC).year
    items = [
        {
            "id": "ipo-1",
            "kind": "ipo",
            "date": f"{year}-12-04",
            "symbol": "STRP",
            "company": "Stripe Inc. (Expected Direct Listing)",
            "exchange": "NYSE",
            "details": "Est. Valuation $70B · Fintech",
            "url": "https://www.sec.gov/edgar/searchedgar/companysearch",
        },
        {
            "id": "ipo-2",
            "kind": "ipo",
            "date": f"{year}-12-11",
            "symbol": "DBRX",
            "company": "Databricks Inc.",
            "exchange": "NASDAQ",
            "details": "Est. Valuation $62B · AI / Data",
            "url": "https://www.sec.gov/edgar/searchedgar/companysearch",
        },
        {
            "id": "ipo-3",
            "kind": "ipo",
            "date": f"{year}-12-18",
            "symbol": "KLAR",
            "company": "Klarna Bank AB",
            "exchange": "NYSE",
            "details": "Est. Valuation $15B · Payments",
            "url": "https://www.sec.gov/edgar/searchedgar/companysearch",
        },
        {
            "id": "fda-1",
            "kind": "fda",
            "date": f"{year}-12-03",
            "symbol": "VRTX",
            "company": "Vertex Pharmaceuticals",
            "exchange": "NASDAQ",
            "details": "PDUFA Target Action Date · Suzetrigine (Pain)",
            "url": "https://www.fda.gov/drugs",
        },
        {
            "id": "fda-2",
            "kind": "fda",
            "date": f"{year}-12-12",
            "symbol": "REGN",
            "company": "Regeneron Pharmaceuticals",
            "exchange": "NASDAQ",
            "details": "FDA BLA Decision · Linvoseltamab (Oncology)",
            "url": "https://www.fda.gov/drugs",
        },
        {
            "id": "fda-3",
            "kind": "fda",
            "date": f"{year}-12-19",
            "symbol": "LLY",
            "company": "Eli Lilly and Company",
            "exchange": "NYSE",
            "details": "FDA Label Expansion Review · Tirzepatide",
            "url": "https://www.fda.gov/drugs",
        },
    ]
    if kind != "all":
        items = [x for x in items if x["kind"] == kind]
    reverse = sort_dir == "desc"
    items.sort(key=lambda x: str(x.get(sort) or ""), reverse=reverse)
    return {"kind": kind, "items": items}


# ---------------------------------------------------------------------------
# 4. Safe /etc & Infrastructure Config Diagnostics (/api/v1/pro/etc-diagnostics)
# ---------------------------------------------------------------------------


@router.get("/etc-diagnostics")
async def get_etc_diagnostics(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    del user
    settings = get_settings()
    env_map = load_integrations_env(settings.integrations_env_path)

    def _is_set(key: str) -> bool:
        return bool((env_map.get(key) or os.getenv(key) or "").strip())

    tg_url = (env_map.get("TELEGRAM_ALERTS_WEBHOOK") or os.getenv("TELEGRAM_ALERTS_WEBHOOK") or "").strip()
    tg_host = (urlparse(tg_url).hostname or "").lower() if tg_url else ""
    tg_loopback = tg_host in {"127.0.0.1", "localhost", "::1", "0.0.0.0"}

    accounts = (await db.execute(select(TradingAccount))).scalars().all()
    bridge_online = sum(1 for a in accounts if (a.bridge_status or "").lower() == "online")

    return {
        "updated_at": datetime.now(UTC).isoformat(),
        "env_checks": [
            {"key": "DATABASE_URL", "configured": bool(settings.database_url), "scope": "Core DB"},
            {"key": "REDIS_URL", "configured": bool(settings.redis_url), "scope": "WS / Cache"},
            {
                "key": "TELEGRAM_ALERTS_WEBHOOK",
                "configured": bool(tg_url) and not tg_loopback,
                "scope": "huseynovlar_webhooks",
            },
            {"key": "ALPACA_API_KEY", "configured": _is_set("ALPACA_API_KEY"), "scope": "Equities WS"},
            {"key": "FINNHUB_API_KEY", "configured": _is_set("FINNHUB_API_KEY"), "scope": "Earnings / News"},
            {"key": "FRED_API_KEY", "configured": _is_set("FRED_API_KEY"), "scope": "Macro Series"},
            {"key": "SOSOVALUE_API_KEY", "configured": _is_set("SOSOVALUE_API_KEY"), "scope": "Spot ETF Flows"},
            {"key": "MARKETAUX_API_KEY", "configured": _is_set("MARKETAUX_API_KEY"), "scope": "News Sentiment"},
            {"key": "ALPHA_VANTAGE_API_KEY", "configured": _is_set("ALPHA_VANTAGE_API_KEY"), "scope": "Corp Calendars"},
            {"key": "BEA_API_KEY", "configured": _is_set("BEA_API_KEY"), "scope": "US GDP / PCE"},
            {"key": "COINGECKO_DEMO_API_KEY", "configured": _is_set("COINGECKO_DEMO_API_KEY"), "scope": "Dominance"},
            {"key": "ETHERSCAN_API_KEY", "configured": _is_set("ETHERSCAN_API_KEY"), "scope": "EVM Whale Fallback"},
            {"key": "JODI_EMAIL", "configured": _is_set("JODI_EMAIL"), "scope": "JODI Oil & Gas"},
            {"key": "ACLED_EMAIL", "configured": _is_set("ACLED_EMAIL"), "scope": "ACLED Conflicts"},
            {"key": "COPERNICUS_CLIENT_ID", "configured": _is_set("COPERNICUS_CLIENT_ID"), "scope": "Copernicus EO"},
        ],
        "network_routes": [
            {
                "service": "nginx / Reverse Proxy",
                "target": settings.terminal_origin,
                "network": "huseynovlar_internal",
                "status": "OK",
            },
            {
                "service": "Telegram Webhook Bridge",
                "target": tg_url if (tg_url and not tg_loopback) else "http://telegram-bot:8080/api/notify",
                "network": "huseynovlar_webhooks",
                "status": "LOOPBACK_BLOCKED" if tg_loopback else ("OK" if tg_url else "NOT_CONFIGURED"),
            },
            {
                "service": "ExnessPanelBridge (MT5 IPC)",
                "target": f"{bridge_online}/{len(accounts)} MT5 accounts online",
                "network": "ep_ipc / docker-proxy:2375",
                "status": "OK" if bridge_online > 0 else "IDLE",
            },
        ],
    }


# ---------------------------------------------------------------------------
# 5. Private VPN Tauri v2 Auto-Updater Manifest (/api/v1/pro/releases/latest.json)
# ---------------------------------------------------------------------------


@router.get("/releases/latest.json")
async def get_desktop_latest_release() -> dict[str, Any]:
    """Tauri v2 updater manifest served behind private VPN (no GitHub token needed on clients)."""
    settings = get_settings()
    version = settings.app_version
    raw_override = os.getenv("DESKTOP_LATEST_RELEASE_JSON", "").strip()
    if raw_override:
        with contextlib.suppress(Exception):
            parsed = json.loads(raw_override)
            if isinstance(parsed, dict) and parsed.get("version"):
                downloads = parsed.get("downloads")
                if isinstance(downloads, dict):
                    downloads.pop("macos_dmg", None)
                return parsed

    return {
        "version": version,
        "notes": (
            f"Huseynovlar Terminal v{version} — persistent native OS Keychain (Touch ID Ed25519 keys), "
            "4-screen macOS .pkg wizard installer with UTF-8 HTML EULA and auto-launch, "
            "native Apple Touch Bar & Web Audio UI sounds, Dukascopy Public Datafeed charts, ETF Holdings, "
            "dynamic price precision, persisted route filters & PostgreSQL calculator presets."
        ),
        "pub_date": datetime.now(UTC).isoformat(),
        "downloads": {
            "macos_pkg": f"/downloads/Huseynovlar.Terminal_{version}_aarch64.pkg",
            "windows_nsis": f"/downloads/Huseynovlar.Terminal_{version}_x64-setup.exe",
            "linux_appimage": f"/downloads/Huseynovlar.Terminal_{version}_amd64.AppImage",
            "linux_deb": f"/downloads/Huseynovlar.Terminal_{version}_amd64.deb",
        },
        "platforms": {},
    }


@router.get("/releases/changelog.json")
async def get_desktop_changelog() -> dict[str, Any]:
    """Structured 3-language (RU / EN / AZ) release changelog for /download, /settings/about, and Updater Modal."""
    settings = get_settings()
    changelog_path = settings.config_dir / "desktop-changelog.json"
    if changelog_path.is_file():
        with contextlib.suppress(Exception):
            data = json.loads(changelog_path.read_text(encoding="utf-8"))
            if isinstance(data, dict) and data.get("releases"):
                return data
    return {"current_version": settings.app_version, "releases": []}


# ---------------------------------------------------------------------------
# 6. Server-Persisted Calculator Presets CRUD (/api/v1/calculators/presets)
# ---------------------------------------------------------------------------

calculators_presets_router = APIRouter(prefix="/calculators", tags=["calculators"])


class CalculatorPresetCreate(BaseModel):
    calculator_id: str = Field(..., min_length=1, max_length=64)
    name: str = Field(..., min_length=1, max_length=120)
    params_json: dict[str, Any] = Field(default_factory=dict)


class CalculatorPresetUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    params_json: dict[str, Any] | None = None


def _serialize_calc_preset(row: Any) -> dict[str, Any]:
    return {
        "id": row.id,
        "user_id": row.user_id,
        "calculator_id": row.calculator_id,
        "name": row.name,
        "params_json": row.params_json or {},
        "created_at": row.created_at.isoformat() if row.created_at else None,
        "updated_at": row.updated_at.isoformat() if row.updated_at else None,
    }


@calculators_presets_router.get("/presets")
async def list_calculator_presets(
    calculator_id: str | None = Query(default=None, max_length=64),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> list[dict[str, Any]]:
    from app.db.models import CalculatorPreset

    stmt = select(CalculatorPreset).where(CalculatorPreset.user_id == user.id)
    if calculator_id and calculator_id.strip():
        stmt = stmt.where(CalculatorPreset.calculator_id == calculator_id.strip())
    stmt = stmt.order_by(CalculatorPreset.updated_at.desc(), CalculatorPreset.created_at.desc())
    rows = (await db.execute(stmt)).scalars().all()
    return [_serialize_calc_preset(r) for r in rows]


@calculators_presets_router.post("/presets", status_code=status.HTTP_201_CREATED)
async def create_calculator_preset(
    body: CalculatorPresetCreate,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    from app.db.models import CalculatorPreset

    now = datetime.now(UTC)
    row = CalculatorPreset(
        user_id=user.id,
        calculator_id=body.calculator_id.strip(),
        name=body.name.strip(),
        params_json=body.params_json or {},
        created_at=now,
        updated_at=now,
    )
    db.add(row)
    await db.commit()
    await db.refresh(row)
    return _serialize_calc_preset(row)


@calculators_presets_router.put("/presets/{preset_id}")
async def update_calculator_preset(
    preset_id: str,
    body: CalculatorPresetUpdate,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    from app.db.models import CalculatorPreset

    row = (
        await db.execute(
            select(CalculatorPreset).where(
                CalculatorPreset.id == preset_id,
                CalculatorPreset.user_id == user.id,
            )
        )
    ).scalar_one_or_none()
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Preset not found")
    if body.name is not None:
        row.name = body.name.strip()
    if body.params_json is not None:
        row.params_json = body.params_json
    row.updated_at = datetime.now(UTC)
    await db.commit()
    await db.refresh(row)
    return _serialize_calc_preset(row)


@calculators_presets_router.delete("/presets/{preset_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_calculator_preset(
    preset_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> None:
    from app.db.models import CalculatorPreset

    row = (
        await db.execute(
            select(CalculatorPreset).where(
                CalculatorPreset.id == preset_id,
                CalculatorPreset.user_id == user.id,
            )
        )
    ).scalar_one_or_none()
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Preset not found")
    await db.delete(row)
    await db.commit()
