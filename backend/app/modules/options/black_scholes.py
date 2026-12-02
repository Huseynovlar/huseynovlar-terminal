"""Black-Scholes-Merton Pricing, All 5 Greeks, Newton-Raphson IV Solver, Max Pain, GEX & Strategy Payoff Engine."""

from __future__ import annotations

import math
from typing import Any

_SQRT_2 = math.sqrt(2.0)
_SQRT_2PI = math.sqrt(2.0 * math.pi)


def norm_cdf(x: float) -> float:
    return 0.5 * (1.0 + math.erf(x / _SQRT_2))


def norm_pdf(x: float) -> float:
    return math.exp(-0.5 * x * x) / _SQRT_2PI


def bs_price_and_greeks(
    spot: float,
    strike: float,
    time_years: float,
    rate: float,
    vol: float,
    option_type: str = "call",
    dividend_yield: float = 0.0,
) -> dict[str, float]:
    """Compute Black-Scholes-Merton theoretical price and all 5 Greeks (Delta, Gamma, Theta/day, Vega/1%, Rho/1%)."""
    s = max(1e-9, float(spot))
    k = max(1e-9, float(strike))
    t = max(0.0, float(time_years))
    r = float(rate)
    q = float(dividend_yield)
    sigma = max(1e-4, float(vol))
    is_call = option_type.strip().lower().startswith("c")

    if t <= 1e-6:
        intrinsic = max(0.0, s - k) if is_call else max(0.0, k - s)
        delta = (
            (1.0 if s > k else (0.5 if s == k else 0.0)) if is_call else (-1.0 if s < k else (-0.5 if s == k else 0.0))
        )
        return {
            "price": round(intrinsic, 6),
            "delta": round(delta, 5),
            "gamma": 0.0,
            "theta": 0.0,
            "vega": 0.0,
            "rho": 0.0,
        }

    sqrt_t = math.sqrt(t)
    d1 = (math.log(s / k) + (r - q + 0.5 * sigma * sigma) * t) / (sigma * sqrt_t)
    d2 = d1 - sigma * sqrt_t

    disc_r = math.exp(-r * t)
    disc_q = math.exp(-q * t)
    pdf_d1 = norm_pdf(d1)
    cdf_d1 = norm_cdf(d1)
    cdf_d2 = norm_cdf(d2)

    if is_call:
        price = s * disc_q * cdf_d1 - k * disc_r * cdf_d2
        delta = disc_q * cdf_d1
        theta_annual = (
            -(s * disc_q * pdf_d1 * sigma) / (2.0 * sqrt_t) - r * k * disc_r * cdf_d2 + q * s * disc_q * cdf_d1
        )
        rho = k * t * disc_r * cdf_d2 / 100.0
    else:
        cdf_neg_d1 = norm_cdf(-d1)
        cdf_neg_d2 = norm_cdf(-d2)
        price = k * disc_r * cdf_neg_d2 - s * disc_q * cdf_neg_d1
        delta = disc_q * (cdf_d1 - 1.0)
        theta_annual = (
            -(s * disc_q * pdf_d1 * sigma) / (2.0 * sqrt_t) + r * k * disc_r * cdf_neg_d2 - q * s * disc_q * cdf_neg_d1
        )
        rho = -k * t * disc_r * cdf_neg_d2 / 100.0

    gamma = (disc_q * pdf_d1) / (s * sigma * sqrt_t)
    vega = (s * disc_q * pdf_d1 * sqrt_t) / 100.0
    theta_day = theta_annual / 365.0

    return {
        "price": round(max(0.0, price), 6),
        "delta": round(delta, 5),
        "gamma": round(gamma, 6),
        "theta": round(theta_day, 5),
        "vega": round(vega, 5),
        "rho": round(rho, 5),
    }


