from __future__ import annotations

import math
import re
import xml.etree.ElementTree as ET
from collections import defaultdict
from datetime import datetime
from typing import Any


def _decode_report_bytes(raw: bytes) -> str:
    """Decode MT5 Strategy Tester reports (commonly UTF-16LE with BOM, UTF-8-sig, or cp1251/latin-1)."""
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
        return raw.decode("utf-16", errors="ignore")
    if b"\x00" in raw[:200]:
        try:
            return raw.decode("utf-16le", errors="ignore")
        except Exception:  # noqa: BLE001
            pass
    for enc in ("utf-8-sig", "utf-8", "cp1251", "latin-1"):
        try:
            return raw.decode(enc)
        except Exception:  # noqa: BLE001
            continue
    return raw.decode("utf-8", errors="ignore")


def _parse_float(raw: str) -> float:
    cleaned = raw.replace("\xa0", "").replace(" ", "").replace(",", ".")
    m = re.search(r"-?\d+(?:\.\d+)?", cleaned)
    if not m:
        return 0.0
    try:
        return float(m.group(0))
    except ValueError:
        return 0.0


def _strip_tags(s: str) -> str:
    return re.sub(r"<[^>]+>", " ", s).replace("&nbsp;", " ").strip()


def _parse_pct_in_parens(raw: str) -> float:
    m = re.search(r"\((\d+(?:[.,]\d+)?)\s*%\)", raw)
    if m:
        return float(m.group(1).replace(",", "."))
    return _parse_float(raw)


def parse_mt5_tester_report(raw: bytes, filename: str = "") -> dict[str, Any]:
    """Parse MetaTrader 5 Strategy Tester HTML or XML report into normalized baseline metrics,
    equity curve, and daily returns map for Live vs Backtest Drift and Portfolio Combiner.
    """
    text = _decode_report_bytes(raw)
    ext = filename.rsplit(".", 1)[-1].lower() if "." in filename else "html"
    is_xml = ext == "xml" or text.lstrip().startswith("<?xml")

    metrics: dict[str, Any] = {
        "net_profit": 0.0,
        "profit_factor": 0.0,
        "expected_payoff": 0.0,
        "max_dd_pct": 0.0,
        "win_rate_pct": 0.0,
        "avg_win": 0.0,
        "avg_loss": 0.0,
        "total_trades": 0,
        "trades_per_week": 0.0,
        "avg_duration_sec": 0.0,
        "initial_deposit": 10000.0,
        "symbol": "",
    }
    equity_curve: list[dict[str, Any]] = []
    daily_pnl: dict[str, float] = defaultdict(float)

    if is_xml:
        try:
            root = ET.fromstring(text)
            rows: list[list[str]] = []
            for row in root.iter():
                if row.tag.endswith("Row"):
                    cells = []
                    for cell in row:
                        val = "".join(cell.itertext()).strip()
                        if val:
                            cells.append(val)
                    if cells:
                        rows.append(cells)
            _extract_from_rows(rows, metrics, equity_curve, daily_pnl)
        except ET.ParseError:
            is_xml = False

    if not is_xml:
        rows = []
        for tr in re.findall(r"<tr[^>]*>(.*?)</tr>", text, flags=re.IGNORECASE | re.DOTALL):
            cells = [
                _strip_tags(c) for c in re.findall(r"<t[dh][^>]*>(.*?)</t[dh]>", tr, flags=re.IGNORECASE | re.DOTALL)
            ]
            cells = [c for c in cells if c != ""]
            if cells:
                rows.append(cells)
        _extract_from_rows(rows, metrics, equity_curve, daily_pnl)

    # Synthesize equity curve & daily returns if report had summary metrics only
    if not equity_curve and metrics["total_trades"] > 0:
        dep = float(metrics.get("initial_deposit") or 10000.0)
        net = float(metrics.get("net_profit") or 0.0)
        equity_curve = [
            {"idx": 0, "date": "start", "balance_usd": round(dep, 2)},
            {"idx": metrics["total_trades"], "date": "end", "balance_usd": round(dep + net, 2)},
        ]

    # Compute trades_per_week if dates exist
    if daily_pnl and metrics["trades_per_week"] == 0.0 and metrics["total_trades"] > 0:
        dates = sorted(daily_pnl.keys())
        try:
            d0 = datetime.strptime(dates[0], "%Y-%m-%d")
            d1 = datetime.strptime(dates[-1], "%Y-%m-%d")
            weeks = max(1.0, (d1 - d0).days / 7.0)
            metrics["trades_per_week"] = round(metrics["total_trades"] / weeks, 2)
        except ValueError:
            pass

    dep = float(metrics.get("initial_deposit") or 10000.0)
    daily_returns = {d: round(v / dep * 100.0, 4) for d, v in sorted(daily_pnl.items())}

    return {
        "source_format": "xml" if is_xml else "html",
        "metrics": metrics,
        "equity_curve": equity_curve[:500],
        "daily_returns": daily_returns,
    }


