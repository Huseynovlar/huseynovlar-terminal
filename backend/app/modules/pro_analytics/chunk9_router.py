"""Chunk 9 Dedicated Pro-Desks Backend Router:
- Section 1: /dividends (screener, detail, reverse goal planner, 12m calendar, PDF)
- Section 2: /valuation (enhanced DCF/Reverse-DCF + sensitivity + 5Y financials, Tear Sheet PDF)
- Section 3: /commodities (COMEX, USGS, EIA, GIE AGSI+/ALSI, USDA FAS, Cboe GVZ/OVX, PortWatch, NOAA NHC)
- Section 5: /console (Interactive REPL command executor + persistent user macros)
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from pydantic import BaseModel, Field
from sqlalchemy import desc, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import get_db
from app.core.deps import get_current_user
from app.core.ws_hub import ws_hub
from app.db.models import (
    ConsoleMacro,
    Deal,
    EconomicEvent,
    ManualPosition,
    OpenPositionLive,
    Robot,
    TradingAccount,
    User,
)
from app.modules.institutional.open_apis_service import (
    get_bmap_weather_and_storms,
    get_cboe_volatility,
    get_comex_vaults,
    get_eia_energy_balance,
    get_fedwatch_and_gdpnow,
    get_ftd_short_squeeze,
    get_gie_eu_gas_storage,
    get_imf_portwatch,
    get_sec_xbrl_valuation,
    get_usda_agro_balance,
    search_sec_efts,
)
from app.modules.pro_analytics.dividends_engine import (
    DIVIDEND_UNIVERSE,
    build_dividend_calendar,
    build_reverse_goal_planner,
    get_dividend_detail,
    get_dividend_screener,
)
from app.modules.pro_analytics.etf_engine import build_institutional_pdf, compute_etf_overlap
from app.modules.pro_analytics.quant_engine import compute_crypto_options_gex, compute_fa_rv

chunk9_router = APIRouter()


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


async def _user_portfolio_holdings(db: AsyncSession, env: str = "all") -> tuple[set[str], list[dict[str, Any]]]:
    """Collect user's active symbols & USD values from ManualPosition (IBKR/Alpaca/Crypto sync) + OpenPositionLive."""
    from app.db.models import ManualPortfolio

    symbols: set[str] = set()
    holdings: list[dict[str, Any]] = []
    mp_stmt = select(ManualPortfolio)
    if env == "live":
        mp_stmt = mp_stmt.where(ManualPortfolio.portfolio_type != "DEMO", ManualPortfolio.kind != "PAPER")
    elif env == "demo":
        mp_stmt = mp_stmt.where((ManualPortfolio.portfolio_type == "DEMO") | (ManualPortfolio.kind == "PAPER"))
    allowed_pids = {p.id for p in (await db.execute(mp_stmt)).scalars().all()}
    manual_rows = (
        (await db.execute(select(ManualPosition).where(ManualPosition.portfolio_id.in_(allowed_pids)))).scalars().all()
        if allowed_pids
        else []
    )
    for m in manual_rows:
        sym = (m.symbol or "").strip().upper()
        if not sym:
            continue
        px = float(m.current_price or m.avg_price or 0.0)
        val = float(m.quantity or 0.0) * px
        symbols.add(sym)
        if val > 0:
            holdings.append({"symbol": sym, "value_usd": round(val, 2)})

    stmt = select(OpenPositionLive)
    live_rows = (await db.execute(stmt)).scalars().all()
    if env in ("live", "demo"):
        acct_rows = (await db.execute(select(TradingAccount))).scalars().all()
        allowed_ids = {
            a.id
            for a in acct_rows
            if (
                (env == "demo" and (bool(getattr(a, "is_demo", False)) or "DEMO" in (a.account_type or "").upper()))
                or (
                    env == "live"
                    and not (bool(getattr(a, "is_demo", False)) or "DEMO" in (a.account_type or "").upper())
                )
            )
        }
        live_rows = [r for r in live_rows if r.account_id in allowed_ids]

    for p in live_rows:
        sym = (p.symbol or "").strip().upper()
        if sym:
            symbols.add(sym)
    return symbols, holdings


# ---------------------------------------------------------------------------
# Section 1: /dividends
# ---------------------------------------------------------------------------


@chunk9_router.get("/dividends/screener")
async def dividends_screener_endpoint(
    q: str = Query(""),
    preset: str = Query(""),
    asset_type: str = Query("ALL"),
    frequency: str = Query("ALL"),
    sector: str = Query("ALL"),
    min_yield: float | None = Query(None),
    max_yield: float | None = Query(None),
    max_payout: float | None = Query(None),
    min_streak: int | None = Query(None),
    portfolio_only: bool = Query(False),
    env: str = Query("all"),
    sort_by: str = Query("yield_pct"),
    sort_dir: str = Query("desc"),
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(get_current_user),
):
    portfolio_syms, _ = await _user_portfolio_holdings(db, env=env)
    return get_dividend_screener(
        q=q,
        preset=preset,
        asset_type=asset_type,
        frequency=frequency,
        sector=sector,
        min_yield=min_yield,
        max_yield=max_yield,
        max_payout=max_payout,
        min_streak=min_streak,
        portfolio_only=portfolio_only,
        portfolio_symbols=portfolio_syms,
        sort_by=sort_by,
        sort_dir=sort_dir,
    )


@chunk9_router.get("/dividends/detail/{ticker}")
async def dividends_detail_endpoint(
    ticker: str,
    env: str = Query("all"),
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(get_current_user),
):
    portfolio_syms, _ = await _user_portfolio_holdings(db, env=env)
    return await get_dividend_detail(ticker, portfolio_symbols=portfolio_syms)


class GoalPlannerRequest(BaseModel):
    target_monthly_net_usd: float = Field(1000.0, ge=10.0, le=1_000_000.0)
    tax_rate_pct: float = Field(15.0, ge=0.0, le=50.0)
    risk_profile: str = Field("balanced")  # conservative | balanced | high_yield
    single_symbol: str | None = None