def solve_implied_volatility(
    market_price: float,
    spot: float,
    strike: float,
    time_years: float,
    rate: float = 0.045,
    option_type: str = "call",
    dividend_yield: float = 0.0,
    initial_vol: float = 0.40,
) -> float | None:
    """Solve Black-Scholes Implied Volatility via damped Newton-Raphson with bisection fallback."""
    if market_price <= 0 or spot <= 0 or strike <= 0 or time_years <= 1e-6:
        return None
    is_call = option_type.strip().lower().startswith("c")
    intrinsic = max(0.0, spot - strike) if is_call else max(0.0, strike - spot)
    if market_price < intrinsic * 0.99:
        return None

    sigma = max(0.02, min(4.0, float(initial_vol)))
    for _ in range(32):
        res = bs_price_and_greeks(spot, strike, time_years, rate, sigma, option_type, dividend_yield)
        diff = res["price"] - market_price
        if abs(diff) < 1e-5:
            return round(sigma, 5)
        vega_raw = res["vega"] * 100.0  # per 1.0 vol
        if vega_raw < 1e-7:
            break
        step = max(-0.5, min(0.5, diff / vega_raw))
        sigma = max(0.005, min(5.0, sigma - step))

    # Bisection fallback
    lo, hi = 0.005, 5.0
    for _ in range(40):
        mid = 0.5 * (lo + hi)
        px = bs_price_and_greeks(spot, strike, time_years, rate, mid, option_type, dividend_yield)["price"]
        if abs(px - market_price) < 1e-4:
            return round(mid, 5)
        if px > market_price:
            hi = mid
        else:
            lo = mid
    return round(0.5 * (lo + hi), 5)


def compute_max_pain(contracts: list[dict[str, Any]]) -> dict[str, Any]:
    """Compute Max Pain strike (strike minimizing total intrinsic payout to option buyers at expiry)."""
    strikes = sorted({float(c["strike"]) for c in contracts if c.get("strike") and float(c["strike"]) > 0})
    if not strikes:
        return {"max_pain_strike": None, "total_payout_at_max_pain": 0.0, "profile": []}

    profile: list[dict[str, float]] = []
    best_strike = strikes[0]
    best_payout = float("inf")

    for test_k in strikes:
        payout = 0.0
        for c in contracts:
            k = float(c.get("strike") or 0.0)
            oi = float(c.get("open_interest") or 0.0)
            if k <= 0 or oi <= 0:
                continue
            mult = float(c.get("multiplier") or 1.0)
            otype = str(c.get("option_type") or "call").lower()
            if otype.startswith("c"):
                payout += max(0.0, test_k - k) * oi * mult
            else:
                payout += max(0.0, k - test_k) * oi * mult
        profile.append({"strike": test_k, "payout_usd": round(payout, 2)})
        if payout < best_payout:
            best_payout = payout
            best_strike = test_k

    return {
        "max_pain_strike": best_strike,
        "total_payout_at_max_pain": round(best_payout, 2) if best_payout < float("inf") else 0.0,
        "profile": profile,
    }