def _extract_from_rows(
    rows: list[list[str]],
    metrics: dict[str, Any],
    equity_curve: list[dict[str, Any]],
    daily_pnl: dict[str, float],
) -> None:
    date_re = re.compile(r"(\d{4})[./-](\d{2})[./-](\d{2})")
    running_balance = float(metrics.get("initial_deposit") or 10000.0)
    deal_idx = 0

    for cells in rows:
        # Pairwise key-value scanning for MT5 summary header
        for i in range(len(cells) - 1):
            k = cells[i].lower().strip().rstrip(":")
            v = cells[i + 1].strip()
            if k in ("symbol", "символ") and not metrics["symbol"]:
                metrics["symbol"] = v.split()[0].upper()[:32]
            elif k in ("initial deposit", "начальный депозит"):
                val = _parse_float(v)
                if val > 0:
                    metrics["initial_deposit"] = val
                    running_balance = val
            elif k in ("total net profit", "чистая прибыль"):
                metrics["net_profit"] = round(_parse_float(v), 2)
            elif k in ("profit factor", "прибыльность"):
                metrics["profit_factor"] = round(_parse_float(v), 3)
            elif k in ("expected payoff", "матожидание выигрыша"):
                metrics["expected_payoff"] = round(_parse_float(v), 2)
            elif k in (
                "balance drawdown maximal",
                "equity drawdown maximal",
                "balance drawdown relative",
                "максимальная просадка баланса",
                "максимальная просадка средств",
                "относительная просадка баланса",
            ):
                pct = _parse_pct_in_parens(v)
                if pct > metrics["max_dd_pct"]:
                    metrics["max_dd_pct"] = round(pct, 2)
            elif k in ("total trades", "всего трейдов", "всего сделок"):
                metrics["total_trades"] = max(metrics["total_trades"], int(_parse_float(v)))
            elif k in ("profit trades (% of total)", "прибыльные трейды (% от всех)"):
                metrics["win_rate_pct"] = round(_parse_pct_in_parens(v), 2)
            elif k in ("average profit trade", "средняя прибыльная сделка"):
                metrics["avg_win"] = round(_parse_float(v), 2)
            elif k in ("average loss trade", "средняя убыточная сделка"):
                metrics["avg_loss"] = round(abs(_parse_float(v)), 2)

        # Scan deal rows (first cell looks like YYYY.MM.DD HH:MM:SS)
        if len(cells) >= 8:
            dm = date_re.search(cells[0])
            if dm:
                day_key = f"{dm.group(1)}-{dm.group(2)}-{dm.group(3)}"
                # In MT5 Deals table, last columns typically contain Profit and Balance
                try:
                    bal_candidate = _parse_float(cells[-2] if len(cells) >= 12 else cells[-1])
                    prof_candidate = _parse_float(cells[-3] if len(cells) >= 12 else cells[-2])
                    if abs(prof_candidate) > 1e-6:
                        daily_pnl[day_key] += prof_candidate
                        deal_idx += 1
                        if bal_candidate > 0:
                            running_balance = bal_candidate
                        else:
                            running_balance += prof_candidate
                        equity_curve.append(
                            {"idx": deal_idx, "date": day_key, "balance_usd": round(running_balance, 2)}
                        )
                except Exception:  # noqa: BLE001
                    pass


