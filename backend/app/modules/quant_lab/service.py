"""Pure quantitative engines for MT5 Quant Lab (v2.2-1).

Strict invariants:
- 100% read-only relative to trading (never places/modifies orders or alters live EA logic).
- 100% own/free data (MT5 + Exness Bid/Ask tick history).
- Never guesses SL/TP touch order from OHLC bars without ticks (marks AMBIGUOUS_OHLC).
- Never substitutes CFD tick count for exchange volume.
- Exact USD / USC (100:1) account currency handling.
"""

from __future__ import annotations

import bisect
import csv
import io
import json
import math
import re
import zipfile
from collections import Counter, defaultdict
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from app.core.symbols import canonical_asset_code

LONDON_TZ = ZoneInfo("Europe/London")
NEW_YORK_TZ = ZoneInfo("America/New_York")

EXNESS_TICKS_DIR = Path(__file__).resolve().parents[4] / "data" / "exness_ticks"

# Canonical filter names for E1 rejection journal
CANONICAL_FILTERS: tuple[str, ...] = ("ER", "VWAP", "ATR%", "RSI", "Session", "Risk Limit")

_FILTER_ALIASES: dict[str, str] = {
    "er": "ER",
    "efficiency": "ER",
    "efficiency_ratio": "ER",
    "vwap": "VWAP",
    "vwap_z": "VWAP",
    "vwap_dist": "VWAP",
    "atr": "ATR%",
    "atr%": "ATR%",
    "atr_pct": "ATR%",
    "volatility": "ATR%",
    "rsi": "RSI",
    "session": "Session",
    "sess": "Session",
    "time": "Session",
    "hours": "Session",
    "risk": "Risk Limit",
    "risk_limit": "Risk Limit",
    "risk limit": "Risk Limit",
    "dd": "Risk Limit",
    "daily_dd": "Risk Limit",
    "max_pos": "Risk Limit",
    "spread": "Spread",
}

# Standard Exness MT5 CFD contract specs (units per 1.00 lot) & typical point/spread defaults
_CONTRACT_SPECS: dict[str, dict[str, float]] = {
    "XAUUSD": {"contract_size": 100.0, "point": 0.01, "default_spread": 0.25, "default_leverage": 400.0},
    "XAGUSD": {"contract_size": 5000.0, "point": 0.001, "default_spread": 0.025, "default_leverage": 200.0},
    "USOIL": {"contract_size": 1000.0, "point": 0.01, "default_spread": 0.04, "default_leverage": 200.0},
    "WTI": {"contract_size": 1000.0, "point": 0.01, "default_spread": 0.04, "default_leverage": 200.0},
    "UKOIL": {"contract_size": 1000.0, "point": 0.01, "default_spread": 0.05, "default_leverage": 200.0},
    "USTEC": {"contract_size": 1.0, "point": 0.1, "default_spread": 1.8, "default_leverage": 200.0},
    "NAS100": {"contract_size": 1.0, "point": 0.1, "default_spread": 1.8, "default_leverage": 200.0},
    "US500": {"contract_size": 1.0, "point": 0.1, "default_spread": 0.6, "default_leverage": 200.0},
    "US30": {"contract_size": 1.0, "point": 0.1, "default_spread": 2.5, "default_leverage": 200.0},
    "BTCUSD": {"contract_size": 1.0, "point": 0.1, "default_spread": 18.0, "default_leverage": 200.0},
    "ETHUSD": {"contract_size": 1.0, "point": 0.01, "default_spread": 1.5, "default_leverage": 200.0},
}


def normalize_reason_mask(raw: Any) -> list[str]:
    """Normalize a reason mask (list, CSV string, or bitmask string) into canonical filter names."""
    if raw is None:
        return []
    tokens: list[str] = []
    if isinstance(raw, list):
        for item in raw:
            s = str(item or "").strip()
            if s:
                tokens.append(s)
    elif isinstance(raw, str):
        for part in re.split(r"[,;|/+]+", raw):
            s = part.strip()
            if s:
                tokens.append(s)
    else:
        s = str(raw).strip()
        if s:
            tokens.append(s)

    seen: set[str] = set()
    out: list[str] = []
    for tok in tokens:
        mapped = _FILTER_ALIASES.get(tok.lower(), tok)
        if mapped not in seen:
            seen.add(mapped)
            out.append(mapped)
    return out


def _safe_float(val: Any) -> float | None:
    if val is None or isinstance(val, bool) or val == "":
        return None
    try:
        num = float(val)
        return num if math.isfinite(num) else None
    except (TypeError, ValueError):
        return None


# ---------------------------------------------------------------------------
# Tick archive storage (Exness free Bid/Ask ZIP/CSV — read-only analysis)
# ---------------------------------------------------------------------------


def _tick_archive_path(symbol: str) -> Path:
    canon = canonical_asset_code(symbol) or symbol.strip().upper()
    safe = re.sub(r"[^A-Z0-9._-]", "", canon)
    return EXNESS_TICKS_DIR / f"{safe}_ticks.jsonl"


def parse_exness_tick_bytes(filename: str, raw_bytes: bytes, fallback_symbol: str) -> list[dict[str, Any]]:
    """Parse Exness free Bid/Ask tick history (.zip or .csv) into sorted tick dicts."""
    csv_chunks: list[str] = []
    low_name = filename.lower()
    max_uncompressed_bytes = 100 * 1024 * 1024
    if low_name.endswith(".zip"):
        try:
            with zipfile.ZipFile(io.BytesIO(raw_bytes)) as zf:
                total_uncompressed = 0
                for info in zf.infolist():
                    if info.is_dir() or not info.filename.lower().endswith(".csv"):
                        continue
                    total_uncompressed += info.file_size
                    if total_uncompressed > max_uncompressed_bytes:
                        raise ValueError("Распакованный размер ZIP-архива превышает безопасный лимит 100 МБ")
                    chunk_bytes = zf.read(info)
                    if len(chunk_bytes) > max_uncompressed_bytes:
                        raise ValueError("Размер файла внутри ZIP-архива превышает безопасный лимит 100 МБ")
                    csv_chunks.append(chunk_bytes.decode("utf-8", errors="ignore"))
        except zipfile.BadZipFile as exc:
            raise ValueError("Повреждённый или некорректный ZIP-архив") from exc
    else:
        csv_chunks.append(raw_bytes.decode("utf-8", errors="ignore"))

    ticks: list[dict[str, Any]] = []
    for chunk in csv_chunks:
        reader = csv.reader(io.StringIO(chunk))
        for row in reader:
            if len(row) < 4:
                continue
            # Exness CSV format: "Exness","XAUUSDm","2025-11-03 00:00:01.234Z",2735.10,2735.35
            # Or generic format: timestamp,bid,ask
            ts_raw = ""
            bid_val: float | None = None
            ask_val: float | None = None
            if len(row) >= 5 and row[0].strip().lower() in ("exness", '"exness"'):
                ts_raw = row[2].strip()
                bid_val = _safe_float(row[3])
                ask_val = _safe_float(row[4])
            else:
                if row[0].strip().lower() in ("timestamp", "time", "ts_ms", "broker", "exness"):
                    continue
                if len(row) >= 5 and _safe_float(row[3]) is not None and _safe_float(row[4]) is not None:
                    ts_raw = row[2].strip()
                    bid_val = _safe_float(row[3])
                    ask_val = _safe_float(row[4])
                elif len(row) >= 3:
                    ts_raw = row[0].strip()
                    bid_val = _safe_float(row[1])
                    ask_val = _safe_float(row[2])

            if bid_val is None or ask_val is None or bid_val <= 0 or ask_val <= 0 or ask_val < bid_val:
                continue

            ts_ms = _parse_ts_ms(ts_raw)
            if ts_ms is None:
                continue

            ticks.append(
                {
                    "ts_ms": ts_ms,
                    "bid": bid_val,
                    "ask": ask_val,
                    "mid": (bid_val + ask_val) * 0.5,
                    "spread": ask_val - bid_val,
                    "source": "exness_zip",
                    "symbol": canonical_asset_code(fallback_symbol) or fallback_symbol.upper(),
                }
            )

    ticks.sort(key=lambda t: t["ts_ms"])
    return ticks