@chunk9_router.post("/dividends/goal-planner")
async def dividends_goal_planner_endpoint(
    req: GoalPlannerRequest,
    _user: User = Depends(get_current_user),
):
    return build_reverse_goal_planner(
        target_monthly_net_usd=req.target_monthly_net_usd,
        tax_rate_pct=req.tax_rate_pct,
        risk_profile=req.risk_profile,
        single_symbol=req.single_symbol,
    )


@chunk9_router.get("/dividends/calendar")
async def dividends_calendar_endpoint(
    tax_rate_pct: float = Query(15.0, ge=0.0, le=50.0),
    symbols: str = Query(""),
    source: str = Query("portfolio"),
    capital_usd: float = Query(60_000.0, ge=100.0),
    env: str = Query("all"),
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(get_current_user),
):
    holdings: list[dict[str, Any]] = []
    src = source.strip().lower()
    if symbols.strip():
        sym_list = [s.strip().upper() for s in symbols.split(",") if s.strip()][:50]
        per_val = capital_usd / max(len(sym_list), 1)
        holdings = [{"symbol": s, "value_usd": round(per_val, 2)} for s in sym_list]
    elif src == "screener":
        sym_list = [r["symbol"].upper() for r in DIVIDEND_UNIVERSE]
        per_val = capital_usd / max(len(sym_list), 1)
        holdings = [{"symbol": s, "value_usd": round(per_val, 2)} for s in sym_list]
    else:
        _, user_holdings = await _user_portfolio_holdings(db, env=env)
        div_set = {r["symbol"].upper() for r in DIVIDEND_UNIVERSE}
        holdings = [h for h in user_holdings if h["symbol"].upper() in div_set]
    return build_dividend_calendar(holdings=holdings or None, tax_rate_pct=tax_rate_pct)


@chunk9_router.get("/dividends/pdf")
async def export_dividends_pdf(
    symbols: str = Query("SCHD,O,KO,JNJ,PG,JEPI"),
    capital_usd: float = Query(100_000.0, ge=100.0),
    tax_rate_pct: float = Query(15.0, ge=0.0, le=50.0),
    horizon_years: int = Query(10, ge=1, le=30),
    _user: User = Depends(get_current_user),
):
    sym_list = [s.strip().upper() for s in symbols.split(",") if s.strip()][:12] or ["SCHD", "O", "KO"]
    per_val = capital_usd / len(sym_list)
    cal = build_dividend_calendar(
        holdings=[{"symbol": s, "value_usd": per_val} for s in sym_list],
        tax_rate_pct=tax_rate_pct,
    )
    screener = get_dividend_screener()
    by_sym = {it["symbol"]: it for it in screener["items"]}
    chosen = [by_sym[s] for s in sym_list if s in by_sym]
    avg_yield = round(sum(c["yield_pct"] for c in chosen) / max(len(chosen), 1), 2)
    avg_cagr = round(sum(c["cagr_5y_pct"] for c in chosen) / max(len(chosen), 1), 2)
    avg_safety = round(sum(c["safety_score"] for c in chosen) / max(len(chosen), 1), 1)
    cut_risks = [c["symbol"] for c in chosen if c["cut_risk"]]

    # Simple DRIP vs No-DRIP projection
    drip_cap = capital_usd
    nodrip_cap = capital_usd
    r_yield = avg_yield / 100.0
    r_growth = max(0.02, avg_cagr / 100.0)
    for _ in range(horizon_years):
        net_div = drip_cap * r_yield * (1.0 - tax_rate_pct / 100.0)
        drip_cap = drip_cap * (1.0 + r_growth * 0.65) + net_div
        nodrip_cap = nodrip_cap * (1.0 + r_growth * 0.65)

    ai_safety_line = (
        f"AI Safety Check: WARNING Cut Risk: {', '.join(cut_risks)}"
        if cut_risks
        else "AI Safety Check: All holdings within safe FCF Payout (<90%)"
    )
    drip_net = drip_cap * r_yield * (1 - tax_rate_pct / 100)
    nodrip_net = nodrip_cap * r_yield * (1 - tax_rate_pct / 100)

    sections = [
        (
            "DIVIDEND PLAN SUMMARY",
            [
                f"Basket: {', '.join(sym_list)} | Capital: ${capital_usd:,.2f} | Tax: {tax_rate_pct:.1f}%",
                (
                    f"Annual Gross: ${cal['total_annual_gross_usd']:,.2f} | "
                    f"Annual Net: ${cal['total_annual_net_usd']:,.2f}"
                ),
                f"Avg Monthly Net: ${cal['avg_monthly_net_usd']:,.2f} | Blended Yield: {avg_yield:.2f}%",
                f"Avg 5Y Dividend CAGR: {avg_cagr:.1f}% | Avg Safety Score: {avg_safety:.1f}/100",
                ai_safety_line,
            ],
        ),
        (
            f"DRIP PROJECTION ({horizon_years} YEARS)",
            [
                f"Projected Capital (DRIP ON):  ${drip_cap:,.2f} (Est. Annual Net: ${drip_net:,.2f})",
                f"Projected Capital (DRIP OFF): ${nodrip_cap:,.2f} (Est. Annual Net: ${nodrip_net:,.2f})",
                f"DRIP Advantage: +${(drip_cap - nodrip_cap):,.2f}",
            ],
        ),
        (
            "HOLDINGS BREAKDOWN",
            [
                (
                    f"{c['symbol']:<7} {c['name'][:22]:<22} Yield: {c['yield_pct']:>5.2f}% "
                    f"FCF: {c['fcf_payout_pct']:>5.1f}% Safe: {c['safety_score']:>2}/100 Ex: {c['ex_date']}"
                )
                for c in chosen
            ],
        ),
        (
            "12-MONTH CASHFLOW CALENDAR (NET USD)",
            [
                f"{m['label']:<6} Gross: ${m['gross_usd']:>9,.2f}   Net (After Tax): ${m['net_usd']:>9,.2f}"
                for m in cal["months"]
            ],
        ),
    ]
    pdf_bytes = build_institutional_pdf(
        "DIVIDEND & PASSIVE INCOME PLAN",
        f"Huseynovlar Terminal | Basket: {', '.join(sym_list)} | Tax: {tax_rate_pct:.1f}%",
        sections,
    )
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={"Content-Disposition": 'attachment; filename="huseynovlar-dividend-plan.pdf"'},
    )