def compute_live_vs_backtest_drift(
    baseline_metrics: dict[str, Any],
    live_metrics: dict[str, Any],
    thresholds: dict[str, float] | None = None,
) -> dict[str, Any]:
    """Compare MT5 Strategy Tester baseline vs Live real deals and classify drift status."""
    th = {
        "pf_drop_warn_pct": 15.0,
        "pf_drop_crit_pct": 25.0,
        "dd_mult_warn": 1.2,
        "dd_mult_crit": 1.5,
        "wr_drop_warn_pp": 8.0,
        "wr_drop_crit_pp": 15.0,
        **(thresholds or {}),
    }

    def _row(key: str, label: str, unit: str, higher_better: bool = True) -> dict[str, Any]:
        bt = float(baseline_metrics.get(key) or 0.0)
        lv = float(live_metrics.get(key) or 0.0)
        delta = round(lv - bt, 3)
        delta_pct = round(((lv - bt) / abs(bt)) * 100.0, 2) if abs(bt) > 1e-9 else 0.0
        return {
            "key": key,
            "label": label,
            "unit": unit,
            "backtest": round(bt, 3),
            "live": round(lv, 3),
            "delta": delta,
            "delta_pct": delta_pct,
            "higher_better": higher_better,
        }

    rows = [
        _row("win_rate_pct", "Win Rate", "%", True),
        _row("profit_factor", "Profit Factor", "", True),
        _row("expected_payoff", "Expected Payoff", "$", True),
        _row("max_dd_pct", "Max DD", "%", False),
        _row("avg_win", "Avg Win", "$", True),
        _row("avg_loss", "Avg Loss", "$", False),
        _row("trades_per_week", "Сделок / нед.", "", True),
        _row("avg_duration_sec", "Сред. длительность", "s", False),
    ]

    status = "OK"
    reasons: list[str] = []

    bt_pf = float(baseline_metrics.get("profit_factor") or 0.0)
    lv_pf = float(live_metrics.get("profit_factor") or 0.0)
    if bt_pf > 0 and live_metrics.get("total_trades", 0) >= 5:
        pf_drop = ((bt_pf - lv_pf) / bt_pf) * 100.0
        if pf_drop >= th["pf_drop_crit_pct"]:
            status = "CRITICAL"
            reasons.append(f"Падение Profit Factor на {pf_drop:.1f}% (порог {th['pf_drop_crit_pct']:.0f}%)")
        elif pf_drop >= th["pf_drop_warn_pct"]:
            if status != "CRITICAL":
                status = "WARN"
            reasons.append(f"Снижение Profit Factor на {pf_drop:.1f}%")

    bt_dd = float(baseline_metrics.get("max_dd_pct") or 0.0)
    lv_dd = float(live_metrics.get("max_dd_pct") or 0.0)
    if bt_dd > 0:
        if lv_dd >= bt_dd * th["dd_mult_crit"]:
            status = "CRITICAL"
            reasons.append(f"Превышение Max DD ({lv_dd:.1f}% vs эталон {bt_dd:.1f}%)")
        elif lv_dd >= bt_dd * th["dd_mult_warn"]:
            if status != "CRITICAL":
                status = "WARN"
            reasons.append(f"Рост Max DD ({lv_dd:.1f}% vs эталон {bt_dd:.1f}%)")

    bt_wr = float(baseline_metrics.get("win_rate_pct") or 0.0)
    lv_wr = float(live_metrics.get("win_rate_pct") or 0.0)
    if bt_wr > 0 and live_metrics.get("total_trades", 0) >= 5:
        wr_drop = bt_wr - lv_wr
        if wr_drop >= th["wr_drop_crit_pp"]:
            status = "CRITICAL"
            reasons.append(f"Падение Win Rate на {wr_drop:.1f} п.п.")
        elif wr_drop >= th["wr_drop_warn_pp"]:
            if status != "CRITICAL":
                status = "WARN"
            reasons.append(f"Снижение Win Rate на {wr_drop:.1f} п.п.")

    status_label = {"OK": "В норме", "WARN": "Внимание", "CRITICAL": "Критический дрифт"}[status]
    return {
        "status": status,
        "status_label": status_label,
        "reasons": reasons,
        "thresholds": th,
        "rows": rows,
    }


def _pearson(xs: list[float], ys: list[float]) -> float:
    n = len(xs)
    if n < 2:
        return 0.0
    mx = sum(xs) / n
    my = sum(ys) / n
    num = sum((a - mx) * (b - my) for a, b in zip(xs, ys, strict=False))
    den_x = math.sqrt(sum((a - mx) ** 2 for a in xs))
    den_y = math.sqrt(sum((b - my) ** 2 for b in ys))
    if den_x < 1e-12 or den_y < 1e-12:
        return 0.0
    return round(max(-1.0, min(1.0, num / (den_x * den_y))), 3)