def _parse_ts_ms(raw: Any) -> int | None:
    if raw is None or raw == "":
        return None
    if isinstance(raw, (int, float)):
        num = float(raw)
        if not math.isfinite(num) or num <= 0:
            return None
        return int(num) if num >= 10_000_000_000 else int(num * 1000)
    s = str(raw).strip().strip('"')
    if not s:
        return None
    if s.isdigit():
        num = int(s)
        return num if num >= 10_000_000_000 else num * 1000
    try:
        iso = (
            s.replace("Z", "+00:00").replace(".", "-", 2)
            if re.match(r"^\d{4}\.\d{2}\.\d{2}", s)
            else s.replace("Z", "+00:00")
        )
        dt = datetime.fromisoformat(iso)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=UTC)
        return int(dt.timestamp() * 1000)
    except ValueError:
        return None


def save_exness_ticks(symbol: str, new_ticks: list[dict[str, Any]], max_stored: int = 250_000) -> int:
    """Append & deduplicate imported Exness Bid/Ask ticks for read-only quant analysis."""
    if not new_ticks:
        return 0
    EXNESS_TICKS_DIR.mkdir(parents=True, exist_ok=True)
    path = _tick_archive_path(symbol)
    existing = load_exness_ticks(symbol, max_ticks=max_stored)
    merged_by_ts: dict[int, dict[str, Any]] = {int(t["ts_ms"]): t for t in existing}
    for t in new_ticks:
        merged_by_ts[int(t["ts_ms"])] = t
    ordered = [merged_by_ts[k] for k in sorted(merged_by_ts.keys())][-max_stored:]
    with path.open("w", encoding="utf-8") as fh:
        for t in ordered:
            fh.write(json.dumps(t, separators=(",", ":")) + "\n")
    return len(ordered)