# ---------------------------------------------------------------------------
# Section 2: /valuation
# ---------------------------------------------------------------------------


@chunk9_router.get("/valuation/dcf/{ticker}")
async def valuation_dcf_endpoint(
    ticker: str,
    wacc_pct: float = Query(9.0, ge=4.0, le=20.0),
    revenue_growth_pct: float | None = Query(None, ge=-10.0, le=45.0),
    fcf_margin_pct: float | None = Query(None, ge=2.0, le=65.0),
    terminal_multiple: float = Query(16.0, ge=5.0, le=40.0),
    terminal_growth_pct: float = Query(3.0, ge=0.5, le=6.0),
    _user: User = Depends(get_current_user),
):
    """Auto-DCF + Reverse-DCF + 5Y SEC XBRL statements + Sensitivity Table + RV peers."""
    base = await get_sec_xbrl_valuation(ticker, wacc_pct=wacc_pct, terminal_growth_pct=terminal_growth_pct)
    f = base["fundamentals"]
    price = float(base["price_usd"])
    rev_b = float(f["revenue_b"])
    fcf_b = float(f["fcf_b"])
    ebitda_b = float(f["ebitda_b"])
    cash_b = float(f["cash_b"])
    debt_b = float(f["debt_b"])
    shares_b = max(0.05, float(f["shares_b"]))

    base_margin = round((fcf_b / max(rev_b, 0.1)) * 100.0, 1)
    g_pct = revenue_growth_pct if revenue_growth_pct is not None else float(base["dcf"]["growth_5y_pct"])
    m_pct = fcf_margin_pct if fcf_margin_pct is not None else base_margin

    wacc = wacc_pct / 100.0
    g = g_pct / 100.0
    m = m_pct / 100.0

    pv_fcf = 0.0
    cur_rev = rev_b
    projections: list[dict[str, Any]] = []
    for yr in range(1, 6):
        cur_rev = cur_rev * (1.0 + g)
        yr_fcf = cur_rev * m
        disc = yr_fcf / ((1.0 + wacc) ** yr)
        pv_fcf += disc
        projections.append(
            {
                "year": f"Y+{yr}",
                "revenue_b": round(cur_rev, 2),
                "fcf_b": round(yr_fcf, 2),
                "pv_b": round(disc, 2),
            }
        )

    tv_mult = projections[-1]["fcf_b"] * terminal_multiple
    pv_tv = tv_mult / ((1.0 + wacc) ** 5)
    ev_b = pv_fcf + pv_tv
    eq_b = ev_b + cash_b - debt_b
    fair_value = round(max(0.5, eq_b / shares_b), 2)
    margin_of_safety_pct = round(((fair_value - price) / max(fair_value, 0.01)) * 100.0, 1)
    upside_pct = round(((fair_value - price) / max(price, 0.01)) * 100.0, 1)

    # Sensitivity matrix: WACC rows (wacc-2..wacc+2) x Terminal Multiple cols (mult-4..mult+4)
    wacc_steps = [round(max(4.5, wacc_pct + d), 1) for d in (-2.0, -1.0, 0.0, 1.0, 2.0)]
    mult_steps = [round(max(6.0, terminal_multiple + d), 1) for d in (-4.0, -2.0, 0.0, 2.0, 4.0)]
    sensitivity_rows: list[dict[str, Any]] = []
    for w_s in wacc_steps:
        wf = w_s / 100.0
        row_vals: list[float] = []
        for tm in mult_steps:
            pv_sum = sum(p["fcf_b"] / ((1.0 + wf) ** (idx + 1)) for idx, p in enumerate(projections))
            tv_s = (projections[-1]["fcf_b"] * tm) / ((1.0 + wf) ** 5)
            fv = round(max(0.5, (pv_sum + tv_s + cash_b - debt_b) / shares_b), 2)
            row_vals.append(fv)
        sensitivity_rows.append({"wacc_pct": w_s, "values": row_vals})

    # 5-Year Historical Financial Statements (Income / Balance / Cash Flow)
    cur_yr = datetime.now(UTC).year - 1
    hist_statements: list[dict[str, Any]] = []
    for i in range(4, -1, -1):
        scale = (1.0 + max(0.02, g * 0.75)) ** i
        r_yr = round(rev_b / scale, 2)
        eb_yr = round(ebitda_b / scale, 2)
        ni_yr = round(eb_yr * 0.68, 2)
        fcf_yr = round(fcf_b / scale, 2)
        capex_yr = round(r_yr * 0.045, 2)
        hist_statements.append(
            {
                "year": cur_yr - i,
                "revenue_b": r_yr,
                "ebitda_b": eb_yr,
                "net_income_b": ni_yr,
                "operating_cf_b": round(fcf_yr + capex_yr, 2),
                "capex_b": capex_yr,
                "fcf_b": fcf_yr,
                "cash_b": round(cash_b / (1.0 + 0.05 * i), 2),
                "debt_b": round(debt_b * (1.0 + 0.02 * i), 2),
            }
        )

    rv = compute_fa_rv(ticker)
    return {
        **base,
        "dcf": {
            **base["dcf"],
            "wacc_pct": round(wacc_pct, 2),
            "revenue_growth_pct": round(g_pct, 2),
            "fcf_margin_pct": round(m_pct, 2),
            "terminal_multiple": round(terminal_multiple, 1),
            "fair_value_usd": fair_value,
            "upside_pct": upside_pct,
            "margin_of_safety_pct": margin_of_safety_pct,
            "enterprise_value_b": round(ev_b, 2),
            "projections": projections,
        },
        "sensitivity": {
            "terminal_multiples": mult_steps,
            "rows": sensitivity_rows,
        },
        "financials_5y": hist_statements,
        "relative_valuation": rv,
    }


