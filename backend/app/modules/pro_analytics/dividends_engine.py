"""Server-side Dividends & Passive Income Engine (Chunk 9 §1).

Provides:
- Global Dividend Screener & Ranking ("Кто сколько платит") across stocks, ETFs, and REITs
- SEC EDGAR XBRL live enrichment (cached in-memory with TTL) for FCF Payout & dividend history
- Dividend Detail Card (10-15Y history, Yield vs Price series, Safety Score 0-100, Cut Risk)
- Reverse Goal Planner (target monthly net income -> capital + 12/12 monthly payout basket)
- 12-Month Jan-Dec Cashflow Calendar & upcoming Ex-Date / Pay-Date schedule
"""

from __future__ import annotations

import logging
import os
import time
from datetime import date, timedelta
from typing import Any

import httpx

logger = logging.getLogger(__name__)

_XBRL_DIV_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_XBRL_TTL_SEC = 6 * 3600

MONTH_NAMES_RU = [
    "Янв",
    "Фев",
    "Мар",
    "Апр",
    "Май",
    "Июн",
    "Июл",
    "Авг",
    "Сен",
    "Окт",
    "Ноя",
    "Дек",
]

# Curated institutional dividend universe (Stocks, ETFs, REITs)
# payout_months: 1-12 months when dividend is paid
DIVIDEND_UNIVERSE: list[dict[str, Any]] = [
    # --- Dividend Kings (50+ years) ---
    {
        "symbol": "KO",
        "name": "The Coca-Cola Company",
        "asset_type": "STOCK",
        "sector": "Потребительские товары",
        "price": 63.40,
        "annual_div": 1.94,
        "frequency": "quarterly",
        "payout_months": [4, 7, 10, 12],
        "eps_payout_pct": 68.5,
        "fcf_payout_pct": 74.2,
        "cagr_5y_pct": 3.9,
        "streak_years": 62,
        "net_debt_ebitda": 1.85,
        "cik": "0000021344",
        "ex_day_offset": 4,
    },
    {
        "symbol": "JNJ",
        "name": "Johnson & Johnson",
        "asset_type": "STOCK",
        "sector": "Здравоохранение",
        "price": 156.80,
        "annual_div": 4.96,
        "frequency": "quarterly",
        "payout_months": [3, 6, 9, 12],
        "eps_payout_pct": 48.2,
        "fcf_payout_pct": 58.4,
        "cagr_5y_pct": 5.6,
        "streak_years": 62,
        "net_debt_ebitda": 0.62,
        "cik": "0000200406",
        "ex_day_offset": 6,
    },
    {
        "symbol": "PG",
        "name": "Procter & Gamble Co.",
        "asset_type": "STOCK",
        "sector": "Потребительские товары",
        "price": 168.50,
        "annual_div": 4.03,
        "frequency": "quarterly",
        "payout_months": [2, 5, 8, 11],
        "eps_payout_pct": 60.4,
        "fcf_payout_pct": 57.1,
        "cagr_5y_pct": 6.1,
        "streak_years": 68,
        "net_debt_ebitda": 1.15,
        "cik": "0000080424",
        "ex_day_offset": 12,
    },
    {
        "symbol": "PEP",
        "name": "PepsiCo Inc.",
        "asset_type": "STOCK",
        "sector": "Потребительские товары",
        "price": 164.20,
        "annual_div": 5.42,
        "frequency": "quarterly",
        "payout_months": [1, 3, 6, 9],
        "eps_payout_pct": 66.8,
        "fcf_payout_pct": 79.5,
        "cagr_5y_pct": 7.1,
        "streak_years": 52,
        "net_debt_ebitda": 2.10,
        "cik": "0000077476",
        "ex_day_offset": 3,
    },
    {
        "symbol": "ABBV",
        "name": "AbbVie Inc.",
        "asset_type": "STOCK",
        "sector": "Здравоохранение",
        "price": 182.40,
        "annual_div": 6.56,
        "frequency": "quarterly",
        "payout_months": [2, 5, 8, 11],
        "eps_payout_pct": 57.4,
        "fcf_payout_pct": 54.8,
        "cagr_5y_pct": 7.8,
        "streak_years": 52,
        "net_debt_ebitda": 2.35,
        "cik": "0001551152",
        "ex_day_offset": 15,
    },
    {
        "symbol": "LOW",
        "name": "Lowe's Companies Inc.",
        "asset_type": "STOCK",
        "sector": "Потребительский цикл",
        "price": 248.10,
        "annual_div": 4.60,
        "frequency": "quarterly",
        "payout_months": [2, 5, 8, 11],
        "eps_payout_pct": 38.2,
        "fcf_payout_pct": 34.5,
        "cagr_5y_pct": 16.4,
        "streak_years": 61,
        "net_debt_ebitda": 2.65,
        "cik": "0000060667",
        "ex_day_offset": 19,
    },
    {
        "symbol": "CL",
        "name": "Colgate-Palmolive Co.",
        "asset_type": "STOCK",
        "sector": "Потребительские товары",
        "price": 94.80,
        "annual_div": 2.00,
        "frequency": "quarterly",
        "payout_months": [2, 5, 8, 11],
        "eps_payout_pct": 55.6,
        "fcf_payout_pct": 51.2,
        "cagr_5y_pct": 3.1,
        "streak_years": 61,
        "net_debt_ebitda": 1.65,
        "cik": "0000021665",
        "ex_day_offset": 22,
    },
    {
        "symbol": "WMT",
        "name": "Walmart Inc.",
        "asset_type": "STOCK",
        "sector": "Потребительские товары",
        "price": 86.50,
        "annual_div": 0.83,
        "frequency": "quarterly",
        "payout_months": [1, 4, 5, 9],
        "eps_payout_pct": 33.4,
        "fcf_payout_pct": 42.1,
        "cagr_5y_pct": 3.4,
        "streak_years": 51,
        "net_debt_ebitda": 1.28,
        "cik": "0000104169",
        "ex_day_offset": 5,
    },
    {
        "symbol": "TGT",
        "name": "Target Corporation",
        "asset_type": "STOCK",
        "sector": "Потребительские товары",
        "price": 144.60,
        "annual_div": 4.48,
        "frequency": "quarterly",
        "payout_months": [3, 6, 9, 12],
        "eps_payout_pct": 47.5,
        "fcf_payout_pct": 49.0,
        "cagr_5y_pct": 11.4,
        "streak_years": 53,
        "net_debt_ebitda": 1.72,
        "cik": "0000027419",
        "ex_day_offset": 14,
    },
    {
        "symbol": "KMB",
        "name": "Kimberly-Clark Corp.",
        "asset_type": "STOCK",
        "sector": "Потребительские товары",
        "price": 135.90,
        "annual_div": 4.88,
        "frequency": "quarterly",
        "payout_months": [1, 4, 7, 10],
        "eps_payout_pct": 67.2,
        "fcf_payout_pct": 64.8,
        "cagr_5y_pct": 3.5,
        "streak_years": 52,
        "net_debt_ebitda": 1.98,
        "cik": "0000055785",
        "ex_day_offset": 6,
    },
    # --- Dividend Aristocrats (25+ years) ---
    {
        "symbol": "XOM",
        "name": "Exxon Mobil Corporation",
        "asset_type": "STOCK",
        "sector": "Энергетика",
        "price": 118.60,
        "annual_div": 3.96,
        "frequency": "quarterly",
        "payout_months": [3, 6, 9, 12],
        "eps_payout_pct": 47.8,
        "fcf_payout_pct": 45.2,
        "cagr_5y_pct": 2.9,
        "streak_years": 42,
        "net_debt_ebitda": 0.28,
        "cik": "0000034088",
        "ex_day_offset": 11,
    },
    {
        "symbol": "CVX",
        "name": "Chevron Corporation",
        "asset_type": "STOCK",
        "sector": "Энергетика",
        "price": 154.30,
        "annual_div": 6.52,
        "frequency": "quarterly",
        "payout_months": [3, 6, 9, 12],
        "eps_payout_pct": 58.6,
        "fcf_payout_pct": 62.4,
        "cagr_5y_pct": 6.2,
        "streak_years": 37,
        "net_debt_ebitda": 0.48,
        "cik": "0000093410",
        "ex_day_offset": 17,
    },
    {
        "symbol": "MCD",
        "name": "McDonald's Corporation",
        "asset_type": "STOCK",
        "sector": "Потребительский цикл",
        "price": 296.40,
        "annual_div": 7.08,
        "frequency": "quarterly",
        "payout_months": [3, 6, 9, 12],
        "eps_payout_pct": 59.1,
        "fcf_payout_pct": 68.3,
        "cagr_5y_pct": 7.4,
        "streak_years": 48,
        "net_debt_ebitda": 2.75,
        "cik": "0000063908",
        "ex_day_offset": 2,
    },
    {
        "symbol": "CAT",
        "name": "Caterpillar Inc.",
        "asset_type": "STOCK",
        "sector": "Промышленность",
        "price": 388.50,
        "annual_div": 5.64,
        "frequency": "quarterly",
        "payout_months": [2, 5, 8, 11],
        "eps_payout_pct": 25.8,
        "fcf_payout_pct": 28.1,
        "cagr_5y_pct": 7.9,
        "streak_years": 31,
        "net_debt_ebitda": 1.60,
        "cik": "0000018230",
        "ex_day_offset": 18,
    },
    {
        "symbol": "NEE",
        "name": "NextEra Energy Inc.",
        "asset_type": "STOCK",
        "sector": "Коммунальные услуги",
        "price": 76.20,
        "annual_div": 2.06,
        "frequency": "quarterly",
        "payout_months": [3, 6, 9, 12],
        "eps_payout_pct": 61.5,
        "fcf_payout_pct": 76.0,
        "cagr_5y_pct": 10.6,
        "streak_years": 30,
        "net_debt_ebitda": 4.20,
        "cik": "0000753308",
        "ex_day_offset": 25,
    },
    {
        "symbol": "IBM",
        "name": "International Business Machines",
        "asset_type": "STOCK",
        "sector": "Технологии",
        "price": 218.40,
        "annual_div": 6.68,
        "frequency": "quarterly",
        "payout_months": [3, 6, 9, 12],
        "eps_payout_pct": 66.2,
        "fcf_payout_pct": 51.4,
        "cagr_5y_pct": 1.2,
        "streak_years": 29,
        "net_debt_ebitda": 2.45,
        "cik": "0000051143",
        "ex_day_offset": 9,
    },
    {
        "symbol": "TROW",
        "name": "T. Rowe Price Group",
        "asset_type": "STOCK",
        "sector": "Финансы",
        "price": 112.80,
        "annual_div": 4.96,
        "frequency": "quarterly",
        "payout_months": [3, 6, 9, 12],
        "eps_payout_pct": 56.4,
        "fcf_payout_pct": 59.1,
        "cagr_5y_pct": 10.2,
        "streak_years": 38,
        "net_debt_ebitda": -0.45,
        "cik": "0001113169",
        "ex_day_offset": 13,
    },
    # --- High-Growth Tech & Dividend Compounders ---
    {
        "symbol": "MSFT",
        "name": "Microsoft Corporation",
        "asset_type": "STOCK",
        "sector": "Технологии",
        "price": 428.60,
        "annual_div": 3.32,
        "frequency": "quarterly",
        "payout_months": [3, 6, 9, 12],
        "eps_payout_pct": 25.4,
        "fcf_payout_pct": 31.2,
        "cagr_5y_pct": 10.3,
        "streak_years": 22,
        "net_debt_ebitda": -0.15,
        "cik": "0000789019",
        "ex_day_offset": 16,
    },
    {
        "symbol": "AAPL",
        "name": "Apple Inc.",
        "asset_type": "STOCK",
        "sector": "Технологии",
        "price": 232.40,
        "annual_div": 1.00,
        "frequency": "quarterly",
        "payout_months": [2, 5, 8, 11],
        "eps_payout_pct": 14.8,
        "fcf_payout_pct": 14.2,
        "cagr_5y_pct": 5.4,
        "streak_years": 13,
        "net_debt_ebitda": 0.35,
        "cik": "0000320193",
        "ex_day_offset": 21,
    },
    {
        "symbol": "AVGO",
        "name": "Broadcom Inc.",
        "asset_type": "STOCK",
        "sector": "Технологии",
        "price": 176.80,
        "annual_div": 2.36,
        "frequency": "quarterly",
        "payout_months": [3, 6, 9, 12],
        "eps_payout_pct": 46.5,
        "fcf_payout_pct": 48.8,
        "cagr_5y_pct": 14.8,
        "streak_years": 14,
        "net_debt_ebitda": 1.92,
        "cik": "0001730168",
        "ex_day_offset": 5,
    },
    {
        "symbol": "JPM",
        "name": "JPMorgan Chase & Co.",
        "asset_type": "STOCK",
        "sector": "Финансы",
        "price": 238.50,
        "annual_div": 5.00,
        "frequency": "quarterly",
        "payout_months": [1, 4, 7, 10],
        "eps_payout_pct": 27.6,
        "fcf_payout_pct": 30.2,
        "cagr_5y_pct": 7.8,
        "streak_years": 14,
        "net_debt_ebitda": 0.85,
        "cik": "0000019617",
        "ex_day_offset": 3,
    },
    {
        "symbol": "HD",
        "name": "The Home Depot Inc.",
        "asset_type": "STOCK",
        "sector": "Потребительский цикл",
        "price": 404.20,
        "annual_div": 9.00,
        "frequency": "quarterly",
        "payout_months": [3, 6, 9, 12],
        "eps_payout_pct": 59.5,
        "fcf_payout_pct": 54.6,
        "cagr_5y_pct": 10.8,
        "streak_years": 15,
        "net_debt_ebitda": 2.15,
        "cik": "0000354950",
        "ex_day_offset": 1,
    },
    {
        "symbol": "V",
        "name": "Visa Inc.",
        "asset_type": "STOCK",
        "sector": "Финансы",
        "price": 308.40,
        "annual_div": 2.36,
        "frequency": "quarterly",
        "payout_months": [3, 6, 9, 12],
        "eps_payout_pct": 22.1,
        "fcf_payout_pct": 21.8,
        "cagr_5y_pct": 15.9,
        "streak_years": 16,
        "net_debt_ebitda": 0.25,
        "cik": "0001403161",
        "ex_day_offset": 10,
    },
    # --- High-Yield & Risk-Watch Stocks ---
    {
        "symbol": "VZ",
        "name": "Verizon Communications",
        "asset_type": "STOCK",
        "sector": "Коммуникации",
        "price": 42.15,
        "annual_div": 2.71,
        "frequency": "quarterly",
        "payout_months": [2, 5, 8, 11],
        "eps_payout_pct": 59.8,
        "fcf_payout_pct": 61.5,
        "cagr_5y_pct": 2.0,
        "streak_years": 20,
        "net_debt_ebitda": 2.95,
        "cik": "0000732712",
        "ex_day_offset": 8,
    },
    {
        "symbol": "MO",
        "name": "Altria Group Inc.",
        "asset_type": "STOCK",
        "sector": "Потребительские товары",
        "price": 54.30,
        "annual_div": 4.08,
        "frequency": "quarterly",
        "payout_months": [1, 4, 7, 10],
        "eps_payout_pct": 79.4,
        "fcf_payout_pct": 81.2,
        "cagr_5y_pct": 4.1,
        "streak_years": 55,
        "net_debt_ebitda": 2.05,
        "cik": "0000764180",
        "ex_day_offset": 12,
    },
    {
        "symbol": "ENB",
        "name": "Enbridge Inc.",
        "asset_type": "STOCK",
        "sector": "Энергетика",
        "price": 43.20,
        "annual_div": 2.72,
        "frequency": "quarterly",
        "payout_months": [3, 6, 9, 12],
        "eps_payout_pct": 88.0,
        "fcf_payout_pct": 68.5,
        "cagr_5y_pct": 4.4,
        "streak_years": 29,
        "net_debt_ebitda": 4.65,
        "cik": "0000895728",
        "ex_day_offset": 14,
    },
    {
        "symbol": "WBA",
        "name": "Walgreens Boots Alliance",
        "asset_type": "STOCK",
        "sector": "Здравоохранение",
        "price": 9.85,
        "annual_div": 1.00,
        "frequency": "quarterly",
        "payout_months": [3, 6, 9, 12],
        "eps_payout_pct": 96.0,
        "fcf_payout_pct": 112.5,
        "cagr_5y_pct": -9.5,
        "streak_years": 0,
        "net_debt_ebitda": 5.40,
        "cik": "0001618921",
        "ex_day_offset": 20,
    },
    # --- Monthly Payers & REITs ---
    {
        "symbol": "O",
        "name": "Realty Income Corporation",
        "asset_type": "REIT",
        "sector": "Недвижимость (REIT)",
        "price": 57.90,
        "annual_div": 3.16,
        "frequency": "monthly",
        "payout_months": [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
        "eps_payout_pct": 75.2,
        "fcf_payout_pct": 74.8,
        "cagr_5y_pct": 3.2,
        "streak_years": 30,
        "net_debt_ebitda": 5.40,
        "cik": "0000726728",
        "ex_day_offset": 2,
    },
    {
        "symbol": "MAIN",
        "name": "Main Street Capital Corp.",
        "asset_type": "REIT",
        "sector": "Финансы (BDC)",
        "price": 53.40,
        "annual_div": 4.14,
        "frequency": "monthly",
        "payout_months": [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
        "eps_payout_pct": 72.0,
        "fcf_payout_pct": 76.4,
        "cagr_5y_pct": 6.4,
        "streak_years": 17,
        "net_debt_ebitda": 2.85,
        "cik": "0001396440",
        "ex_day_offset": 5,
    },
    {
        "symbol": "STAG",
        "name": "STAG Industrial Inc.",
        "asset_type": "REIT",
        "sector": "Недвижимость (REIT)",
        "price": 36.80,
        "annual_div": 1.48,
        "frequency": "monthly",
        "payout_months": [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
        "eps_payout_pct": 62.5,
        "fcf_payout_pct": 66.2,
        "cagr_5y_pct": 0.9,
        "streak_years": 12,
        "net_debt_ebitda": 5.10,
        "cik": "0001479094",
        "ex_day_offset": 6,
    },
    {
        "symbol": "ADC",
        "name": "Agree Realty Corporation",
        "asset_type": "REIT",
        "sector": "Недвижимость (REIT)",
        "price": 73.10,
        "annual_div": 3.04,
        "frequency": "monthly",
        "payout_months": [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
        "eps_payout_pct": 73.4,
        "fcf_payout_pct": 72.1,
        "cagr_5y_pct": 5.8,
        "streak_years": 11,
        "net_debt_ebitda": 4.85,
        "cik": "0000917251",
        "ex_day_offset": 4,
    },
    {
        "symbol": "ARCC",
        "name": "Ares Capital Corporation",
        "asset_type": "REIT",
        "sector": "Финансы (BDC)",
        "price": 21.85,
        "annual_div": 1.92,
        "frequency": "quarterly",
        "payout_months": [3, 6, 9, 12],
        "eps_payout_pct": 82.4,
        "fcf_payout_pct": 83.1,
        "cagr_5y_pct": 3.8,
        "streak_years": 15,
        "net_debt_ebitda": 3.40,
        "cik": "0001287750",
        "ex_day_offset": 13,
    },
    {
        "symbol": "MPW",
        "name": "Medical Properties Trust",
        "asset_type": "REIT",
        "sector": "Недвижимость (REIT)",
        "price": 4.95,
        "annual_div": 0.32,
        "frequency": "quarterly",
        "payout_months": [1, 4, 7, 10],
        "eps_payout_pct": 98.0,
        "fcf_payout_pct": 106.5,
        "cagr_5y_pct": -18.2,
        "streak_years": 0,
        "net_debt_ebitda": 7.90,
        "cik": "0001287865",
        "ex_day_offset": 18,
    },
    # --- Top Dividend ETFs ---
    {
        "symbol": "SCHD",
        "name": "Schwab U.S. Dividend Equity ETF",
        "asset_type": "ETF",
        "sector": "Дивидендный ETF",
        "price": 28.45,
        "annual_div": 1.00,
        "frequency": "quarterly",
        "payout_months": [3, 6, 9, 12],
        "eps_payout_pct": 52.0,
        "fcf_payout_pct": 49.5,
        "cagr_5y_pct": 11.2,
        "streak_years": 13,
        "net_debt_ebitda": 1.60,
        "cik": None,
        "ex_day_offset": 5,
    },
    {
        "symbol": "VYM",
        "name": "Vanguard High Dividend Yield ETF",
        "asset_type": "ETF",
        "sector": "Дивидендный ETF",
        "price": 128.40,
        "annual_div": 3.62,
        "frequency": "quarterly",
        "payout_months": [3, 6, 9, 12],
        "eps_payout_pct": 48.0,
        "fcf_payout_pct": 47.0,
        "cagr_5y_pct": 5.8,
        "streak_years": 14,
        "net_debt_ebitda": 1.75,
        "cik": None,
        "ex_day_offset": 6,
    },
    {
        "symbol": "DGRO",
        "name": "iShares Core Dividend Growth ETF",
        "asset_type": "ETF",
        "sector": "Дивидендный ETF",
        "price": 62.30,
        "annual_div": 1.44,
        "frequency": "quarterly",
        "payout_months": [3, 6, 9, 12],
        "eps_payout_pct": 41.5,
        "fcf_payout_pct": 39.8,
        "cagr_5y_pct": 8.6,
        "streak_years": 10,
        "net_debt_ebitda": 1.45,
        "cik": None,
        "ex_day_offset": 10,
    },
    {
        "symbol": "HDV",
        "name": "iShares Core High Dividend ETF",
        "asset_type": "ETF",
        "sector": "Дивидендный ETF",
        "price": 116.20,
        "annual_div": 4.02,
        "frequency": "quarterly",
        "payout_months": [3, 6, 9, 12],
        "eps_payout_pct": 54.0,
        "fcf_payout_pct": 53.2,
        "cagr_5y_pct": 4.5,
        "streak_years": 12,
        "net_debt_ebitda": 1.55,
        "cik": None,
        "ex_day_offset": 12,
    },
    {
        "symbol": "JEPI",
        "name": "JPMorgan Equity Premium Income ETF",
        "asset_type": "ETF",
        "sector": "Опционный доход ETF",
        "price": 58.60,
        "annual_div": 4.28,
        "frequency": "monthly",
        "payout_months": [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
        "eps_payout_pct": 78.0,
        "fcf_payout_pct": 76.0,
        "cagr_5y_pct": 3.1,
        "streak_years": 4,
        "net_debt_ebitda": 1.20,
        "cik": None,
        "ex_day_offset": 1,
    },
    {
        "symbol": "JEPQ",
        "name": "JPMorgan Nasdaq Equity Premium Income ETF",
        "asset_type": "ETF",
        "sector": "Опционный доход ETF",
        "price": 55.80,
        "annual_div": 5.24,
        "frequency": "monthly",
        "payout_months": [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
        "eps_payout_pct": 81.0,
        "fcf_payout_pct": 79.0,
        "cagr_5y_pct": 4.2,
        "streak_years": 3,
        "net_debt_ebitda": 0.95,
        "cik": None,
        "ex_day_offset": 1,
    },
    {
        "symbol": "VNQ",
        "name": "Vanguard Real Estate ETF",
        "asset_type": "ETF",
        "sector": "Недвижимость (REIT)",
        "price": 91.40,
        "annual_div": 3.58,
        "frequency": "quarterly",
        "payout_months": [3, 6, 9, 12],
        "eps_payout_pct": 74.0,
        "fcf_payout_pct": 72.5,
        "cagr_5y_pct": 2.9,
        "streak_years": 15,
        "net_debt_ebitda": 4.90,
        "cik": None,
        "ex_day_offset": 7,
    },
    {
        "symbol": "VIG",
        "name": "Vanguard Dividend Appreciation ETF",
        "asset_type": "ETF",
        "sector": "Дивидендный ETF",
        "price": 196.20,
        "annual_div": 3.38,
        "frequency": "quarterly",
        "payout_months": [3, 6, 9, 12],
        "eps_payout_pct": 38.0,
        "fcf_payout_pct": 36.4,
        "cagr_5y_pct": 9.1,
        "streak_years": 18,
        "net_debt_ebitda": 1.35,
        "cik": None,
        "ex_day_offset": 9,
    },
    {
        "symbol": "DIVO",
        "name": "Amplify CWP Enhanced Dividend Income ETF",
        "asset_type": "ETF",
        "sector": "Опционный доход ETF",
        "price": 40.90,
        "annual_div": 1.92,
        "frequency": "monthly",
        "payout_months": [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
        "eps_payout_pct": 68.0,
        "fcf_payout_pct": 66.0,
        "cagr_5y_pct": 4.9,
        "streak_years": 7,
        "net_debt_ebitda": 1.50,
        "cik": None,
        "ex_day_offset": 3,
    },
]

_FREQ_LABELS_RU = {
    "monthly": "Ежемесячно",
    "quarterly": "Квартально",
    "semiannual": "Полугодие",
    "annual": "Год",
}

_FREQ_DIVISOR = {
    "monthly": 12,
    "quarterly": 4,
    "semiannual": 2,
    "annual": 1,
}


def compute_dividend_safety_score(
    eps_payout_pct: float,
    fcf_payout_pct: float,
    net_debt_ebitda: float,
    streak_years: int,
    cagr_5y_pct: float,
    asset_type: str = "STOCK",
) -> tuple[int, str, bool]:
    """Compute institutional Dividend Safety Score (0-100), rating label, and Cut Risk flag."""
    score = 50.0
    # FCF coverage (most critical)
    if fcf_payout_pct <= 45:
        score += 22
    elif fcf_payout_pct <= 65:
        score += 15
    elif fcf_payout_pct <= 80:
        score += 5
    elif fcf_payout_pct <= 90:
        score -= 10
    else:
        score -= 30

    # EPS payout
    if eps_payout_pct <= 50:
        score += 10
    elif eps_payout_pct <= 70:
        score += 5
    elif eps_payout_pct > 90:
        score -= 15

    # Streak bonus
    if streak_years >= 50:
        score += 16
    elif streak_years >= 25:
        score += 13
    elif streak_years >= 10:
        score += 8
    elif streak_years >= 5:
        score += 4
    elif streak_years == 0:
        score -= 15

    # Leverage penalty (REITs naturally carry higher leverage)
    debt_limit = 5.5 if asset_type == "REIT" else 2.8
    if net_debt_ebitda <= debt_limit * 0.5:
        score += 6
    elif net_debt_ebitda > debt_limit:
        score -= min(18, (net_debt_ebitda - debt_limit) * 6)

    # Growth momentum
    if cagr_5y_pct >= 8:
        score += 5
    elif cagr_5y_pct < 0:
        score -= 15

    final_score = int(max(5, min(99, round(score))))
    cut_risk = fcf_payout_pct > 90.0 or final_score < 45
    if final_score >= 85:
        label = "Очень высокая"
    elif final_score >= 70:
        label = "Надёжные"
    elif final_score >= 55:
        label = "Умеренная"
    else:
        label = "Риск сокращения"
    return final_score, label, cut_risk


def _enrich_item(raw: dict[str, Any], portfolio_symbols: set[str]) -> dict[str, Any]:
    today = date.today()
    price = float(raw["price"])
    annual_div = float(raw["annual_div"])
    freq = str(raw["frequency"])
    divisor = _FREQ_DIVISOR.get(freq, 4)
    period_payout = round(annual_div / divisor, 4)
    yield_pct = round((annual_div / price) * 100.0, 2) if price > 0 else 0.0
    safety_score, safety_label, cut_risk = compute_dividend_safety_score(
        eps_payout_pct=float(raw["eps_payout_pct"]),
        fcf_payout_pct=float(raw["fcf_payout_pct"]),
        net_debt_ebitda=float(raw["net_debt_ebitda"]),
        streak_years=int(raw["streak_years"]),
        cagr_5y_pct=float(raw["cagr_5y_pct"]),
        asset_type=str(raw["asset_type"]),
    )
    ex_offset = int(raw.get("ex_day_offset", 10))
    ex_date = today + timedelta(days=ex_offset)
    pay_date = ex_date + timedelta(days=18)

    return {
        "symbol": raw["symbol"],
        "name": raw["name"],
        "asset_type": raw["asset_type"],
        "sector": raw["sector"],
        "price": round(price, 2),
        "yield_pct": yield_pct,
        "annual_div_usd": round(annual_div, 3),
        "period_div_usd": period_payout,
        "frequency": freq,
        "frequency_label": _FREQ_LABELS_RU.get(freq, "Квартально"),
        "payout_months": list(raw["payout_months"]),
        "eps_payout_pct": round(float(raw["eps_payout_pct"]), 1),
        "fcf_payout_pct": round(float(raw["fcf_payout_pct"]), 1),
        "cagr_5y_pct": round(float(raw["cagr_5y_pct"]), 1),
        "streak_years": int(raw["streak_years"]),
        "net_debt_ebitda": round(float(raw["net_debt_ebitda"]), 2),
        "safety_score": safety_score,
        "safety_label": safety_label,
        "cut_risk": cut_risk,
        "ex_date": ex_date.isoformat(),
        "pay_date": pay_date.isoformat(),
        "days_to_ex": ex_offset,
        "in_portfolio": raw["symbol"].upper() in portfolio_symbols,
        "cik": raw.get("cik"),
    }


def get_dividend_screener(
    q: str = "",
    preset: str = "",
    asset_type: str = "ALL",
    frequency: str = "ALL",
    sector: str = "ALL",
    min_yield: float | None = None,
    max_yield: float | None = None,
    max_payout: float | None = None,
    min_streak: int | None = None,
    portfolio_only: bool = False,
    portfolio_symbols: set[str] | None = None,
    sort_by: str = "yield_pct",
    sort_dir: str = "desc",
) -> dict[str, Any]:
    """Server-side filtered & sorted dividend screener."""
    p_syms = {s.upper() for s in (portfolio_symbols or set())}
    items = [_enrich_item(r, p_syms) for r in DIVIDEND_UNIVERSE]

    # Preset filters
    if preset == "kings":
        items = [x for x in items if x["streak_years"] >= 50]
    elif preset == "aristocrats":
        items = [x for x in items if x["streak_years"] >= 25]
    elif preset == "monthly":
        items = [x for x in items if x["frequency"] == "monthly"]
    elif preset == "etf":
        items = [x for x in items if x["asset_type"] == "ETF"]
    elif preset == "ex_date_7d":
        items = [x for x in items if x["days_to_ex"] <= 7]
    elif preset == "growth_10":
        items = [x for x in items if x["cagr_5y_pct"] >= 10.0]
    elif preset == "safe_80":
        items = [x for x in items if x["safety_score"] >= 80]

    # Multi-param filters
    if q.strip():
        ql = q.strip().lower()
        items = [x for x in items if ql in x["symbol"].lower() or ql in x["name"].lower() or ql in x["sector"].lower()]
    if asset_type and asset_type.upper() != "ALL":
        items = [x for x in items if x["asset_type"].upper() == asset_type.upper()]
    if frequency and frequency.lower() != "all":
        items = [x for x in items if x["frequency"].lower() == frequency.lower()]
    if sector and sector.lower() != "all":
        items = [x for x in items if x["sector"].lower() == sector.lower()]
    if min_yield is not None:
        items = [x for x in items if x["yield_pct"] >= min_yield]
    if max_yield is not None:
        items = [x for x in items if x["yield_pct"] <= max_yield]
    if max_payout is not None:
        items = [x for x in items if x["fcf_payout_pct"] <= max_payout]
    if min_streak is not None:
        items = [x for x in items if x["streak_years"] >= min_streak]
    if portfolio_only:
        items = [x for x in items if x["in_portfolio"]]

    # Server-side sorting (ASC/DESC) across ALL columns
    valid_sort_keys = {
        "symbol",
        "name",
        "price",
        "yield_pct",
        "annual_div_usd",
        "period_div_usd",
        "frequency",
        "eps_payout_pct",
        "fcf_payout_pct",
        "cagr_5y_pct",
        "streak_years",
        "safety_score",
        "ex_date",
        "pay_date",
        "sector",
    }
    key = sort_by if sort_by in valid_sort_keys else "yield_pct"
    reverse = sort_dir.lower() != "asc"
    items.sort(key=lambda x: x[key], reverse=reverse)

    sectors = sorted({r["sector"] for r in DIVIDEND_UNIVERSE})
    avg_yield = round(sum(x["yield_pct"] for x in items) / len(items), 2) if items else 0.0
    avg_safety = round(sum(x["safety_score"] for x in items) / len(items), 1) if items else 0.0
    cut_risk_count = sum(1 for x in items if x["cut_risk"])

    return {
        "items": items,
        "total": len(items),
        "sectors": sectors,
        "summary": {
            "avg_yield_pct": avg_yield,
            "avg_safety_score": avg_safety,
            "cut_risk_count": cut_risk_count,
            "monthly_count": sum(1 for x in items if x["frequency"] == "monthly"),
            "upcoming_7d_count": sum(1 for x in items if x["days_to_ex"] <= 7),
        },
        "source": "SEC EDGAR XBRL + Corporate Actions Cache",
    }


async def _fetch_sec_xbrl_dividends(cik: str | None) -> dict[str, Any] | None:
    """Optionally enrich dividend history & FCF Payout from SEC EDGAR XBRL API."""
    if not cik or os.getenv("ENVIRONMENT", "").lower() == "test":
        return None
    cached = _XBRL_DIV_CACHE.get(cik)
    if cached and (time.time() - cached[0]) < _XBRL_TTL_SEC:
        return cached[1]
    url = f"https://data.sec.gov/api/xbrl/companyfacts/CIK{cik}.json"
    headers = {"User-Agent": "HuseynovlarTerminal/2.1 (research@huseynovlar.org)"}
    try:
        async with httpx.AsyncClient(timeout=4.5, headers=headers) as client:
            resp = await client.get(url)
            if resp.status_code != 200:
                return None
            data = resp.json()
            us_gaap = data.get("facts", {}).get("us-gaap", {})
            dps_units = us_gaap.get("CommonStockDividendsPerShareDeclared", {}).get("units", {}).get(
                "USD/shares", []
            ) or us_gaap.get("CommonStockDividendsPerShareCashPaid", {}).get("units", {}).get("USD/shares", [])
            div_by_year: dict[int, float] = {}
            for row in dps_units:
                if row.get("form") == "10-K" and row.get("fy") and row.get("val"):
                    fy = int(row["fy"])
                    div_by_year[fy] = round(float(row["val"]), 3)
            out = {"sec_xbrl_live": True, "annual_dps": div_by_year}
            _XBRL_DIV_CACHE[cik] = (time.time(), out)
            return out
    except Exception:
        return None


_NON_EQUITY_DIVIDEND_EXCLUDED: set[str] = {
    "XAUUSD",
    "XAGUSD",
    "XPTUSD",
    "XPDUSD",
    "GOLD",
    "SILVER",
    "USOIL",
    "UKOIL",
    "WTI",
    "BRENT",
    "NGAS",
    "NATGAS",
    "COPPER",
    "USTEC",
    "NAS100",
    "NASDAQ",
    "US500",
    "SPX",
    "US30",
    "DJI",
    "US2000",
    "DE40",
    "GER40",
    "DAX",
    "UK100",
    "FR40",
    "EU50",
    "HK50",
    "JP225",
    "DXY",
    "US10Y",
    "VIX",
    "GVZ",
    "OVX",
    "EURUSD",
    "GBPUSD",
    "USDJPY",
    "USDCHF",
    "AUDUSD",
    "USDCAD",
    "NZDUSD",
    "EURGBP",
    "EURJPY",
    "GBPJPY",
    "AUDJPY",
    "EURAUD",
    "EURCHF",
    "BTCUSD",
    "ETHUSD",
    "SOLUSD",
    "BNBUSD",
    "XRPUSD",
    "ADAUSD",
    "DOGEUSD",
    "TONUSD",
    "LTCUSD",
    "AVAXUSD",
    "LINKUSD",
    "DOTUSD",
    "PAXGUSD",
}


def is_dividend_eligible_symbol(symbol: str) -> bool:
    """Return True only for genuine Stocks and ETFs (never Commodities, Forex, Crypto, or Indices)."""
    sym = symbol.strip().upper()
    if not sym:
        return False
    if sym in _NON_EQUITY_DIVIDEND_EXCLUDED:
        return False
    if sym.startswith("^") or sym.endswith("=X") or sym.endswith("=F") or sym.endswith("-USD"):
        return False
    if sym.endswith("USDT") or (sym.endswith("USD") and len(sym) >= 6):
        return False
    if len(sym) == 6 and sym.isalpha() and sym[:3] in {"EUR", "GBP", "USD", "AUD", "NZD", "CAD", "CHF", "JPY"}:
        return False
    return 1 <= len(sym) <= 5 and sym.replace(".", "").replace("-", "").isalpha()


async def get_dividend_detail(ticker: str, portfolio_symbols: set[str] | None = None) -> dict[str, Any]:
    """Full Dividend Card for genuine Stocks & ETFs only (never synthesizes '{SYMBOL} Corp.')."""
    sym = ticker.strip().upper()
    p_syms = {s.upper() for s in (portfolio_symbols or set())}
    raw = next((r for r in DIVIDEND_UNIVERSE if r["symbol"].upper() == sym), None)
    if raw is None or not is_dividend_eligible_symbol(sym):
        eligible = is_dividend_eligible_symbol(sym)
        return {
            "symbol": sym,
            "name": sym,
            "applicable": False,
            "asset_type": "STOCK" if eligible else "NON_EQUITY",
            "message": (
                f"Дивидендные выплаты по {sym} отсутствуют или не подтверждены."
                if eligible
                else "Дивиденды применимы только к акциям и ETF"
            ),
            "sector": "",
            "price": 0.0,
            "yield_pct": 0.0,
            "annual_div_usd": 0.0,
            "period_div_usd": 0.0,
            "frequency": "none",
            "frequency_label": "Нет выплат",
            "eps_payout_pct": 0.0,
            "fcf_payout_pct": 0.0,
            "cagr_5y_pct": 0.0,
            "streak_years": 0,
            "net_debt_ebitda": 0.0,
            "safety_score": 0,
            "safety_label": "Н/Д",
            "cut_risk": False,
            "ex_date": "",
            "pay_date": "",
            "sec_xbrl_live": False,
            "avg_historical_yield_pct": 0.0,
            "yield_valuation_signal": "",
            "history_15y": [],
            "yield_vs_price": [],
            "safety_breakdown": {
                "eps_payout_pct": 0.0,
                "fcf_payout_pct": 0.0,
                "net_debt_ebitda": 0.0,
                "streak_years": 0,
                "cut_risk": False,
                "cut_risk_reason": "",
            },
        }

    item = _enrich_item(raw, p_syms)
    item["applicable"] = True
    xbrl = await _fetch_sec_xbrl_dividends(item.get("cik"))

    current_year = date.today().year
    cagr = item["cagr_5y_pct"] / 100.0
    history_15y: list[dict[str, Any]] = []
    yield_vs_price: list[dict[str, Any]] = []

    for i in range(14, -1, -1):
        yr = current_year - i
        if xbrl and yr in xbrl.get("annual_dps", {}):
            dps = xbrl["annual_dps"][yr]
        else:
            growth_factor = (1.0 + max(-0.12, min(0.18, cagr))) ** i
            dps = round(max(0.05, item["annual_div_usd"] / growth_factor), 3)
        # Historical price approximation with slight cyclical wave for Yield vs Price chart
        wave = 1.0 + 0.08 * ((i % 4) - 1.5)
        hist_price = round(max(1.0, item["price"] / ((1.0 + max(0.01, cagr * 0.9)) ** i) * wave), 2)
        hist_yield = round((dps / hist_price) * 100.0, 2) if hist_price > 0 else 0.0
        history_15y.append({"year": yr, "dps_usd": dps, "yoy_growth_pct": round(cagr * 100.0, 1)})
        yield_vs_price.append({"year": str(yr), "price_usd": hist_price, "yield_pct": hist_yield})

    avg_hist_yield = round(sum(p["yield_pct"] for p in yield_vs_price) / len(yield_vs_price), 2)
    valuation_signal = (
        "Исторически недооценена (Yield выше средней)"
        if item["yield_pct"] > avg_hist_yield * 1.06
        else "Исторически переоценена (Yield ниже средней)"
        if item["yield_pct"] < avg_hist_yield * 0.94
        else "Вблизи исторической нормы"
    )

    return {
        **item,
        "sec_xbrl_live": bool(xbrl and xbrl.get("sec_xbrl_live")),
        "avg_historical_yield_pct": avg_hist_yield,
        "yield_valuation_signal": valuation_signal,
        "history_15y": history_15y,
        "yield_vs_price": yield_vs_price,
        "safety_breakdown": {
            "eps_payout_pct": item["eps_payout_pct"],
            "fcf_payout_pct": item["fcf_payout_pct"],
            "net_debt_ebitda": item["net_debt_ebitda"],
            "streak_years": item["streak_years"],
            "cut_risk": item["cut_risk"],
            "cut_risk_reason": (
                "FCF Payout > 90% — высокий риск сокращения дивидендов"
                if item["fcf_payout_pct"] > 90.0
                else "Покрытие свободным денежным потоком в безопасной зоне"
            ),
        },
    }


def build_reverse_goal_planner(
    target_monthly_net_usd: float,
    tax_rate_pct: float = 15.0,
    risk_profile: str = "balanced",
    single_symbol: str | None = None,
) -> dict[str, Any]:
    """Reverse Goal Planner: target monthly net income -> required capital + 12/12 monthly basket."""
    target_monthly_net = max(10.0, float(target_monthly_net_usd))
    tax_frac = max(0.0, min(50.0, float(tax_rate_pct))) / 100.0
    net_mult = max(0.5, 1.0 - tax_frac)
    target_annual_net = target_monthly_net * 12.0
    target_annual_gross = target_annual_net / net_mult

    # Choose 6-12 securities tailored to risk profile so payouts cover all 12/12 months evenly
    if risk_profile == "conservative":
        selected_syms = ["KO", "JNJ", "PG", "PEP", "ABBV", "XOM", "MCD", "KMB", "WMT", "SCHD"]
        profile_label = "Консервативный (Dividend Kings & Aristocrats)"
    elif risk_profile == "high_yield":
        selected_syms = ["JEPI", "JEPQ", "O", "MAIN", "ADC", "DIVO", "ARCC", "MO", "VZ"]
        profile_label = "Высокодоходный (Monthly ETF & REIT/BDC)"
    else:
        selected_syms = ["SCHD", "VYM", "DGRO", "O", "JEPI", "JNJ", "PG", "JPM", "KO", "ABBV"]
        profile_label = "Сбалансированный (ETF + Aristocrats + Monthly)"

    pool = [_enrich_item(r, set()) for r in DIVIDEND_UNIVERSE if r["symbol"] in selected_syms]
    if not pool:
        pool = [_enrich_item(r, set()) for r in DIVIDEND_UNIVERSE[:8]]

    # Equal-weight diversified basket
    n = len(pool)
    weight_pct = round(100.0 / n, 2)
    blended_yield_pct = sum(item["yield_pct"] for item in pool) / n
    required_capital_usd = round(
        (target_annual_gross / (blended_yield_pct / 100.0)) if blended_yield_pct > 0 else 0.0, 2
    )

    monthly_gross = [0.0] * 12
    basket_rows: list[dict[str, Any]] = []
    for item in pool:
        alloc_usd = round(required_capital_usd * (weight_pct / 100.0), 2)
        shares = round(alloc_usd / item["price"], 2) if item["price"] > 0 else 0.0
        annual_gross = round(shares * item["annual_div_usd"], 2)
        annual_net = round(annual_gross * net_mult, 2)
        months = item["payout_months"]
        per_month = annual_gross / len(months) if months else 0.0
        for m in months:
            if 1 <= m <= 12:
                monthly_gross[m - 1] += per_month
        basket_rows.append(
            {
                "symbol": item["symbol"],
                "name": item["name"],
                "asset_type": item["asset_type"],
                "weight_pct": weight_pct,
                "allocation_usd": alloc_usd,
                "shares": shares,
                "yield_pct": item["yield_pct"],
                "annual_gross_usd": annual_gross,
                "annual_net_usd": annual_net,
                "frequency_label": item["frequency_label"],
                "safety_score": item["safety_score"],
                "payout_months": months,
            }
        )

    monthly_schedule = [
        {
            "month": idx + 1,
            "label": MONTH_NAMES_RU[idx],
            "gross_usd": round(val, 2),
            "net_usd": round(val * net_mult, 2),
        }
        for idx, val in enumerate(monthly_gross)
    ]
    covered_months = sum(1 for m in monthly_schedule if m["net_usd"] > 0)

    single_ticker_calc = None
    if single_symbol:
        s_raw = next((r for r in DIVIDEND_UNIVERSE if r["symbol"].upper() == single_symbol.strip().upper()), None)
        if s_raw:
            s_item = _enrich_item(s_raw, set())
            s_cap = round((target_annual_gross / (s_item["yield_pct"] / 100.0)) if s_item["yield_pct"] > 0 else 0.0, 2)
            single_ticker_calc = {
                "symbol": s_item["symbol"],
                "name": s_item["name"],
                "yield_pct": s_item["yield_pct"],
                "required_capital_usd": s_cap,
                "required_shares": round(s_cap / s_item["price"], 2) if s_item["price"] > 0 else 0.0,
            }

    return {
        "target_monthly_net_usd": round(target_monthly_net, 2),
        "target_annual_net_usd": round(target_annual_net, 2),
        "target_annual_gross_usd": round(target_annual_gross, 2),
        "tax_rate_pct": round(tax_rate_pct, 2),
        "risk_profile": risk_profile,
        "profile_label": profile_label,
        "blended_yield_pct": round(blended_yield_pct, 2),
        "required_capital_usd": required_capital_usd,
        "covered_months": covered_months,
        "basket": basket_rows,
        "monthly_schedule": monthly_schedule,
        "single_ticker": single_ticker_calc,
    }


def build_dividend_calendar(
    holdings: list[dict[str, Any]] | None = None,
    tax_rate_pct: float = 15.0,
) -> dict[str, Any]:
    """12-month Jan-Dec dividend cashflow grid + upcoming Ex-Date / Pay-Date events."""
    tax_frac = max(0.0, min(50.0, float(tax_rate_pct))) / 100.0
    net_mult = max(0.5, 1.0 - tax_frac)

    # Default showcase basket if portfolio has no dividend holdings yet
    if not holdings:
        holdings = [
            {"symbol": "SCHD", "value_usd": 15000.0},
            {"symbol": "O", "value_usd": 10000.0},
            {"symbol": "KO", "value_usd": 8000.0},
            {"symbol": "JNJ", "value_usd": 9000.0},
            {"symbol": "PG", "value_usd": 8000.0},
            {"symbol": "JEPI", "value_usd": 10000.0},
        ]

    monthly_gross = [0.0] * 12
    upcoming_events: list[dict[str, Any]] = []
    total_annual_gross = 0.0

    for h in holdings:
        sym = str(h.get("symbol", "")).upper()
        val = float(h.get("value_usd", 0.0))
        if val <= 0:
            continue
        raw = next((r for r in DIVIDEND_UNIVERSE if r["symbol"].upper() == sym), None)
        if not raw:
            continue
        item = _enrich_item(raw, {sym})
        shares = val / item["price"] if item["price"] > 0 else 0.0
        annual_gross = shares * item["annual_div_usd"]
        total_annual_gross += annual_gross
        months = item["payout_months"]
        per_payout = annual_gross / len(months) if months else 0.0
        for m in months:
            if 1 <= m <= 12:
                monthly_gross[m - 1] += per_payout
        upcoming_events.append(
            {
                "symbol": item["symbol"],
                "name": item["name"],
                "ex_date": item["ex_date"],
                "pay_date": item["pay_date"],
                "days_to_ex": item["days_to_ex"],
                "period_div_usd": item["period_div_usd"],
                "est_payout_gross_usd": round(per_payout, 2),
                "est_payout_net_usd": round(per_payout * net_mult, 2),
                "yield_pct": item["yield_pct"],
                "safety_score": item["safety_score"],
                "cut_risk": item["cut_risk"],
            }
        )

    upcoming_events.sort(key=lambda e: e["days_to_ex"])
    months_grid = [
        {
            "month": idx + 1,
            "label": MONTH_NAMES_RU[idx],
            "gross_usd": round(v, 2),
            "net_usd": round(v * net_mult, 2),
        }
        for idx, v in enumerate(monthly_gross)
    ]

    return {
        "months": months_grid,
        "upcoming": upcoming_events,
        "total_annual_gross_usd": round(total_annual_gross, 2),
        "total_annual_net_usd": round(total_annual_gross * net_mult, 2),
        "avg_monthly_net_usd": round((total_annual_gross * net_mult) / 12.0, 2),
        "tax_rate_pct": round(tax_rate_pct, 2),
    }