def combine_backtest_portfolios(items: list[dict[str, Any]], initial_capital_usd: float = 10000.0) -> dict[str, Any]:
    """Multi-Backtest Portfolio Combiner:
    Combines 2-10 MT5 backtests into a joint equity curve, joint Max DD,
    daily returns correlation matrix, and inverse-volatility optimal capital weights.
    """
    if not items:
        return {
            "count": 0,
            "initial_capital_usd": initial_capital_usd,
            "final_equity_usd": initial_capital_usd,
            "net_profit_usd": 0.0,
            "joint_max_dd_pct": 0.0,
            "sharpe_estimate": 0.0,
            "labels": [],
            "weights": [],
            "correlation_matrix": [],
            "equity_curve": [],
        }

    all_dates: set[str] = set()
    for it in items:
        all_dates.update((it.get("daily_returns") or {}).keys())
    sorted_dates = sorted(all_dates)

    # Fallback synthetic dates if reports had no dated deal rows
    if not sorted_dates:
        sorted_dates = [f"D{i + 1:02d}" for i in range(10)]
        series_map: list[list[float]] = []
        for it in items:
            m = it.get("metrics") or {}
            dep = float(m.get("initial_deposit") or 10000.0)
            net = float(m.get("net_profit") or 0.0)
            step = (net / dep * 100.0) / 10.0
            series_map.append([round(step, 4)] * 10)
    else:
        series_map = [[float((it.get("daily_returns") or {}).get(d, 0.0)) for d in sorted_dates] for it in items]

    # Inverse-volatility weights (Risk Parity heuristic)
    vols: list[float] = []
    for ser in series_map:
        mean = sum(ser) / max(1, len(ser))
        var = sum((x - mean) ** 2 for x in ser) / max(1, len(ser))
        vols.append(max(0.05, math.sqrt(var)))

    inv_vols = [1.0 / v for v in vols]
    total_inv = sum(inv_vols) or 1.0
    weights = [round(iv / total_inv, 4) for iv in inv_vols]

    # Correlation matrix
    n = len(items)
    corr_matrix: list[list[float]] = []
    for i in range(n):
        row = []
        for j in range(n):
            row.append(1.0 if i == j else _pearson(series_map[i], series_map[j]))
        corr_matrix.append(row)

    # Joint equity curve & Max DD
    eq = initial_capital_usd
    peak = eq
    max_dd_pct = 0.0
    curve: list[dict[str, Any]] = []
    port_daily_rets: list[float] = []

    for idx, d in enumerate(sorted_dates):
        day_ret_pct = sum(weights[i] * series_map[i][idx] for i in range(n))
        port_daily_rets.append(day_ret_pct)
        eq = eq * (1.0 + day_ret_pct / 100.0)
        if eq > peak:
            peak = eq
        dd = ((peak - eq) / peak) * 100.0 if peak > 0 else 0.0
        if dd > max_dd_pct:
            max_dd_pct = dd
        curve.append({"date": d, "equity_usd": round(eq, 2), "drawdown_pct": round(dd, 2)})

    mean_r = sum(port_daily_rets) / max(1, len(port_daily_rets))
    std_r = math.sqrt(sum((x - mean_r) ** 2 for x in port_daily_rets) / max(1, len(port_daily_rets)))
    sharpe = round((mean_r / std_r) * math.sqrt(252), 2) if std_r > 1e-9 else 0.0

    labels = [str(it.get("label") or it.get("symbol") or f"EA #{i + 1}") for i, it in enumerate(items)]
    return {
        "count": n,
        "initial_capital_usd": round(initial_capital_usd, 2),
        "final_equity_usd": round(eq, 2),
        "net_profit_usd": round(eq - initial_capital_usd, 2),
        "joint_max_dd_pct": round(max_dd_pct, 2),
        "sharpe_estimate": sharpe,
        "labels": labels,
        "weights": [
            {"label": labels[i], "weight_pct": round(weights[i] * 100.0, 2), "vol_pct": round(vols[i], 3)}
            for i in range(n)
        ],
        "correlation_matrix": corr_matrix,
        "equity_curve": curve,
    }