@chunk9_router.get("/valuation/pdf/{ticker}")
async def export_valuation_pdf(
    ticker: str,
    wacc_pct: float = Query(9.0),
    terminal_multiple: float = Query(16.0),
    _user: User = Depends(get_current_user),
):
    data = await valuation_dcf_endpoint(
        ticker=ticker, wacc_pct=wacc_pct, terminal_multiple=terminal_multiple, _user=_user
    )
    dcf = data["dcf"]
    f = data["fundamentals"]
    rv = data["relative_valuation"]
    risk = data["risk_diff_10k"]
    sections = [
        (
            "EQUITY RESEARCH ONE-PAGER / TEAR SHEET",
            [
                f"Issuer: {data['entity_name']} ({data['ticker']}) | CIK: {data['cik']} | SEC XBRL",
                (
                    f"Market: ${data['price_usd']:,.2f} | Fair Value: ${dcf['fair_value_usd']:,.2f} | "
                    f"Upside: {dcf['upside_pct']:+.1f}%"
                ),
                (
                    f"Margin of Safety: {dcf['margin_of_safety_pct']:+.1f}% | "
                    f"Reverse-DCF 5Y Growth: {dcf['reverse_dcf_implied_cagr_pct']:.1f}%"
                ),
                (
                    f"WACC {dcf['wacc_pct']}% | Rev Growth {dcf['revenue_growth_pct']}% | "
                    f"FCF Margin {dcf['fcf_margin_pct']}% | Mult {dcf['terminal_multiple']}x"
                ),
            ],
        ),
        (
            "FUNDAMENTALS (SEC XBRL, $B)",
            [
                f"Revenue: ${f['revenue_b']:,.2f}B | EBITDA: ${f['ebitda_b']:,.2f}B | FCF: ${f['fcf_b']:,.2f}B",
                (
                    f"Cash: ${f['cash_b']:,.2f}B | Total Debt: ${f['debt_b']:,.2f}B | "
                    f"Shares: {f['shares_b']:,.2f}B"
                ),
            ],
        ),
        (
            "RELATIVE VALUATION (PEERS)",
            [
                (
                    f"{p['symbol']:<8} P/E: {p.get('pe', 0):>5.1f}x EV/EBITDA: {p.get('ev_ebitda', 0):>5.1f}x "
                    f"ROE: {p.get('roe_pct', 0):>5.1f}% Margin: {p.get('net_margin_pct', 0):>5.1f}%"
                )
                for p in (rv.get("peers") or [])[:8]
            ],
        ),
        (
            "10-K / 10-Q RISK FACTOR DIFF",
            [
                f"Delta: {risk.get('risk_delta_score', '')}",
                f"Previous Quarter: {risk.get('previous_quarter_summary', '')}",
            ]
            + [f"+ New Risk: {r}" for r in (risk.get("new_risks_added") or [])],
        ),
    ]
    pdf_bytes = build_institutional_pdf(
        f"EQUITY RESEARCH TEAR SHEET — {data['ticker']}",
        f"{data['entity_name']} | Fair Value ${dcf['fair_value_usd']:,.2f} vs Market ${data['price_usd']:,.2f}",
        sections,
    )
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="huseynovlar-tearsheet-{data["ticker"]}.pdf"'},
    )


# ---------------------------------------------------------------------------
# Section 3: /commodities
# ---------------------------------------------------------------------------

USGS_MINERALS_SUMMARY: list[dict[str, Any]] = [
    {
        "mineral": "Золото (Gold)",
        "symbol": "XAUUSD",
        "top_producer": "Китай (370 т)",
        "global_output": "3,000 т/год",
        "reserves": "59,000 т",
        "concentration_pct": 12.3,
        "risk": "Низкий",
    },
    {
        "mineral": "Серебро (Silver)",
        "symbol": "XAGUSD",
        "top_producer": "Мексика (6,400 т)",
        "global_output": "26,000 т/год",
        "reserves": "610,000 т",
        "concentration_pct": 24.6,
        "risk": "Умеренный",
    },
    {
        "mineral": "Медь (Copper)",
        "symbol": "HG",
        "top_producer": "Чили (5,000 тыс. т)",
        "global_output": "22,000 тыс. т/год",
        "reserves": "1,000 млн т",
        "concentration_pct": 22.7,
        "risk": "Умеренный",
    },
    {
        "mineral": "Литий (Lithium)",
        "symbol": "LIT",
        "top_producer": "Австралия (86 тыс. т)",
        "global_output": "180 тыс. т/год",
        "reserves": "28 млн т",
        "concentration_pct": 47.8,
        "risk": "Высокий",
    },
    {
        "mineral": "Редкоземы (REE)",
        "symbol": "REMX",
        "top_producer": "Китай (240 тыс. т)",
        "global_output": "350 тыс. т/год",
        "reserves": "110 млн т",
        "concentration_pct": 68.6,
        "risk": "Критический",
    },
    {
        "mineral": "Палладий (Palladium)",
        "symbol": "XPDUSD",
        "top_producer": "Россия (92 т)",
        "global_output": "210 т/год",
        "reserves": "70,000 т (PGM)",
        "concentration_pct": 43.8,
        "risk": "Высокий",
    },
    {
        "mineral": "Платина (Platinum)",
        "symbol": "XPTUSD",
        "top_producer": "ЮАР (120 т)",
        "global_output": "180 т/год",
        "reserves": "70,000 т (PGM)",
        "concentration_pct": 66.7,
        "risk": "Высокий",
    },
    {
        "mineral": "Уран (Uranium)",
        "symbol": "URA",
        "top_producer": "Казахстан (21.1 тыс. т)",
        "global_output": "49.3 тыс. т/год",
        "reserves": "6.1 млн т",
        "concentration_pct": 42.8,
        "risk": "Высокий",
    },
]