def compute_gex_and_pcr(contracts: list[dict[str, Any]], spot: float) -> dict[str, Any]:
    """Compute Gamma Exposure (GEX) per strike, Put/Call OI & Volume ratios, and IV Smile points."""
    by_strike: dict[float, dict[str, Any]] = {}
    call_oi_total = 0.0
    put_oi_total = 0.0
    call_vol_total = 0.0
    put_vol_total = 0.0

    for c in contracts:
        k = float(c.get("strike") or 0.0)
        if k <= 0:
            continue
        otype = str(c.get("option_type") or "call").lower()
        oi = float(c.get("open_interest") or 0.0)
        vol = float(c.get("volume") or 0.0)
        gamma = float(c.get("gamma") or 0.0)
        iv = float(c.get("iv") or 0.0)
        mult = float(c.get("multiplier") or 1.0)

        # Dealer GEX convention: +gamma * OI * spot^2 * 0.01 * mult for calls, negative for puts
        gex_val = gamma * oi * spot * spot * 0.01 * mult
        row = by_strike.setdefault(
            k,
            {
                "strike": k,
                "call_gex": 0.0,
                "put_gex": 0.0,
                "net_gex": 0.0,
                "call_oi": 0.0,
                "put_oi": 0.0,
                "call_iv": None,
                "put_iv": None,
            },
        )
        if otype.startswith("c"):
            call_oi_total += oi
            call_vol_total += vol
            row["call_gex"] += gex_val
            row["call_oi"] += oi
            if iv > 0:
                row["call_iv"] = round(iv * 100.0 if iv <= 5.0 else iv, 2)
        else:
            put_oi_total += oi
            put_vol_total += vol
            row["put_gex"] -= gex_val
            row["put_oi"] += oi
            if iv > 0:
                row["put_iv"] = round(iv * 100.0 if iv <= 5.0 else iv, 2)
        row["net_gex"] = row["call_gex"] + row["put_gex"]

    strikes_sorted = sorted(by_strike.keys())
    gex_profile = [
        {
            "strike": k,
            "call_gex": round(by_strike[k]["call_gex"], 2),
            "put_gex": round(by_strike[k]["put_gex"], 2),
            "net_gex": round(by_strike[k]["net_gex"], 2),
            "call_oi": round(by_strike[k]["call_oi"], 2),
            "put_oi": round(by_strike[k]["put_oi"], 2),
        }
        for k in strikes_sorted
    ]
    iv_smile = [
        {
            "strike": k,
            "call_iv": by_strike[k]["call_iv"],
            "put_iv": by_strike[k]["put_iv"],
            "mid_iv": round(
                (
                    (by_strike[k]["call_iv"] or by_strike[k]["put_iv"] or 0.0)
                    + (by_strike[k]["put_iv"] or by_strike[k]["call_iv"] or 0.0)
                )
                / 2.0,
                2,
            )
            if (by_strike[k]["call_iv"] is not None or by_strike[k]["put_iv"] is not None)
            else None,
        }
        for k in strikes_sorted
    ]

    pcr_oi = round(put_oi_total / call_oi_total, 3) if call_oi_total > 0 else 0.0
    pcr_vol = round(put_vol_total / call_vol_total, 3) if call_vol_total > 0 else 0.0
    net_gex_total = round(sum(r["net_gex"] for r in gex_profile), 2)

    return {
        "gex_profile": gex_profile,
        "iv_smile": iv_smile,
        "net_gex_total": net_gex_total,
        "call_oi_total": round(call_oi_total, 2),
        "put_oi_total": round(put_oi_total, 2),
        "call_volume_total": round(call_vol_total, 2),
        "put_volume_total": round(put_vol_total, 2),
        "pcr_oi": pcr_oi,
        "pcr_volume": pcr_vol,
    }