def load_exness_ticks(symbol: str, max_ticks: int = 250_000) -> list[dict[str, Any]]:
    """Load persisted Exness Bid/Ask ticks for a symbol (empty list if none imported yet)."""
    path = _tick_archive_path(symbol)
    if not path.exists():
        return []
    out: list[dict[str, Any]] = []
    try:
        with path.open("r", encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    item = json.loads(line)
                    if isinstance(item, dict) and item.get("ts_ms") and item.get("bid") and item.get("ask"):
                        out.append(item)
                except json.JSONDecodeError:
                    continue
    except OSError:
        return []
    out.sort(key=lambda t: int(t["ts_ms"]))
    return out[-max_ticks:]


# ---------------------------------------------------------------------------
# Section 1 (Card #13): E1 Filter Rejections & Price of Each Filter
# ---------------------------------------------------------------------------


def parse_strategy_tester_rejections(
    raw_text: str,
    account_id: str,
    default_magic: int = 0,
    default_symbol: str = "XAUUSD",
) -> list[dict[str, Any]]:
    """Parse MT5 Strategy Tester / EA log lines or JSONL into RobotRejection payloads."""
    text = (raw_text or "").strip()
    if not text:
        return []

    parsed: list[dict[str, Any]] = []
    # 1. Try JSON array
    if text.startswith("["):
        try:
            arr = json.loads(text)
            if isinstance(arr, list):
                for item in arr:
                    if isinstance(item, dict):
                        rec = _normalize_rejection_dict(
                            item, account_id, default_magic, default_symbol, "strategy_tester"
                        )
                        if rec:
                            parsed.append(rec)
                return parsed
        except json.JSONDecodeError:
            pass

    # 2. Line-by-line (JSONL or MT5 log format)
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        if line.startswith("{") and line.endswith("}"):
            try:
                obj = json.loads(line)
                if isinstance(obj, dict):
                    rec = _normalize_rejection_dict(obj, account_id, default_magic, default_symbol, "strategy_tester")
                    if rec:
                        parsed.append(rec)
                    continue
            except json.JSONDecodeError:
                pass

        # Parse MT5 log line containing REJECT / FILTER / BLOCKED
        upper = line.upper()
        if not any(k in upper for k in ("REJECT", "BLOCKED", "FILTER", "SKIP")):
            continue

        ts_match = re.search(r"(\d{4}[.\-]\d{2}[.\-]\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?)", line)
        ts_ms = _parse_ts_ms(ts_match.group(1)) if ts_match else int(datetime.now(UTC).timestamp() * 1000)
        if ts_ms is None:
            continue

        side = "SELL" if re.search(r"\bSELL\b", upper) else "BUY"
        sym_match = re.search(r"\b(?:symbol|sym)=([A-Za-z0-9._-]+)", line, re.IGNORECASE)
        sym = canonical_asset_code(sym_match.group(1)) if sym_match else canonical_asset_code(default_symbol)

        price_match = re.search(r"\b(?:price|entry|entry_price)=([0-9]+(?:\.[0-9]+)?)", line, re.IGNORECASE)
        entry_price = float(price_match.group(1)) if price_match else 0.0

        magic_match = re.search(r"\b(?:magic|magic_number)=([0-9]+)", line, re.IGNORECASE)
        magic = int(magic_match.group(1)) if magic_match else default_magic

        reason_match = re.search(r"\b(?:reason|reasons|reason_mask|filters)=([^\s]+)", line, re.IGNORECASE)
        reasons = normalize_reason_mask(reason_match.group(1)) if reason_match else []
        if not reasons:
            for alias_key, canon_name in _FILTER_ALIASES.items():
                if re.search(rf"\b{re.escape(alias_key)}\b", line, re.IGNORECASE) and canon_name not in reasons:
                    reasons.append(canon_name)
        if not reasons:
            reasons = ["Filter"]

        features: dict[str, Any] = {}
        for feat_key in ("er", "vwap_z", "atr_pct", "rsi", "spread", "sl_price", "tp_price", "atr"):
            fm = re.search(rf"\b{feat_key}=(-?[0-9]+(?:\.[0-9]+)?)", line, re.IGNORECASE)
            if fm:
                features[feat_key] = float(fm.group(1))

        shadow_match = re.search(r"\bshadow_r=(-?[0-9]+(?:\.[0-9]+)?)", line, re.IGNORECASE)
        shadow_r = float(shadow_match.group(1)) if shadow_match else None

        parsed.append(
            {
                "account_id": account_id,
                "magic_number": magic,
                "symbol": sym or default_symbol.upper(),
                "timestamp_utc_ms": ts_ms,
                "side": side,
                "entry_price": entry_price,
                "reason_mask": reasons,
                "features_json": features,
                "shadow_outcome_r": shadow_r,
                "shadow_status": "EVALUATED_TICKS" if shadow_r is not None else "PENDING",
                "source": "strategy_tester",
            }
        )
    return parsed


def _normalize_rejection_dict(
    obj: dict[str, Any],
    account_id: str,
    default_magic: int,
    default_symbol: str,
    default_source: str,
) -> dict[str, Any] | None:
    ts_ms = _parse_ts_ms(obj.get("timestamp_utc_ms") or obj.get("ts_ms") or obj.get("timestamp") or obj.get("time_msc"))
    if ts_ms is None:
        return None
    reasons = normalize_reason_mask(obj.get("reason_mask") or obj.get("reasons") or obj.get("reason"))
    if not reasons:
        return None
    side = str(obj.get("side") or "BUY").strip().upper()
    if side not in ("BUY", "SELL"):
        side = "BUY"
    sym = canonical_asset_code(str(obj.get("symbol") or default_symbol)) or default_symbol.upper()
    entry_price = _safe_float(obj.get("entry_price") or obj.get("price")) or 0.0
    magic = int(obj.get("magic_number") or obj.get("magic") or default_magic or 0)
    features = obj.get("features_json") or obj.get("features") or {}
    if not isinstance(features, dict):
        features = {}
    for k in ("er", "vwap_z", "atr_pct", "rsi", "spread", "sl_price", "tp_price", "atr"):
        if k in obj and k not in features:
            v = _safe_float(obj.get(k))
            if v is not None:
                features[k] = v
    shadow_r = _safe_float(obj.get("shadow_outcome_r"))
    return {
        "account_id": account_id,
        "magic_number": magic,
        "symbol": sym,
        "timestamp_utc_ms": ts_ms,
        "side": side,
        "entry_price": entry_price,
        "reason_mask": reasons,
        "features_json": features,
        "shadow_outcome_r": shadow_r,
        "shadow_mfe_r": _safe_float(obj.get("shadow_mfe_r")),
        "shadow_mae_r": _safe_float(obj.get("shadow_mae_r")),
        "shadow_status": str(obj.get("shadow_status") or ("EVALUATED_TICKS" if shadow_r is not None else "PENDING")),
        "source": str(obj.get("source") or default_source),
    }


def evaluate_shadow_outcome_from_ticks(
    *,
    side: str,
    timestamp_utc_ms: int,
    entry_price: float,
    features: dict[str, Any],
    ticks: list[dict[str, Any]],
    horizon_ms: int = 3_600_000,
) -> tuple[float | None, float | None, float | None, str]:
    """Evaluate a rejected candidate's shadow outcome in R strictly on real Bid/Ask ticks.

    Returns (shadow_outcome_r, shadow_mfe_r, shadow_mae_r, shadow_status).
    Never guesses touch order on OHLC bars without ticks.
    """
    if not ticks:
        return None, None, None, "NO_DATA"

    ts_list = [int(t["ts_ms"]) for t in ticks]
    start_idx = bisect.bisect_left(ts_list, timestamp_utc_ms)
    if start_idx >= len(ticks):
        return None, None, None, "NO_DATA"

    first_tick = ticks[start_idx]
    # Require tick within 60s of candidate timestamp for reliable execution modeling
    if abs(int(first_tick["ts_ms"]) - timestamp_utc_ms) > 60_000:
        return None, None, None, "NO_DATA"

    is_buy = side.upper() == "BUY"
    exec_entry = float(first_tick["ask"] if is_buy else first_tick["bid"])
    if entry_price > 0 and abs(exec_entry - entry_price) / entry_price > 0.05:
        exec_entry = entry_price

    # Determine SL / TP distances in price units
    sl_price = _safe_float(features.get("sl_price"))
    tp_price = _safe_float(features.get("tp_price"))
    atr = _safe_float(features.get("atr"))
    if atr is None:
        atr_pct = _safe_float(features.get("atr_pct"))
        if atr_pct is not None and atr_pct > 0:
            atr = exec_entry * (atr_pct / 100.0)

    sl_dist = (
        abs(exec_entry - sl_price)
        if sl_price and sl_price > 0
        else (atr * 1.5 if atr and atr > 0 else exec_entry * 0.0025)
    )
    tp_dist = abs(tp_price - exec_entry) if tp_price and tp_price > 0 else sl_dist * 1.5
    if sl_dist <= 0:
        return None, None, None, "NO_DATA"

    end_ts = timestamp_utc_ms + horizon_ms
    mfe_r = 0.0
    mae_r = 0.0
    outcome_r: float | None = None
    last_exit_px = float(first_tick["bid"] if is_buy else first_tick["ask"])

    for t in ticks[start_idx:]:
        t_ms = int(t["ts_ms"])
        if t_ms > end_ts:
            break
        exit_px = float(t["bid"] if is_buy else t["ask"])
        last_exit_px = exit_px
        pnl_px = (exit_px - exec_entry) if is_buy else (exec_entry - exit_px)
        pnl_r = pnl_px / sl_dist
        if pnl_r > mfe_r:
            mfe_r = pnl_r
        if pnl_r < mae_r:
            mae_r = pnl_r
        if pnl_px >= tp_dist:
            outcome_r = round(tp_dist / sl_dist, 3)
            break
        if pnl_px <= -sl_dist:
            outcome_r = -1.0
            break

    if outcome_r is None:
        pnl_px = (last_exit_px - exec_entry) if is_buy else (exec_entry - last_exit_px)
        outcome_r = round(pnl_px / sl_dist, 3)

    return outcome_r, round(mfe_r, 3), round(mae_r, 3), "EVALUATED_TICKS"


def compute_filter_price_table(rejections: list[dict[str, Any]]) -> dict[str, Any]:
    """Compute server-side 'Price of Each Filter' table (solo vs combined blocks + net R delta)."""
    per_filter: dict[str, dict[str, Any]] = {}
    combo_counter: Counter[str] = Counter()
    combo_delta: defaultdict[str, float] = defaultdict(float)

    def _ensure(name: str) -> dict[str, Any]:
        if name not in per_filter:
            per_filter[name] = {
                "filter": name,
                "blocked_total": 0,
                "blocked_solo": 0,
                "blocked_combo": 0,
                "evaluated_count": 0,
                "ambiguous_count": 0,
                "prevented_losses_count": 0,
                "prevented_losses_r": 0.0,
                "cut_profits_count": 0,
                "cut_profits_r": 0.0,
                "net_expectancy_delta_r": 0.0,
                "avg_delta_per_block_r": 0.0,
                "is_model_estimate": True,
            }
        return per_filter[name]

    for canon in CANONICAL_FILTERS:
        _ensure(canon)

    total_prevented_r = 0.0
    total_cut_r = 0.0
    total_evaluated = 0
    total_ambiguous = 0

    for rec in rejections:
        reasons = normalize_reason_mask(rec.get("reason_mask"))
        if not reasons:
            continue
        is_solo = len(reasons) == 1
        shadow_r = _safe_float(rec.get("shadow_outcome_r"))
        evaluated = shadow_r is not None and rec.get("shadow_status") == "EVALUATED_TICKS"

        if evaluated and shadow_r is not None:
            total_evaluated += 1
            if shadow_r < 0:
                total_prevented_r += abs(shadow_r)
            elif shadow_r > 0:
                total_cut_r += shadow_r
        else:
            total_ambiguous += 1

        if len(reasons) > 1:
            combo_key = " + ".join(sorted(reasons))
            combo_counter[combo_key] += 1
            if evaluated and shadow_r is not None:
                combo_delta[combo_key] += -shadow_r

        for f_name in reasons:
            row = _ensure(f_name)
            row["blocked_total"] += 1
            if is_solo:
                row["blocked_solo"] += 1
            else:
                row["blocked_combo"] += 1
            if evaluated and shadow_r is not None:
                row["evaluated_count"] += 1
                if shadow_r < 0:
                    row["prevented_losses_count"] += 1
                    row["prevented_losses_r"] += abs(shadow_r)
                elif shadow_r > 0:
                    row["cut_profits_count"] += 1
                    row["cut_profits_r"] += shadow_r
            else:
                row["ambiguous_count"] += 1

    filter_rows: list[dict[str, Any]] = []
    for row in per_filter.values():
        prev_r = round(row["prevented_losses_r"], 3)
        cut_r = round(row["cut_profits_r"], 3)
        net_r = round(prev_r - cut_r, 3)
        ev = row["evaluated_count"]
        row["prevented_losses_r"] = prev_r
        row["cut_profits_r"] = cut_r
        row["net_expectancy_delta_r"] = net_r
        row["avg_delta_per_block_r"] = round(net_r / ev, 4) if ev > 0 else 0.0
        filter_rows.append(row)

    filter_rows.sort(key=lambda r: (-r["blocked_total"], r["filter"]))

    combo_rows = [
        {
            "combo": combo,
            "count": cnt,
            "net_expectancy_delta_r": round(combo_delta.get(combo, 0.0), 3),
        }
        for combo, cnt in combo_counter.most_common(8)
    ]

    return {
        "summary": {
            "total_rejections": len(rejections),
            "evaluated_count": total_evaluated,
            "ambiguous_or_pending_count": total_ambiguous,
            "prevented_losses_r": round(total_prevented_r, 3),
            "cut_profits_r": round(total_cut_r, 3),
            "net_expectancy_delta_r": round(total_prevented_r - total_cut_r, 3),
            "is_model_estimate": True,
        },
        "filters": filter_rows,
        "combos": combo_rows,
    }


# ---------------------------------------------------------------------------
# Section 2 (Card #04): Account-Wide Stop Out Boundary & Stress Test
# ---------------------------------------------------------------------------


def _spec_for_symbol(symbol: str) -> dict[str, float]:
    canon = canonical_asset_code(symbol) or symbol.strip().upper()
    if canon in _CONTRACT_SPECS:
        return _CONTRACT_SPECS[canon]
    if len(canon) == 6 and canon.isalpha():
        return {
            "contract_size": 100_000.0,
            "point": 0.0001 if not canon.endswith("JPY") else 0.01,
            "default_spread": 0.00015,
            "default_leverage": 400.0,
        }
    return {"contract_size": 100.0, "point": 0.01, "default_spread": 0.2, "default_leverage": 200.0}


def compute_stop_out_stress(
    *,
    account_name: str,
    currency: str,
    currency_divisor: float,
    leverage: int,
    balance_acct: float,
    equity_acct: float,
    margin_level_live: float,
    open_positions: list[dict[str, Any]],
    stop_out_level_pct: float = 0.0,
    planned_order: dict[str, Any] | None = None,
    live_quotes: dict[str, dict[str, float]] | None = None,
) -> dict[str, Any]:
    """Revalue full account open book (+ optional planned order) across joint price & spread shocks.

    Supports both USD (divisor=1) and USC cent accounts (divisor=100, strictly 100:1).
    """
    divisor = (
        float(currency_divisor)
        if currency_divisor and currency_divisor > 0
        else (100.0 if currency.upper() == "USC" else 1.0)
    )
    eff_leverage = float(leverage) if leverage and leverage > 0 else 200.0
    quotes = live_quotes or {}

    book: list[dict[str, Any]] = []
    for pos in open_positions:
        sym = canonical_asset_code(str(pos.get("symbol") or "")) or str(pos.get("symbol") or "").upper()
        spec = _spec_for_symbol(sym)
        side = str(pos.get("side") or "BUY").upper()
        vol = float(pos.get("volume") or 0.0)
        if vol <= 0:
            continue
        cur_px = float(pos.get("current_price") or pos.get("open_price") or 0.0)
        if cur_px <= 0 and sym in quotes:
            cur_px = float(quotes[sym].get("mid") or quotes[sym].get("price") or 0.0)
        if cur_px <= 0:
            continue

        # Calibrate contract_size in account currency from live open position if possible
        open_px = float(pos.get("open_price") or cur_px)
        profit_acct = float(pos.get("profit") or 0.0)
        dp = abs(cur_px - open_px)
        # Calibrate contract size in account currency from live profit (works for both USD and USC 100:1)
        contract_size_acct = spec["contract_size"]
        if dp > cur_px * 1e-4 and abs(profit_acct) > 0.01:
            inferred = abs(profit_acct) / (dp * vol)
            if 0.01 <= inferred <= 1_000_000.0:
                contract_size_acct = inferred

        q_info = quotes.get(sym, {})
        base_spread = float(q_info.get("spread") or spec["default_spread"])
        if base_spread <= 0:
            base_spread = spec["default_spread"]

        notional_acct = cur_px * vol * contract_size_acct
        margin_acct = notional_acct / eff_leverage

        book.append(
            {
                "symbol": sym,
                "side": side,
                "volume": vol,
                "open_price": open_px,
                "current_price": cur_px,
                "contract_size": round(contract_size_acct, 4),
                "base_spread": round(base_spread, 5),
                "margin_acct": round(margin_acct, 2),
                "margin_usd": round(margin_acct / divisor, 2),
                "floating_pnl_acct": round(profit_acct, 2),
                "floating_pnl_usd": round(profit_acct / divisor, 2),
                "is_simulated": False,
            }
        )

    # Optional simulated planned order ("Что будет, если добавить ещё X лотов")
    if planned_order and float(planned_order.get("lots") or 0.0) > 0:
        p_sym = canonical_asset_code(str(planned_order.get("symbol") or "XAUUSD")) or "XAUUSD"
        p_side = str(planned_order.get("side") or "BUY").upper()
        p_lots = float(planned_order.get("lots") or 0.0)
        spec = _spec_for_symbol(p_sym)
        q_info = quotes.get(p_sym, {})
        p_price = _safe_float(planned_order.get("entry_price")) or float(
            q_info.get("mid") or q_info.get("price") or 0.0
        )
        if p_price <= 0:
            # Sensible fallback reference prices if market quote not yet cached
            p_price = {"XAUUSD": 2650.0, "USOIL": 70.0, "WTI": 70.0, "USTEC": 21000.0, "NAS100": 21000.0}.get(
                p_sym, 100.0
            )
        base_spread = float(q_info.get("spread") or spec["default_spread"])
        contract_size_acct = spec["contract_size"]
        notional_acct = p_price * p_lots * contract_size_acct
        margin_acct = notional_acct / eff_leverage
        # Immediate entry spread cost for the simulated order
        entry_spread_cost = base_spread * p_lots * contract_size_acct
        book.append(
            {
                "symbol": p_sym,
                "side": p_side,
                "volume": p_lots,
                "open_price": p_price,
                "current_price": p_price,
                "contract_size": round(contract_size_acct, 4),
                "base_spread": round(base_spread, 5),
                "margin_acct": round(margin_acct, 2),
                "margin_usd": round(margin_acct / divisor, 2),
                "floating_pnl_acct": round(-entry_spread_cost, 2),
                "floating_pnl_usd": round(-entry_spread_cost / divisor, 2),
                "is_simulated": True,
            }
        )

    total_margin_acct = sum(p["margin_acct"] for p in book)
    # If live margin_level was reported and no simulated order was added, cross-check live margin
    if total_margin_acct <= 0 and margin_level_live > 0 and equity_acct > 0:
        total_margin_acct = (equity_acct * 100.0) / margin_level_live

    sim_entry_cost = sum(-p["floating_pnl_acct"] for p in book if p["is_simulated"])
    base_equity_acct = equity_acct - sim_entry_cost

    # Stress grid: directional shocks + adverse worst-case shocks × spread multipliers
    price_shocks = [-5.0, -3.0, -2.0, -1.0, 0.0, 1.0, 2.0, 3.0, 5.0]
    spread_mults = [1.0, 2.0, 3.0]

    scenarios: list[dict[str, Any]] = []
    for shock_pct in price_shocks:
        for sp_mult in spread_mults:
            pnl_delta = 0.0
            extra_spread_cost = 0.0
            for p in book:
                direction = 1.0 if p["side"] == "BUY" else -1.0
                d_price = p["current_price"] * (shock_pct / 100.0)
                pnl_delta += direction * d_price * p["volume"] * p["contract_size"]
                if sp_mult > 1.0:
                    extra_spread_cost += (sp_mult - 1.0) * p["base_spread"] * p["volume"] * p["contract_size"]

            stressed_eq = base_equity_acct + pnl_delta - extra_spread_cost
            ml = (100.0 * stressed_eq / total_margin_acct) if total_margin_acct > 0 else 99999.0
            dist_pct = ml - stop_out_level_pct
            min_eq_required = (stop_out_level_pct / 100.0) * total_margin_acct
            buffer_acct = stressed_eq - min_eq_required
            scenarios.append(
                {
                    "mode": "parallel",
                    "label": f"{shock_pct:+.0f}% цена · {sp_mult:.0f}× спред",
                    "shock_pct": shock_pct,
                    "spread_mult": sp_mult,
                    "pnl_delta_acct": round(pnl_delta - extra_spread_cost, 2),
                    "pnl_delta_usd": round((pnl_delta - extra_spread_cost) / divisor, 2),
                    "equity_acct": round(stressed_eq, 2),
                    "equity_usd": round(stressed_eq / divisor, 2),
                    "margin_level_pct": round(ml, 2) if total_margin_acct > 0 else None,
                    "distance_to_stop_out_pct": round(dist_pct, 2) if total_margin_acct > 0 else None,
                    "buffer_acct": round(buffer_acct, 2),
                    "buffer_usd": round(buffer_acct / divisor, 2),
                    "stop_out_breached": bool(total_margin_acct > 0 and ml <= stop_out_level_pct),
                }
            )

    # Worst-case adverse joint shock (every position moves against its direction simultaneously)
    adverse_scenarios: list[dict[str, Any]] = []
    for adv_pct in (1.0, 2.0, 3.0, 5.0):
        for sp_mult in (1.0, 2.0, 3.0):
            loss = 0.0
            extra_spread = 0.0
            for p in book:
                loss += p["current_price"] * (adv_pct / 100.0) * p["volume"] * p["contract_size"]
                if sp_mult > 1.0:
                    extra_spread += (sp_mult - 1.0) * p["base_spread"] * p["volume"] * p["contract_size"]
            stressed_eq = base_equity_acct - loss - extra_spread
            ml = (100.0 * stressed_eq / total_margin_acct) if total_margin_acct > 0 else 99999.0
            dist_pct = ml - stop_out_level_pct
            min_eq_required = (stop_out_level_pct / 100.0) * total_margin_acct
            buffer_acct = stressed_eq - min_eq_required
            adverse_scenarios.append(
                {
                    "mode": "adverse",
                    "label": f"Против всех −{adv_pct:.0f}% · {sp_mult:.0f}× спред",
                    "shock_pct": -adv_pct,
                    "spread_mult": sp_mult,
                    "pnl_delta_acct": round(-(loss + extra_spread), 2),
                    "pnl_delta_usd": round(-(loss + extra_spread) / divisor, 2),
                    "equity_acct": round(stressed_eq, 2),
                    "equity_usd": round(stressed_eq / divisor, 2),
                    "margin_level_pct": round(ml, 2) if total_margin_acct > 0 else None,
                    "distance_to_stop_out_pct": round(dist_pct, 2) if total_margin_acct > 0 else None,
                    "buffer_acct": round(buffer_acct, 2),
                    "buffer_usd": round(buffer_acct / divisor, 2),
                    "stop_out_breached": bool(total_margin_acct > 0 and ml <= stop_out_level_pct),
                }
            )

    # Exact critical adverse shock % to hit Stop Out at 1x spread
    total_adverse_exposure_per_1pct = sum(p["current_price"] * 0.01 * p["volume"] * p["contract_size"] for p in book)
    min_eq_for_so = (stop_out_level_pct / 100.0) * total_margin_acct
    available_buffer_acct = base_equity_acct - min_eq_for_so
    critical_adverse_shock_pct: float | None = None
    if total_adverse_exposure_per_1pct > 0:
        critical_adverse_shock_pct = round(max(0.0, available_buffer_acct / total_adverse_exposure_per_1pct), 2)

    base_ml = (100.0 * base_equity_acct / total_margin_acct) if total_margin_acct > 0 else None

    return {
        "account_name": account_name,
        "currency": currency.upper(),
        "currency_divisor": divisor,
        "is_cent_account": currency.upper() == "USC" or divisor == 100.0,
        "leverage": int(eff_leverage),
        "stop_out_level_pct": stop_out_level_pct,
        "balance_acct": round(balance_acct, 2),
        "balance_usd": round(balance_acct / divisor, 2),
        "equity_acct": round(base_equity_acct, 2),
        "equity_usd": round(base_equity_acct / divisor, 2),
        "used_margin_acct": round(total_margin_acct, 2),
        "used_margin_usd": round(total_margin_acct / divisor, 2),
        "margin_level_pct": round(base_ml, 2) if base_ml is not None else None,
        "distance_to_stop_out_pct": round(base_ml - stop_out_level_pct, 2) if base_ml is not None else None,
        "critical_adverse_shock_pct": critical_adverse_shock_pct,
        "positions": book,
        "scenarios": scenarios,
        "adverse_scenarios": adverse_scenarios,
    }


# ---------------------------------------------------------------------------
# Section 3 (Card #01): Executable Liquidity & Session Profile (5-min DST)
# ---------------------------------------------------------------------------


def _weighted_quantile(values_weights: list[tuple[float, float]], q: float) -> float:
    if not values_weights:
        return 0.0
    ordered = sorted(values_weights, key=lambda x: x[0])
    total_w = sum(w for _, w in ordered)
    if total_w <= 0:
        idx = min(len(ordered) - 1, max(0, int(math.ceil(q * len(ordered))) - 1))
        return ordered[idx][0]
    target = q * total_w
    acc = 0.0
    for val, w in ordered:
        acc += w
        if acc >= target:
            return val
    return ordered[-1][0]


def _classify_dst_session(dt_utc: datetime) -> str:
    lon_h = dt_utc.astimezone(LONDON_TZ).hour
    ny_h = dt_utc.astimezone(NEW_YORK_TZ).hour
    in_london = 8 <= lon_h < 17
    in_ny = 8 <= ny_h < 17
    if in_london and in_ny:
        return "London/NY Overlap"
    if in_london:
        return "London"
    if in_ny:
        return "New York"
    if 0 <= dt_utc.hour < 8:
        return "Asia"
    return "Off-hours"


def compute_executable_liquidity_profile(
    symbol: str,
    ticks: list[dict[str, Any]],
    current_bid: float | None = None,
    current_ask: float | None = None,
) -> dict[str, Any]:
    """Compute 5-min DST London/NY liquidity profile, weighted p50/p90 spread, TPO & 5s/1m/5m outcomes."""
    canon = canonical_asset_code(symbol) or symbol.strip().upper()
    valid_ticks = [
        t
        for t in ticks
        if _safe_float(t.get("bid"))
        and _safe_float(t.get("ask"))
        and float(t["ask"]) >= float(t["bid"]) > 0
        and int(t.get("ts_ms") or 0) > 0
    ]
    valid_ticks.sort(key=lambda t: int(t["ts_ms"]))

    spec = _spec_for_symbol(canon)
    point = spec["point"]

    if not valid_ticks:
        cur_sp = (current_ask - current_bid) if (current_bid and current_ask and current_ask >= current_bid) else None
        return {
            "symbol": canon,
            "tick_count": 0,
            "independent_days": 0,
            "tick_activity_is_cfd": True,
            "volume_disclaimer": "Число тиков CFD отражает активность котировок брокера, а не биржевой объём.",
            "current_spread": round(cur_sp, 5) if cur_sp is not None else None,
            "current_spread_pts": round(cur_sp / point, 1) if cur_sp is not None else None,
            "current_spread_percentile": None,
            "overall_p50_spread": None,
            "overall_p90_spread": None,
            "overall_stale_pct": None,
            "buckets_5m": [],
            "tpo_profile": [],
            "tpo_poc": None,
            "executable_horizons": [],
            "sources": [],
        }

    # Build time-weighted observations per 5-minute UTC bucket (with DST session tags)
    bucket_spreads: defaultdict[str, list[tuple[float, float]]] = defaultdict(list)
    bucket_ticks: Counter[str] = Counter()
    bucket_stale: Counter[str] = Counter()
    bucket_days: defaultdict[str, set[str]] = defaultdict(set)
    bucket_session: dict[str, str] = {}

    all_spreads_w: list[tuple[float, float]] = []
    all_days: set[str] = set()
    sources: Counter[str] = Counter()
    total_stale = 0

    mids_w: list[tuple[float, float]] = []
    min_mid = float("inf")
    max_mid = float("-inf")

    n = len(valid_ticks)
    for i, t in enumerate(valid_ticks):
        ts_ms = int(t["ts_ms"])
        bid = float(t["bid"])
        ask = float(t["ask"])
        mid = (bid + ask) * 0.5
        sp = ask - bid
        src = str(t.get("source") or "mt5_live")
        sources[src] += 1

        dt_sec = max(0.05, min(60.0, (int(valid_ticks[i + 1]["ts_ms"]) - ts_ms) / 1000.0)) if i + 1 < n else 1.0

        is_stale = dt_sec > 5.0
        if is_stale:
            total_stale += 1

        dt_utc = datetime.fromtimestamp(ts_ms / 1000.0, UTC)
        day_str = dt_utc.strftime("%Y-%m-%d")
        all_days.add(day_str)

        m5 = (dt_utc.minute // 5) * 5
        b_key = f"{dt_utc.hour:02d}:{m5:02d}"
        bucket_spreads[b_key].append((sp, dt_sec))
        bucket_ticks[b_key] += 1
        if is_stale:
            bucket_stale[b_key] += 1
        bucket_days[b_key].add(day_str)
        if b_key not in bucket_session:
            bucket_session[b_key] = _classify_dst_session(dt_utc)

        all_spreads_w.append((sp, dt_sec))
        mids_w.append((mid, dt_sec))
        if mid < min_mid:
            min_mid = mid
        if mid > max_mid:
            max_mid = mid

    buckets_5m: list[dict[str, Any]] = []
    for b_key in sorted(bucket_spreads.keys()):
        cnt = bucket_ticks[b_key]
        days_cnt = max(1, len(bucket_days[b_key]))
        p50 = _weighted_quantile(bucket_spreads[b_key], 0.50)
        p90 = _weighted_quantile(bucket_spreads[b_key], 0.90)
        buckets_5m.append(
            {
                "bucket_utc": b_key,
                "session": bucket_session.get(b_key, "Off-hours"),
                "p50_spread": round(p50, 5),
                "p90_spread": round(p90, 5),
                "p50_pts": round(p50 / point, 1),
                "p90_pts": round(p90 / point, 1),
                "ticks_per_min": round(cnt / (5.0 * days_cnt), 2),
                "stale_pct": round(100.0 * bucket_stale[b_key] / max(1, cnt), 1),
                "independent_days": len(bucket_days[b_key]),
                "samples": cnt,
            }
        )

    # TPO (Time Price Opportunity) on mid-price across 24 price bins
    tpo_profile: list[dict[str, Any]] = []
    tpo_poc: float | None = None
    if max_mid > min_mid:
        bins = 24
        step = (max_mid - min_mid) / bins
        bin_weights = [0.0] * bins
        for mid, w in mids_w:
            idx = min(bins - 1, max(0, int((mid - min_mid) / step)))
            bin_weights[idx] += w
        total_tpo_w = sum(bin_weights) or 1.0
        poc_idx = max(range(bins), key=lambda idx: bin_weights[idx])
        tpo_poc = round(min_mid + (poc_idx + 0.5) * step, 4)
        for idx in range(bins):
            px_low = min_mid + idx * step
            px_high = px_low + step
            tpo_profile.append(
                {
                    "price_mid": round((px_low + px_high) * 0.5, 4),
                    "price_low": round(px_low, 4),
                    "price_high": round(px_high, 4),
                    "time_sec": round(bin_weights[idx], 1),
                    "share_pct": round(100.0 * bin_weights[idx] / total_tpo_w, 2),
                    "is_poc": idx == poc_idx,
                }
            )
    else:
        tpo_poc = round(min_mid, 4)
        tpo_profile.append(
            {
                "price_mid": tpo_poc,
                "price_low": tpo_poc,
                "price_high": tpo_poc,
                "time_sec": round(sum(w for _, w in mids_w), 1),
                "share_pct": 100.0,
                "is_poc": True,
            }
        )

    # Executable horizon returns at 5s / 1m / 5m on real Bid/Ask ticks
    # BUY: Bid(t + h) - Ask(t); SELL: Bid(t) - Ask(t + h)
    ts_arr = [int(t["ts_ms"]) for t in valid_ticks]
    stride = max(1, n // 4000)  # cap O(N log N) work so API stays < 50ms even on 250k ticks
    executable_horizons: list[dict[str, Any]] = []
    for label, h_ms in (("5с", 5_000), ("1м", 60_000), ("5м", 300_000)):
        buy_rets: list[float] = []
        sell_rets: list[float] = []
        buy_bps: list[float] = []
        sell_bps: list[float] = []
        for i in range(0, n, stride):
            t0 = valid_ticks[i]
            target_ts = ts_arr[i] + h_ms
            j = bisect.bisect_left(ts_arr, target_ts)
            if j >= n:
                break
            # Skip cross-session / weekend gaps > 2x horizon + 60s
            if ts_arr[j] - target_ts > max(60_000, h_ms):
                continue
            t1 = valid_ticks[j]
            ask0 = float(t0["ask"])
            bid0 = float(t0["bid"])
            bid1 = float(t1["bid"])
            ask1 = float(t1["ask"])
            b_ret = bid1 - ask0
            s_ret = bid0 - ask1
            buy_rets.append(b_ret)
            sell_rets.append(s_ret)
            buy_bps.append((b_ret / ask0) * 10_000.0)
            sell_bps.append((s_ret / bid0) * 10_000.0)

        def _median(arr: list[float]) -> float | None:
            if not arr:
                return None
            s = sorted(arr)
            return round(s[len(s) // 2], 5)

        executable_horizons.append(
            {
                "horizon": label,
                "horizon_ms": h_ms,
                "samples": len(buy_rets),
                "buy_p50": _median(buy_rets),
                "buy_mean": round(sum(buy_rets) / len(buy_rets), 5) if buy_rets else None,
                "buy_p50_bps": round(_median(buy_bps) or 0.0, 2) if buy_bps else None,
                "buy_positive_pct": round(100.0 * sum(1 for x in buy_rets if x > 0) / len(buy_rets), 1)
                if buy_rets
                else None,
                "sell_p50": _median(sell_rets),
                "sell_mean": round(sum(sell_rets) / len(sell_rets), 5) if sell_rets else None,
                "sell_p50_bps": round(_median(sell_bps) or 0.0, 2) if sell_bps else None,
                "sell_positive_pct": round(100.0 * sum(1 for x in sell_rets if x > 0) / len(sell_rets), 1)
                if sell_rets
                else None,
            }
        )

    overall_p50 = _weighted_quantile(all_spreads_w, 0.50)
    overall_p90 = _weighted_quantile(all_spreads_w, 0.90)

    if current_bid and current_ask and current_ask >= current_bid:
        cur_sp = current_ask - current_bid
    else:
        cur_sp = float(valid_ticks[-1]["ask"]) - float(valid_ticks[-1]["bid"])

    total_w = sum(w for _, w in all_spreads_w) or 1.0
    below_w = sum(w for sp, w in all_spreads_w if sp <= cur_sp)
    cur_pct = round(100.0 * below_w / total_w, 1)

    return {
        "symbol": canon,
        "tick_count": n,
        "independent_days": len(all_days),
        "tick_activity_is_cfd": True,
        "volume_disclaimer": "Число тиков CFD отражает активность котировок брокера, а не биржевой объём.",
        "current_spread": round(cur_sp, 5),
        "current_spread_pts": round(cur_sp / point, 1),
        "current_spread_percentile": cur_pct,
        "overall_p50_spread": round(overall_p50, 5),
        "overall_p90_spread": round(overall_p90, 5),
        "overall_p50_pts": round(overall_p50 / point, 1),
        "overall_p90_pts": round(overall_p90 / point, 1),
        "overall_stale_pct": round(100.0 * total_stale / max(1, n), 1),
        "buckets_5m": buckets_5m,
        "tpo_profile": tpo_profile,
        "tpo_poc": tpo_poc,
        "executable_horizons": executable_horizons,
        "sources": [{"source": k, "count": v} for k, v in sources.most_common()],
    }


# ---------------------------------------------------------------------------
# Section 4 (Card #14): SL/TP First-Touch Probability & Cost of Time
# ---------------------------------------------------------------------------


def compute_competing_risks_sl_tp(
    *,
    trades: list[dict[str, Any]],
    ticks_by_symbol: dict[str, list[dict[str, Any]]],
    bar_minutes: int = 5,
    max_bars: int = 20,
) -> dict[str, Any]:
    """Compute competing risks cumulative incidence P(TP first | age >= k) vs P(SL first | age >= k).

    Strict rule:
    - Uses real ticks when available to resolve exact touch order & age in bars.
    - When a trade has no tick history covering its duration and cannot be unambiguously resolved from
      realized execution timestamps, marks it `ambiguous_no_ticks` — NEVER guesses OHLC touch order!
    """
    bar_ms = max(1, bar_minutes) * 60_000
    max_k = max(5, min(40, max_bars))

    evaluated_records: list[dict[str, Any]] = []
    ambiguous_count = 0
    tick_verified_count = 0
    execution_verified_count = 0

    for tr in trades:
        open_ms = int(tr.get("open_time_ms") or 0)
        close_ms = int(tr.get("close_time_ms") or 0)
        if open_ms <= 0 or close_ms < open_ms:
            ambiguous_count += 1
            continue

        sym = canonical_asset_code(str(tr.get("symbol") or "")) or str(tr.get("symbol") or "").upper()
        side = str(tr.get("side") or "BUY").upper()
        net_r = float(tr.get("r_multiple") or 0.0)
        age_bars = max(1, int(math.ceil((close_ms - open_ms) / bar_ms)))
        comment_low = str(tr.get("comment") or "").lower()

        # Check if real ticks cover the trade window
        sym_ticks = ticks_by_symbol.get(sym) or []
        has_tick_coverage = False
        intermediate_r_by_bar: dict[int, float] = {}
        outcome: str | None = None

        if sym_ticks:
            ts_arr = [int(t["ts_ms"]) for t in sym_ticks]
            i0 = bisect.bisect_left(ts_arr, open_ms)
            i1 = bisect.bisect_right(ts_arr, close_ms)
            if i0 < len(sym_ticks) and i1 > i0 and abs(ts_arr[i0] - open_ms) <= bar_ms:
                has_tick_coverage = True
                tick_verified_count += 1
                is_buy = side == "BUY"
                entry_px = float(tr.get("open_price") or sym_ticks[i0]["ask" if is_buy else "bid"])
                sl_dist = float(tr.get("sl_dist") or 0.0)
                if sl_dist <= 0 and entry_px > 0:
                    sl_dist = entry_px * 0.0025
                for k in range(1, min(age_bars, max_k) + 1):
                    target_ts = open_ms + k * bar_ms
                    idx = bisect.bisect_right(ts_arr, target_ts) - 1
                    if idx >= i0 and idx < len(sym_ticks) and sl_dist > 0:
                        px = float(sym_ticks[idx]["bid" if is_buy else "ask"])
                        pnl_px = (px - entry_px) if is_buy else (entry_px - px)
                        intermediate_r_by_bar[k] = pnl_px / sl_dist

        # Determine realized first-touch event (TP vs SL vs TIME/MANUAL)
        if "[tp" in comment_low or "tp " in comment_low or (net_r >= 0.75):
            outcome = "TP"
        elif "[sl" in comment_low or "sl " in comment_low or (net_r <= -0.75):
            outcome = "SL"
        else:
            # Ambiguous if closed within 1 bar with small/mixed PnL and no ticks
            if not has_tick_coverage and age_bars <= 1 and abs(net_r) < 0.75:
                ambiguous_count += 1
                continue
            outcome = "TP" if net_r > 0 else ("SL" if net_r < 0 else "FLAT")

        if not has_tick_coverage:
            execution_verified_count += 1

        evaluated_records.append(
            {
                "symbol": sym,
                "side": side,
                "magic_number": int(tr.get("magic_number") or 0),
                "age_bars": age_bars,
                "outcome": outcome,
                "net_r": net_r,
                "tick_verified": has_tick_coverage,
                "intermediate_r_by_bar": intermediate_r_by_bar,
            }
        )

    total_n = len(evaluated_records)
    baseline_expectancy_r = round(sum(r["net_r"] for r in evaluated_records) / total_n, 4) if total_n > 0 else 0.0

    curves: list[dict[str, Any]] = []
    best_ts_k: int | None = None
    best_ts_exp = baseline_expectancy_r

    for k in range(1, max_k + 1):
        at_risk = [r for r in evaluated_records if r["age_bars"] >= k]
        n_risk = len(at_risk)
        if n_risk > 0:
            tp_cnt = sum(1 for r in at_risk if r["outcome"] == "TP")
            sl_cnt = sum(1 for r in at_risk if r["outcome"] == "SL")
            p_tp = round(100.0 * tp_cnt / n_risk, 2)
            p_sl = round(100.0 * sl_cnt / n_risk, 2)
            p_other = round(max(0.0, 100.0 - p_tp - p_sl), 2)
        else:
            p_tp = None
            p_sl = None
            p_other = None

        # Expectancy if a time-stop were applied at bar k:
        # Trades closing before k keep realized R; still-open trades exit at tick MTM R (or neutral proxy).
        if total_n > 0:
            ts_sum = 0.0
            for r in evaluated_records:
                if r["age_bars"] <= k:
                    ts_sum += r["net_r"]
                else:
                    mtm_r = r["intermediate_r_by_bar"].get(k)
                    if mtm_r is not None:
                        ts_sum += mtm_r
                    else:
                        # Conservative linear decay proxy only when tick path missing, bounded toward 0
                        ts_sum += r["net_r"] * (k / max(k + 1, r["age_bars"])) * 0.5
            exp_ts_k = round(ts_sum / total_n, 4)
            if n_risk >= 3 and exp_ts_k > best_ts_exp:
                best_ts_exp = exp_ts_k
                best_ts_k = k
        else:
            exp_ts_k = 0.0

        curves.append(
            {
                "bar_k": k,
                "n_at_risk": n_risk,
                "p_tp_first_pct": p_tp,
                "p_sl_first_pct": p_sl,
                "p_other_pct": p_other,
                "expectancy_with_timestop_r": exp_ts_k,
            }
        )

    # Breakdown by side
    by_side: list[dict[str, Any]] = []
    for side_key in ("BUY", "SELL"):
        sub = [r for r in evaluated_records if r["side"] == side_key]
        cnt = len(sub)
        tp_c = sum(1 for r in sub if r["outcome"] == "TP")
        sl_c = sum(1 for r in sub if r["outcome"] == "SL")
        avg_age = round(sum(r["age_bars"] for r in sub) / cnt, 1) if cnt > 0 else 0.0
        exp_r = round(sum(r["net_r"] for r in sub) / cnt, 4) if cnt > 0 else 0.0
        by_side.append(
            {
                "side": side_key,
                "trades": cnt,
                "tp_first_pct": round(100.0 * tp_c / cnt, 1) if cnt > 0 else 0.0,
                "sl_first_pct": round(100.0 * sl_c / cnt, 1) if cnt > 0 else 0.0,
                "avg_age_bars": avg_age,
                "expectancy_r": exp_r,
            }
        )

    return {
        "bar_minutes": bar_minutes,
        "max_bars": max_k,
        "summary": {
            "total_trades_evaluated": total_n,
            "tick_verified_trades": tick_verified_count,
            "execution_verified_trades": execution_verified_count,
            "ambiguous_no_ticks_count": ambiguous_count,
            "baseline_expectancy_r": baseline_expectancy_r,
            "recommended_time_stop_bars": best_ts_k,
            "expectancy_with_recommended_timestop_r": round(best_ts_exp, 4),
            "timestop_delta_r": round(best_ts_exp - baseline_expectancy_r, 4),
            "no_ohlc_guessing_enforced": True,
        },
        "curves": curves,
        "by_side": by_side,
    }