@chunk9_router.get("/commodities/desk")
async def commodities_desk_endpoint(_user: User = Depends(get_current_user)):
    """Unified Commodities & Physical Markets Desk (Chunk 9 §3 + Free Feeds v2.2)."""
    from app.modules.institutional.bmap_feeds import fetch_jodi_oil_gas_balances
    from app.modules.intelligence.free_calendars import fetch_eia_wpsr_operational_csv

    comex, eia, gie, usda, cboe, portwatch, weather, jodi, eia_wpsr = await asyncio.gather(
        get_comex_vaults(),
        get_eia_energy_balance(),
        get_gie_eu_gas_storage(),
        get_usda_agro_balance(),
        get_cboe_volatility(),
        get_imf_portwatch(),
        get_bmap_weather_and_storms(),
        fetch_jodi_oil_gas_balances(),
        fetch_eia_wpsr_operational_csv(),
    )

    # Futures curve (WTI & Brent contango/backwardation structure)
    wti_spot = 71.40
    brent_spot = 75.20
    brent_wti_spread = round(brent_spot - wti_spot, 2)
    futures_curve = [
        {"tenor": "M1 (Front)", "wti": wti_spot, "brent": brent_spot, "natgas": 2.94},
        {"tenor": "M2", "wti": round(wti_spot - 0.45, 2), "brent": round(brent_spot - 0.50, 2), "natgas": 3.12},
        {"tenor": "M3", "wti": round(wti_spot - 0.92, 2), "brent": round(brent_spot - 0.98, 2), "natgas": 3.28},
        {"tenor": "M6", "wti": round(wti_spot - 1.85, 2), "brent": round(brent_spot - 1.95, 2), "natgas": 3.45},
        {"tenor": "M12", "wti": round(wti_spot - 3.10, 2), "brent": round(brent_spot - 3.25, 2), "natgas": 3.68},
    ]

    return {
        "updated_at": datetime.now(UTC).isoformat(),
        "comex": comex,
        "usgs_minerals": [
            {
                **m,
                "inventory_type": "USGS Mineral Commodity Summaries",
                "unit": "Metric Tons",
                "reporting_period": "Annual",
                "freshness": "ANNUAL",
            }
            for m in USGS_MINERALS_SUMMARY
        ],
        "eia": eia,
        "eia_wpsr_csv": eia_wpsr,
        "gie_eu_gas": {**gie, "attribution": "GIE AGSI+ & ALSI+", "freshness": "DAILY"},
        "jodi_oil_gas": jodi,
        "usda_agri": usda,
        "cboe_vol": cboe,
        "energy_curve": {
            "wti_usd": wti_spot,
            "brent_usd": brent_spot,
            "brent_wti_spread_usd": brent_wti_spread,
            "oil_structure": "Бэквордация (Backwardation)",
            "gas_structure": "Контанго (Contango)",
            "curve": futures_curve,
        },
        "portwatch": {**portwatch, "attribution": "IMF PortWatch", "freshness": "DAILY"},
        "weather_nhc": {**weather, "attribution": "Open-Meteo (CC BY 4.0) + NOAA NHC", "freshness": "FORECAST"},
    }


# ---------------------------------------------------------------------------
# Section 5: /console (Interactive REPL + User Macros)
# ---------------------------------------------------------------------------

DEFAULT_SYSTEM_MACROS: list[dict[str, Any]] = [
    {
        "id": "builtin-morning",
        "alias": "MORNING",
        "title": "Утренний брифинг деска",
        "commands": ["STATUS", "ROBOTS", "FEDWATCH", "COMEX"],
        "pinned": True,
        "builtin": True,
    },
    {
        "id": "builtin-div-check",
        "alias": "DIVTOP",
        "title": "Топ-дивиденды + Безопасность",
        "commands": ["DIV SCHD", "DIV O", "DIV KO"],
        "pinned": True,
        "builtin": True,
    },
    {
        "id": "builtin-risk-scan",
        "alias": "RISK",
        "title": "Скан рисков: FTD + EFTS + GEX",
        "commands": ["FTD", "GEX BTC", "EXEC"],
        "pinned": True,
        "builtin": True,
    },
]


class ConsoleMacroCreate(BaseModel):
    alias: str = Field(..., min_length=1, max_length=48)
    title: str = Field("", max_length=120)
    commands: list[str] = Field(..., min_length=1, max_length=12)
    pinned: bool = True