def compute_strategy_payoff(
    spot: float,
    legs: list[dict[str, Any]],
    *,
    rate: float = 0.045,
    steps: int = 81,
) -> dict[str, Any]:
    """Compute multi-leg options strategy payoff (At Expiry vs T+0), breakevens, max profit/loss & net Greeks.

    Each leg: {option_type: 'call'|'put'|'stock', side: 'long'|'short', strike, premium, qty, iv, dte_days, multiplier}
    """
    if spot <= 0 or not legs:
        return {
            "points": [],
            "breakevens": [],
            "max_profit": 0.0,
            "max_loss": 0.0,
            "net_premium": 0.0,
            "net_greeks": {"delta": 0.0, "gamma": 0.0, "theta": 0.0, "vega": 0.0, "rho": 0.0},
        }

    strikes = [float(leg.get("strike") or spot) for leg in legs if leg.get("option_type") != "stock"]
    ref_lo = min([spot * 0.72, *[k * 0.82 for k in strikes]])
    ref_hi = max([spot * 1.28, *[k * 1.18 for k in strikes]])
    lo = max(0.01, ref_lo)
    hi = max(lo + 1.0, ref_hi)
    n = max(21, min(151, int(steps)))
    step_sz = (hi - lo) / (n - 1)

    net_premium = 0.0
    net_delta = 0.0
    net_gamma = 0.0
    net_theta = 0.0
    net_vega = 0.0
    net_rho = 0.0

    for leg in legs:
        otype = str(leg.get("option_type") or "call").lower()
        sign = 1.0 if str(leg.get("side") or "long").lower() == "long" else -1.0
        qty = abs(float(leg.get("qty") or 1.0))
        mult = float(leg.get("multiplier") or 1.0)
        prem = float(leg.get("premium") or 0.0)
        if otype == "stock":
            net_delta += sign * qty * mult
            continue
        net_premium += -sign * prem * qty * mult
        k = float(leg.get("strike") or spot)
        iv = float(leg.get("iv") or 0.45)
        if iv > 5.0:
            iv = iv / 100.0
        dte = max(1.0, float(leg.get("dte_days") or 30.0))
        g = bs_price_and_greeks(spot, k, dte / 365.0, rate, iv, otype)
        net_delta += sign * g["delta"] * qty * mult
        net_gamma += sign * g["gamma"] * qty * mult
        net_theta += sign * g["theta"] * qty * mult
        net_vega += sign * g["vega"] * qty * mult
        net_rho += sign * g["rho"] * qty * mult

    points: list[dict[str, float]] = []
    for i in range(n):
        px = lo + i * step_sz
        pnl_exp = 0.0
        pnl_t0 = 0.0
        for leg in legs:
            otype = str(leg.get("option_type") or "call").lower()
            sign = 1.0 if str(leg.get("side") or "long").lower() == "long" else -1.0
            qty = abs(float(leg.get("qty") or 1.0))
            mult = float(leg.get("multiplier") or 1.0)
            prem = float(leg.get("premium") or 0.0)
            k = float(leg.get("strike") or spot)
            if otype == "stock":
                entry = prem if prem > 0 else spot
                diff = sign * (px - entry) * qty * mult
                pnl_exp += diff
                pnl_t0 += diff
                continue
            intrinsic = max(0.0, px - k) if otype.startswith("c") else max(0.0, k - px)
            pnl_exp += sign * (intrinsic - prem) * qty * mult

            iv = float(leg.get("iv") or 0.45)
            if iv > 5.0:
                iv = iv / 100.0
            dte = max(1.0, float(leg.get("dte_days") or 30.0))
            t0_px = bs_price_and_greeks(px, k, dte / 365.0, rate, iv, otype)["price"]
            pnl_t0 += sign * (t0_px - prem) * qty * mult

        points.append(
            {
                "price": round(px, 4),
                "pnl_expiry": round(pnl_exp, 2),
                "pnl_t0": round(pnl_t0, 2),
            }
        )

    # Detect breakevens where pnl_expiry crosses 0
    breakevens: list[float] = []
    for i in range(1, len(points)):
        y0 = points[i - 1]["pnl_expiry"]
        y1 = points[i]["pnl_expiry"]
        if ((y0 <= 0 <= y1) or (y0 >= 0 >= y1)) and abs(y1 - y0) > 1e-9:
            x0 = points[i - 1]["price"]
            x1 = points[i]["price"]
            be = x0 + (0.0 - y0) * (x1 - x0) / (y1 - y0)
            if not breakevens or abs(be - breakevens[-1]) > step_sz * 0.5:
                breakevens.append(round(be, 2))

    exp_vals = [p["pnl_expiry"] for p in points]
    return {
        "points": points,
        "breakevens": breakevens[:4],
        "max_profit": round(max(exp_vals), 2) if exp_vals else 0.0,
        "max_loss": round(min(exp_vals), 2) if exp_vals else 0.0,
        "net_premium": round(net_premium, 2),
        "net_greeks": {
            "delta": round(net_delta, 4),
            "gamma": round(net_gamma, 6),
            "theta": round(net_theta, 3),
            "vega": round(net_vega, 3),
            "rho": round(net_rho, 3),
        },
    }