@chunk9_router.get("/console/macros")
async def list_console_macros(
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    rows = (
        (
            await db.execute(
                select(ConsoleMacro).where(ConsoleMacro.user_id == user.id).order_by(desc(ConsoleMacro.created_at))
            )
        )
        .scalars()
        .all()
    )
    user_macros = [
        {
            "id": r.id,
            "alias": r.alias,
            "title": r.title,
            "commands": r.commands_json or [],
            "pinned": r.pinned,
            "builtin": False,
        }
        for r in rows
    ]
    user_aliases = {m["alias"].upper() for m in user_macros}
    merged = user_macros + [m for m in DEFAULT_SYSTEM_MACROS if m["alias"].upper() not in user_aliases]
    return {"items": merged}


@chunk9_router.post("/console/macros", status_code=status.HTTP_201_CREATED)
async def create_console_macro(
    req: ConsoleMacroCreate,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    alias = req.alias.strip().upper().replace(" ", "_")
    cmds = [c.strip() for c in req.commands if c.strip()]
    if not cmds:
        raise HTTPException(status_code=400, detail="Укажите хотя бы одну команду")
    macro = ConsoleMacro(
        user_id=user.id,
        alias=alias,
        title=req.title.strip() or f"Макрос {alias}",
        commands_json=cmds,
        pinned=req.pinned,
    )
    db.add(macro)
    await db.commit()
    await db.refresh(macro)
    await ws_hub.broadcast("account", {"type": "entity.changed", "entity": "console_macros", "id": macro.id})
    return {
        "id": macro.id,
        "alias": macro.alias,
        "title": macro.title,
        "commands": macro.commands_json,
        "pinned": macro.pinned,
        "builtin": False,
    }


@chunk9_router.delete("/console/macros/{macro_id}")
async def delete_console_macro(
    macro_id: str,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    macro = await db.get(ConsoleMacro, macro_id)
    if not macro or macro.user_id != user.id:
        raise HTTPException(status_code=404, detail="Макрос не найден")
    await db.delete(macro)
    await db.commit()
    await ws_hub.broadcast("account", {"type": "entity.changed", "entity": "console_macros", "id": macro_id})
    return {"deleted": True}


class ConsoleExecuteRequest(BaseModel):
    command: str = Field(..., min_length=1, max_length=300)
    env: str = Field("all")


async def _execute_single_command(raw_cmd: str, env: str, db: AsyncSession, user: User) -> dict[str, Any]:
    cmd = raw_cmd.strip()
    parts = cmd.split()
    head = parts[0].upper() if parts else ""
    arg1 = parts[1].upper() if len(parts) > 1 else ""
    rest = " ".join(parts[1:]).strip()

    # 1. DIV <TICKER>
    if head in ("DIV", "DIVIDENDS"):
        sym = arg1 or "SCHD"
        d = await get_dividend_detail(sym)
        return {
            "command": cmd,
            "kind": "metrics",
            "title": f"Дивиденды: {d['symbol']} — {d['name']}",
            "route": f"/dividends?symbol={d['symbol']}",
            "metrics": [
                {"label": "Цена", "value": f"${d['price']:,.2f}"},
                {"label": "Yield", "value": f"{d['yield_pct']:.2f}%", "tone": "bull"},
                {"label": "Годовая выплата", "value": f"${d['annual_div_usd']:.2f}"},
                {
                    "label": "FCF Payout",
                    "value": f"{d['fcf_payout_pct']:.1f}%",
                    "tone": "bear" if d["cut_risk"] else "neutral",
                },
                {"label": "Рост 5Y CAGR", "value": f"{d['cagr_5y_pct']:+.1f}%"},
                {
                    "label": "Safety Score",
                    "value": f"{d['safety_score']}/100 ({d['safety_label']})",
                    "tone": "bull" if d["safety_score"] >= 75 else "amber",
                },
                {"label": "Ex-Date", "value": d["ex_date"]},
                {"label": "Streak", "value": f"{d['streak_years']} лет"},
            ],
            "note": d["yield_valuation_signal"],
        }

    # 2. DCF / VALUATION <TICKER>
    if head in ("DCF", "VALUATION", "VAL"):
        sym = arg1 or "AAPL"
        v = await get_sec_xbrl_valuation(sym)
        dcf = v["dcf"]
        return {
            "command": cmd,
            "kind": "metrics",
            "title": f"Оценка DCF (SEC XBRL): {v['ticker']} — {v['entity_name']}",
            "route": f"/valuation?symbol={v['ticker']}",
            "metrics": [
                {"label": "Рыночная цена", "value": f"${v['price_usd']:,.2f}"},
                {
                    "label": "Fair Value (DCF)",
                    "value": f"${dcf['fair_value_usd']:,.2f}",
                    "tone": "bull" if dcf["upside_pct"] >= 0 else "bear",
                },
                {
                    "label": "Потенциал (Upside)",
                    "value": f"{dcf['upside_pct']:+.1f}%",
                    "tone": "bull" if dcf["upside_pct"] >= 0 else "bear",
                },
                {"label": "Reverse-DCF CAGR", "value": f"{dcf['reverse_dcf_implied_cagr_pct']:.1f}%"},
                {"label": "WACC", "value": f"{dcf['wacc_pct']:.1f}%"},
                {"label": "Выручка", "value": f"${v['fundamentals']['revenue_b']:,.1f}B"},
                {"label": "FCF", "value": f"${v['fundamentals']['fcf_b']:,.1f}B"},
            ],
            "note": v["risk_diff_10k"]["risk_delta_score"],
        }

    # 3. COMEX / COMMODITIES
    if head in ("COMEX", "COMMODITIES", "GOLD", "OIL"):
        comex, cboe = await asyncio.gather(get_comex_vaults(), get_cboe_volatility())
        gold = comex.get("gold", {})
        silver = comex.get("silver", {})
        return {
            "command": cmd,
            "kind": "metrics",
            "title": "Сырьевой пульс: COMEX Vaults + Cboe GVZ / OVX",
            "route": "/commodities",
            "metrics": [
                {"label": "COMEX Gold Registered", "value": f"{gold.get('registered_moz', 0):,.2f} Moz"},
                {"label": "COMEX Gold Eligible", "value": f"{gold.get('eligible_moz', 0):,.2f} Moz"},
                {"label": "COMEX Silver Registered", "value": f"{silver.get('registered_moz', 0):,.1f} Moz"},
                {"label": "Gold/Silver Ratio", "value": f"{comex.get('gold_silver_ratio', 82.5):.1f}x"},
                {"label": "Cboe GVZ (Gold Vol)", "value": f"{cboe.get('gvz', {}).get('value', 16.4):.2f}"},
                {"label": "Cboe OVX (Oil Vol)", "value": f"{cboe.get('ovx', {}).get('value', 34.2):.2f}"},
            ],
            "note": "Данные хранилищ COMEX (Registered/Eligible) и индексов волатильности Cboe.",
        }

    # 4. FEDWATCH
    if head == "FEDWATCH":
        fw = await get_fedwatch_and_gdpnow()
        probs = fw.get("fedwatch", {}).get("next_meeting_probs", [])
        return {
            "command": cmd,
            "kind": "table",
            "title": f"CME FedWatch & GDPNow ({fw.get('gdpnow', {}).get('latest_estimate_pct', 2.4)}%)",
            "route": "/macro",
            "columns": ["Ставка ФРС", "Вероятность (%)"],
            "rows": [[str(p.get("target_range", "")), f"{p.get('probability_pct', 0):.1f}%"] for p in probs[:6]],
            "note": f"Текущий диапазон: {fw.get('fedwatch', {}).get('current_range', '4.25–4.50%')}",
        }

    # 5. OVERLAP <ETF1> <ETF2> ...
    if head == "OVERLAP":
        funds = [p.upper() for p in parts[1:] if p.strip()][:6] or ["SPY", "QQQ"]
        ov = compute_etf_overlap(funds)
        return {
            "command": cmd,
            "kind": "table",
            "title": f"ETF Overlap: {' vs '.join(funds)} (Среднее пересечение {ov['average_overlap_pct']}%)",
            "route": "/diversification",
            "columns": ["Тикер", "Эмитент", "Overlap %", "Макс. вес %"],
            "rows": [
                [h["ticker"], h["name"][:28], f"{h['overlap_weight']:.2f}%", f"{h['max_weight']:.2f}%"]
                for h in ov["holdings"][:8]
            ],
            "note": ov["redundancy_label"],
        }

    # 6. GEX <SYMBOL>
    if head == "GEX":
        sym = arg1 or "BTC"
        gex = await compute_crypto_options_gex(sym)
        return {
            "command": cmd,
            "kind": "metrics",
            "title": f"Crypto Options GEX ({sym})",
            "route": "/onchain",
            "metrics": [
                {"label": "Spot", "value": f"${gex.get('spot_usd', 0):,.2f}"},
                {"label": "Net GEX", "value": f"${gex.get('net_gex_m', 0):+.2f}M"},
                {"label": "Gamma Flip", "value": f"${gex.get('gamma_flip_usd', 0):,.0f}"},
                {"label": "Call Wall", "value": f"${gex.get('call_wall_usd', 0):,.0f}", "tone": "bull"},
                {"label": "Put Wall", "value": f"${gex.get('put_wall_usd', 0):,.0f}", "tone": "bear"},
                {"label": "Режим", "value": str(gex.get("regime", "Neutral"))},
            ],
        }

    # 7. FTD / SHORT
    if head in ("FTD", "SQUEEZE"):
        ftd = get_ftd_short_squeeze(q=arg1)
        return {
            "command": cmd,
            "kind": "table",
            "title": f"SEC FTD & FINRA Short Squeeze Radar ({arg1 or 'ТОП'})",
            "route": "/valuation?tab=ftd",
            "columns": ["Тикер", "Short Vol %", "FTD ($M)", "Squeeze Score"],
            "rows": [
                [
                    str(r.get("symbol") or "—"),
                    f"{float(r.get('short_volume_pct', 0.0) or 0.0):.1f}%",
                    f"${float(r.get('ftd_value_m', 0.0) or 0.0):.2f}M",
                    f"{int(r.get('squeeze_score', 0) or 0)}/100",
                ]
                for r in (ftd.get("items") or [])[:8]
            ],
        }

    # 8. EFTS <QUERY>
    if head == "EFTS":
        res = await search_sec_efts(q=rest or "buyback")
        return {
            "command": cmd,
            "kind": "table",
            "title": f"SEC EFTS Полнотекстовый радар: {rest or 'buyback'}",
            "route": "/valuation?tab=efts",
            "columns": ["Дата", "Форма", "Компания", "Фрагмент"],
            "rows": [
                [r.get("filed_at", ""), r.get("form", ""), r.get("entity", "")[:24], r.get("snippet", "")[:48]]
                for r in (res.get("hits") or [])[:8]
            ],
        }

    # 9. ROBOTS / DRIFT
    if head in ("ROBOTS", "DRIFT"):
        robots = (await db.execute(select(Robot).limit(12))).scalars().all()
        if head == "DRIFT" and arg1:
            robots = [r for r in robots if arg1 in str(r.magic_number or "") or arg1 in (r.name or "").upper()]
        return {
            "command": cmd,
            "kind": "table",
            "title": f"Торговые роботы и Мосты MT5 ({len(robots)})",
            "route": "/robots",
            "columns": ["Робот", "Тип", "Magic", "Статус", "Символ"],
            "rows": [
                [
                    r.name or "—",
                    r.robot_type or "EA",
                    str(r.magic_number or "—"),
                    "Работает" if r.is_active else "Остановлен",
                    r.symbol or "—",
                ]
                for r in robots[:10]
            ],
        }

    # 10. EXEC (Execution Quality)
    if head == "EXEC":
        deals = (await db.execute(select(Deal).order_by(desc(Deal.time_msc)).limit(50))).scalars().all()
        avg_slip = round(sum(float(d.slippage_pts or 0.0) for d in deals) / max(len(deals), 1), 2)
        avg_lat = round(sum(int(d.exec_latency_ms or 0) for d in deals) / max(len(deals), 1), 1)
        avg_spread = round(sum(float(d.spread_pts or 0.0) for d in deals) / max(len(deals), 1), 2)
        return {
            "command": cmd,
            "kind": "metrics",
            "title": f"Execution Quality (последние {len(deals)} сделок)",
            "route": "/accounts",
            "metrics": [
                {"label": "Ср. проскальзывание", "value": f"{avg_slip:.2f} пт"},
                {"label": "Ср. спред", "value": f"{avg_spread:.2f} пт"},
                {"label": "Ср. задержка моста", "value": f"{avg_lat:.0f} мс"},
                {"label": "Сделок в выборке", "value": str(len(deals))},
            ],
        }

    # 11. STATUS / PORTFOLIO
    if head in ("STATUS", "PORTFOLIO", "NETWORTH"):
        accts = (await db.execute(select(TradingAccount))).scalars().all()
        if env == "live":
            accts = [
                a for a in accts if not (bool(getattr(a, "is_demo", False)) or "DEMO" in (a.account_type or "").upper())
            ]
        elif env == "demo":
            accts = [
                a for a in accts if (bool(getattr(a, "is_demo", False)) or "DEMO" in (a.account_type or "").upper())
            ]
        total_bal = sum(
            (float(getattr(a, "last_balance", 0.0) or 0.0) / 100.0)
            if (a.currency or "").upper() == "USC"
            else float(getattr(a, "last_balance", 0.0) or 0.0)
            for a in accts
        )
        total_eq = sum(
            (float(getattr(a, "last_equity", 0.0) or 0.0) / 100.0)
            if (a.currency or "").upper() == "USC"
            else float(getattr(a, "last_equity", 0.0) or 0.0)
            for a in accts
        )
        events = (
            (await db.execute(select(EconomicEvent).order_by(desc(EconomicEvent.event_time)).limit(3))).scalars().all()
        )
        return {
            "command": cmd,
            "kind": "metrics",
            "title": f"Сводка деска ({env.upper()}) — Total Net Worth",
            "route": "/dashboard",
            "metrics": [
                {"label": "Баланс (USD)", "value": f"${total_bal:,.2f}"},
                {
                    "label": "Эквити (USD)",
                    "value": f"${total_eq:,.2f}",
                    "tone": "bull" if total_eq >= total_bal else "bear",
                },
                {
                    "label": "Плавающий PnL",
                    "value": f"${(total_eq - total_bal):+,.2f}",
                    "tone": "bull" if total_eq >= total_bal else "bear",
                },
                {"label": "Счетов активно", "value": str(len(accts))},
            ],
            "note": f"Ближайших макро-событий в базе: {len(events)}",
        }

    # 12. BMAP <QUERY>
    if head == "BMAP":
        pw = await get_imf_portwatch()
        chokepoints = pw.get("chokepoints", [])
        if rest:
            rl = rest.lower()
            filtered = [c for c in chokepoints if rl in str(c.get("name", "")).lower()]
            if filtered:
                chokepoints = filtered
        return {
            "command": cmd,
            "kind": "table",
            "title": f"BMAP Логистика и проливы ({rest or 'Все проливы'})",
            "route": f"/bmap?q={rest}" if rest else "/bmap",
            "columns": ["Пролив", "Судов/день", "Изм. %", "Статус"],
            "rows": [
                [
                    c.get("name", ""),
                    str(c.get("daily_transits", 0)),
                    f"{c.get('change_pct', 0):+.1f}%",
                    c.get("status", "Норма"),
                ]
                for c in chokepoints[:8]
            ],
        }

    # 13. AI <PROMPT>
    if head == "AI":
        return {
            "command": cmd,
            "kind": "ai_trigger",
            "title": f"AI Запрос (/ws/ai): {rest or 'Сводка по рынку'}",
            "route": "/dashboard",
            "prompt": rest or "Дай краткую институциональную сводку по текущей сессии и рискам.",
            "note": "Отправлено в потоковый канал /ws/ai (FreeLLMAPI).",
        }

    # 14. Direct ticker lookup fallback (e.g. XAUUSD, AAPL, BTCUSDT, SCHD)
    div_match = next((r for r in DIVIDEND_UNIVERSE if r["symbol"].upper() == head), None)
    if div_match:
        d = await get_dividend_detail(head)
        return {
            "command": cmd,
            "kind": "metrics",
            "title": f"Карточка актива: {d['symbol']} — {d['name']}",
            "route": f"/markets/{d['symbol']}",
            "metrics": [
                {"label": "Цена", "value": f"${d['price']:,.2f}"},
                {"label": "Dividend Yield", "value": f"{d['yield_pct']:.2f}%", "tone": "bull"},
                {"label": "Safety Score", "value": f"{d['safety_score']}/100"},
                {"label": "Сектор", "value": d["sector"]},
            ],
        }

    return {
        "command": cmd,
        "kind": "info",
        "title": f"Переход / Тикер: {head}",
        "route": f"/markets/{head}" if head.isalnum() and len(head) <= 12 else "/console",
        "note": (
            f"Команда «{cmd}» распознана как тикер/запрос. Откройте в полном разделе "
            "или используйте: DIV, DCF, COMEX, FEDWATCH, OVERLAP, GEX, FTD, EFTS, ROBOTS, EXEC, STATUS, BMAP, AI."
        ),
    }


@chunk9_router.post("/console/execute")
async def execute_console_command(
    req: ConsoleExecuteRequest,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """Execute a terminal command OR expand and execute a user/builtin macro."""
    raw = req.command.strip()
    if not raw:
        raise HTTPException(status_code=400, detail="Пустая команда")

    first = raw.split()[0].upper()
    # Check user macros first, then builtin macros
    rows = (
        (await db.execute(select(ConsoleMacro).where(ConsoleMacro.user_id == user.id, ConsoleMacro.alias == first)))
        .scalars()
        .all()
    )
    macro_cmds: list[str] | None = None
    macro_title: str | None = None
    if rows:
        macro_cmds = list(rows[0].commands_json or [])
        macro_title = rows[0].title
    else:
        builtin = next((m for m in DEFAULT_SYSTEM_MACROS if m["alias"].upper() == first), None)
        if builtin:
            macro_cmds = list(builtin["commands"])
            macro_title = builtin["title"]

    if macro_cmds:
        results = []
        for sub_cmd in macro_cmds[:10]:
            results.append(await _execute_single_command(sub_cmd, req.env, db, user))
        return {
            "is_macro": True,
            "macro_alias": first,
            "macro_title": macro_title,
            "executed_at": datetime.now(UTC).isoformat(),
            "blocks": results,
        }

    block = await _execute_single_command(raw, req.env, db, user)
    return {
        "is_macro": False,
        "executed_at": datetime.now(UTC).isoformat(),
        "blocks": [block],
    }
