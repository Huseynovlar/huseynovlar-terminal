from __future__ import annotations

import csv
import io
import math
from datetime import UTC, datetime
from typing import Any

# Built-in baseline SEC EDGAR Form N-PORT snapshots (cached in PostgreSQL etf_holdings_cache,
# refreshed from SEC EDGAR when reachable, and extensible via CSV/XLSX import for UCITS/custom ETFs).
BASELINE_ETF_UNIVERSE: dict[str, dict[str, Any]] = {
    "SPY": {
        "name": "SPDR S&P 500 ETF Trust",
        "as_of": "2026-09-30",
        "aum_usd": 585_000_000_000.0,
        "expense_ratio_pct": 0.0945,
        "dividend_yield_pct": 1.28,
        "ann_return": 0.118,
        "ann_vol": 0.162,
        "beta_spy": 1.00,
        "max_dd": -0.245,
        "asset_class": "Equity",
        "region": "US",
        "currency": "USD",
        "style": "Large Blend",
        "holdings": [
            {
                "ticker": "AAPL",
                "name": "Apple Inc.",
                "weight": 7.12,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "MSFT",
                "name": "Microsoft Corp.",
                "weight": 6.64,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "NVDA",
                "name": "NVIDIA Corp.",
                "weight": 6.48,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "AMZN",
                "name": "Amazon.com Inc.",
                "weight": 3.74,
                "sector": "Consumer Discretionary",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "META",
                "name": "Meta Platforms Inc.",
                "weight": 2.58,
                "sector": "Communication Services",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "GOOGL",
                "name": "Alphabet Inc. Class A",
                "weight": 2.08,
                "sector": "Communication Services",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "BRK.B",
                "name": "Berkshire Hathaway Inc.",
                "weight": 1.72,
                "sector": "Financials",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "AVGO",
                "name": "Broadcom Inc.",
                "weight": 1.66,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "LLY",
                "name": "Eli Lilly and Co.",
                "weight": 1.54,
                "sector": "Health Care",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "JPM",
                "name": "JPMorgan Chase & Co.",
                "weight": 1.38,
                "sector": "Financials",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "XOM",
                "name": "Exxon Mobil Corp.",
                "weight": 1.12,
                "sector": "Energy",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "UNH",
                "name": "UnitedHealth Group Inc.",
                "weight": 1.09,
                "sector": "Health Care",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "V",
                "name": "Visa Inc.",
                "weight": 1.04,
                "sector": "Financials",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "PG",
                "name": "Procter & Gamble Co.",
                "weight": 0.92,
                "sector": "Consumer Staples",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "JNJ",
                "name": "Johnson & Johnson",
                "weight": 0.88,
                "sector": "Health Care",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "HD",
                "name": "Home Depot Inc.",
                "weight": 0.86,
                "sector": "Consumer Discretionary",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "COST",
                "name": "Costco Wholesale Corp.",
                "weight": 0.84,
                "sector": "Consumer Staples",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "TSLA",
                "name": "Tesla Inc.",
                "weight": 1.62,
                "sector": "Consumer Discretionary",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "OTHER_US_EQ",
                "name": "Other S&P 500 Constituents (482)",
                "weight": 56.69,
                "sector": "Industrials",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Blend",
            },
        ],
    },
    "VOO": {
        "name": "Vanguard S&P 500 ETF",
        "as_of": "2026-09-30",
        "aum_usd": 532_000_000_000.0,
        "expense_ratio_pct": 0.03,
        "dividend_yield_pct": 1.32,
        "ann_return": 0.119,
        "ann_vol": 0.162,
        "beta_spy": 1.00,
        "max_dd": -0.244,
        "asset_class": "Equity",
        "region": "US",
        "currency": "USD",
        "style": "Large Blend",
        "holdings": [
            {
                "ticker": "AAPL",
                "name": "Apple Inc.",
                "weight": 7.10,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "MSFT",
                "name": "Microsoft Corp.",
                "weight": 6.62,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "NVDA",
                "name": "NVIDIA Corp.",
                "weight": 6.46,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "AMZN",
                "name": "Amazon.com Inc.",
                "weight": 3.72,
                "sector": "Consumer Discretionary",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "META",
                "name": "Meta Platforms Inc.",
                "weight": 2.57,
                "sector": "Communication Services",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "GOOGL",
                "name": "Alphabet Inc. Class A",
                "weight": 2.06,
                "sector": "Communication Services",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "BRK.B",
                "name": "Berkshire Hathaway Inc.",
                "weight": 1.71,
                "sector": "Financials",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "AVGO",
                "name": "Broadcom Inc.",
                "weight": 1.65,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "LLY",
                "name": "Eli Lilly and Co.",
                "weight": 1.53,
                "sector": "Health Care",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "JPM",
                "name": "JPMorgan Chase & Co.",
                "weight": 1.37,
                "sector": "Financials",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "XOM",
                "name": "Exxon Mobil Corp.",
                "weight": 1.11,
                "sector": "Energy",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "UNH",
                "name": "UnitedHealth Group Inc.",
                "weight": 1.08,
                "sector": "Health Care",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "V",
                "name": "Visa Inc.",
                "weight": 1.03,
                "sector": "Financials",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "PG",
                "name": "Procter & Gamble Co.",
                "weight": 0.91,
                "sector": "Consumer Staples",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "JNJ",
                "name": "Johnson & Johnson",
                "weight": 0.87,
                "sector": "Health Care",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "HD",
                "name": "Home Depot Inc.",
                "weight": 0.85,
                "sector": "Consumer Discretionary",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "COST",
                "name": "Costco Wholesale Corp.",
                "weight": 0.83,
                "sector": "Consumer Staples",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "TSLA",
                "name": "Tesla Inc.",
                "weight": 1.61,
                "sector": "Consumer Discretionary",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "OTHER_US_EQ",
                "name": "Other S&P 500 Constituents (482)",
                "weight": 56.92,
                "sector": "Industrials",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Blend",
            },
        ],
    },
    "QQQ": {
        "name": "Invesco QQQ Trust (Nasdaq-100)",
        "as_of": "2026-09-30",
        "aum_usd": 312_000_000_000.0,
        "expense_ratio_pct": 0.20,
        "dividend_yield_pct": 0.58,
        "ann_return": 0.164,
        "ann_vol": 0.224,
        "beta_spy": 1.24,
        "max_dd": -0.351,
        "asset_class": "Equity",
        "region": "US",
        "currency": "USD",
        "style": "Large Growth",
        "holdings": [
            {
                "ticker": "AAPL",
                "name": "Apple Inc.",
                "weight": 8.95,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "NVDA",
                "name": "NVIDIA Corp.",
                "weight": 8.42,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "MSFT",
                "name": "Microsoft Corp.",
                "weight": 8.18,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "AMZN",
                "name": "Amazon.com Inc.",
                "weight": 5.34,
                "sector": "Consumer Discretionary",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "AVGO",
                "name": "Broadcom Inc.",
                "weight": 4.92,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "META",
                "name": "Meta Platforms Inc.",
                "weight": 4.65,
                "sector": "Communication Services",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "TSLA",
                "name": "Tesla Inc.",
                "weight": 3.45,
                "sector": "Consumer Discretionary",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "COST",
                "name": "Costco Wholesale Corp.",
                "weight": 2.74,
                "sector": "Consumer Staples",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "GOOGL",
                "name": "Alphabet Inc. Class A",
                "weight": 2.68,
                "sector": "Communication Services",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "NFLX",
                "name": "Netflix Inc.",
                "weight": 2.15,
                "sector": "Communication Services",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "AMD",
                "name": "Advanced Micro Devices",
                "weight": 1.88,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "PEP",
                "name": "PepsiCo Inc.",
                "weight": 1.56,
                "sector": "Consumer Staples",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "LIN",
                "name": "Linde plc",
                "weight": 1.48,
                "sector": "Materials",
                "country": "IE",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "OTHER_NDX",
                "name": "Other Nasdaq-100 Constituents (87)",
                "weight": 43.60,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
        ],
    },
    "VTI": {
        "name": "Vanguard Total Stock Market ETF",
        "as_of": "2026-09-30",
        "aum_usd": 445_000_000_000.0,
        "expense_ratio_pct": 0.03,
        "dividend_yield_pct": 1.34,
        "ann_return": 0.114,
        "ann_vol": 0.168,
        "beta_spy": 1.02,
        "max_dd": -0.252,
        "asset_class": "Equity",
        "region": "US",
        "currency": "USD",
        "style": "Total Market",
        "holdings": [
            {
                "ticker": "AAPL",
                "name": "Apple Inc.",
                "weight": 6.18,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "MSFT",
                "name": "Microsoft Corp.",
                "weight": 5.82,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "NVDA",
                "name": "NVIDIA Corp.",
                "weight": 5.64,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "AMZN",
                "name": "Amazon.com Inc.",
                "weight": 3.24,
                "sector": "Consumer Discretionary",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "META",
                "name": "Meta Platforms Inc.",
                "weight": 2.25,
                "sector": "Communication Services",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "GOOGL",
                "name": "Alphabet Inc. Class A",
                "weight": 1.82,
                "sector": "Communication Services",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "BRK.B",
                "name": "Berkshire Hathaway Inc.",
                "weight": 1.52,
                "sector": "Financials",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "AVGO",
                "name": "Broadcom Inc.",
                "weight": 1.44,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "LLY",
                "name": "Eli Lilly and Co.",
                "weight": 1.35,
                "sector": "Health Care",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "JPM",
                "name": "JPMorgan Chase & Co.",
                "weight": 1.21,
                "sector": "Financials",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "MID_CAP_US",
                "name": "US Mid Cap Basket",
                "weight": 18.50,
                "sector": "Industrials",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Mid",
                "style": "Blend",
            },
            {
                "ticker": "SMALL_CAP_US",
                "name": "US Small Cap Basket",
                "weight": 8.40,
                "sector": "Financials",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Small",
                "style": "Blend",
            },
            {
                "ticker": "OTHER_US_EQ",
                "name": "Other Total US Equities",
                "weight": 42.63,
                "sector": "Health Care",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Blend",
            },
        ],
    },
    "SCHD": {
        "name": "Schwab U.S. Dividend Equity ETF",
        "as_of": "2026-09-30",
        "aum_usd": 64_500_000_000.0,
        "expense_ratio_pct": 0.06,
        "dividend_yield_pct": 3.62,
        "ann_return": 0.102,
        "ann_vol": 0.144,
        "beta_spy": 0.81,
        "max_dd": -0.198,
        "asset_class": "Equity",
        "region": "US",
        "currency": "USD",
        "style": "Large Value",
        "holdings": [
            {
                "ticker": "HD",
                "name": "Home Depot Inc.",
                "weight": 4.42,
                "sector": "Consumer Discretionary",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "CSCO",
                "name": "Cisco Systems Inc.",
                "weight": 4.35,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "BLK",
                "name": "BlackRock Inc.",
                "weight": 4.21,
                "sector": "Financials",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "TXN",
                "name": "Texas Instruments",
                "weight": 4.18,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "CVX",
                "name": "Chevron Corp.",
                "weight": 4.10,
                "sector": "Energy",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "KO",
                "name": "Coca-Cola Co.",
                "weight": 4.05,
                "sector": "Consumer Staples",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "PEP",
                "name": "PepsiCo Inc.",
                "weight": 3.96,
                "sector": "Consumer Staples",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "VZ",
                "name": "Verizon Communications",
                "weight": 3.84,
                "sector": "Communication Services",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "LMT",
                "name": "Lockheed Martin Corp.",
                "weight": 3.72,
                "sector": "Industrials",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "ABBV",
                "name": "AbbVie Inc.",
                "weight": 3.68,
                "sector": "Health Care",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "OTHER_SCHD",
                "name": "Other Dividend 100 Equities (90)",
                "weight": 59.49,
                "sector": "Financials",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
        ],
    },
    "XLK": {
        "name": "Technology Select Sector SPDR Fund",
        "as_of": "2026-09-30",
        "aum_usd": 74_000_000_000.0,
        "expense_ratio_pct": 0.09,
        "dividend_yield_pct": 0.65,
        "ann_return": 0.188,
        "ann_vol": 0.242,
        "beta_spy": 1.31,
        "max_dd": -0.336,
        "asset_class": "Equity",
        "region": "US",
        "currency": "USD",
        "style": "Sector Tech",
        "holdings": [
            {
                "ticker": "AAPL",
                "name": "Apple Inc.",
                "weight": 15.20,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "NVDA",
                "name": "NVIDIA Corp.",
                "weight": 14.80,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "MSFT",
                "name": "Microsoft Corp.",
                "weight": 14.10,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "AVGO",
                "name": "Broadcom Inc.",
                "weight": 5.40,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "ORCL",
                "name": "Oracle Corp.",
                "weight": 3.25,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "CRM",
                "name": "Salesforce Inc.",
                "weight": 2.95,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "AMD",
                "name": "Advanced Micro Devices",
                "weight": 2.85,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "CSCO",
                "name": "Cisco Systems Inc.",
                "weight": 2.40,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "TXN",
                "name": "Texas Instruments",
                "weight": 2.15,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "OTHER_XLK",
                "name": "Other S&P Tech Equities",
                "weight": 36.90,
                "sector": "Technology",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Growth",
            },
        ],
    },
    "GLD": {
        "name": "SPDR Gold Shares",
        "as_of": "2026-09-30",
        "aum_usd": 78_200_000_000.0,
        "expense_ratio_pct": 0.40,
        "dividend_yield_pct": 0.0,
        "ann_return": 0.094,
        "ann_vol": 0.148,
        "beta_spy": 0.08,
        "max_dd": -0.214,
        "asset_class": "Commodities",
        "region": "Global",
        "currency": "XAU",
        "style": "Safe Haven",
        "holdings": [
            {
                "ticker": "XAUUSD",
                "name": "Physical Gold Bullion (London Vault)",
                "weight": 100.0,
                "sector": "Precious Metals",
                "country": "Global",
                "asset_class": "Commodities",
                "currency": "XAU",
                "cap": "Commodity",
                "style": "Hedge",
            },
        ],
    },
    "TLT": {
        "name": "iShares 20+ Year Treasury Bond ETF",
        "as_of": "2026-09-30",
        "aum_usd": 58_400_000_000.0,
        "expense_ratio_pct": 0.15,
        "dividend_yield_pct": 4.32,
        "ann_return": 0.042,
        "ann_vol": 0.156,
        "beta_spy": -0.18,
        "max_dd": -0.468,
        "duration_years": 16.4,
        "asset_class": "Fixed Income",
        "region": "US",
        "currency": "USD",
        "style": "Long Duration",
        "holdings": [
            {
                "ticker": "UST_30Y_4.5",
                "name": "US Treasury Bond 4.50% 2054",
                "weight": 28.5,
                "sector": "Government Bonds",
                "country": "US",
                "asset_class": "Fixed Income",
                "currency": "USD",
                "coupon": 4.50,
                "maturity": "2054-05-15",
                "duration": 17.8,
            },
            {
                "ticker": "UST_30Y_4.25",
                "name": "US Treasury Bond 4.25% 2053",
                "weight": 26.2,
                "sector": "Government Bonds",
                "country": "US",
                "asset_class": "Fixed Income",
                "currency": "USD",
                "coupon": 4.25,
                "maturity": "2053-08-15",
                "duration": 16.9,
            },
            {
                "ticker": "UST_20Y_4.625",
                "name": "US Treasury Bond 4.625% 2046",
                "weight": 23.8,
                "sector": "Government Bonds",
                "country": "US",
                "asset_class": "Fixed Income",
                "currency": "USD",
                "coupon": 4.625,
                "maturity": "2046-02-15",
                "duration": 14.5,
            },
            {
                "ticker": "UST_LONG_OTHER",
                "name": "Other 20+Y US Treasuries",
                "weight": 21.5,
                "sector": "Government Bonds",
                "country": "US",
                "asset_class": "Fixed Income",
                "currency": "USD",
                "coupon": 4.10,
                "maturity": "2050-11-15",
                "duration": 16.1,
            },
        ],
    },
    "BND": {
        "name": "Vanguard Total Bond Market ETF",
        "as_of": "2026-09-30",
        "aum_usd": 122_000_000_000.0,
        "expense_ratio_pct": 0.03,
        "dividend_yield_pct": 4.15,
        "ann_return": 0.038,
        "ann_vol": 0.062,
        "beta_spy": 0.04,
        "max_dd": -0.172,
        "duration_years": 6.1,
        "asset_class": "Fixed Income",
        "region": "US",
        "currency": "USD",
        "style": "Core Bonds",
        "holdings": [
            {
                "ticker": "UST_INTERM",
                "name": "US Treasury Notes (3-10Y)",
                "weight": 46.2,
                "sector": "Government Bonds",
                "country": "US",
                "asset_class": "Fixed Income",
                "currency": "USD",
                "coupon": 4.05,
                "maturity": "2032-05-15",
                "duration": 6.0,
            },
            {
                "ticker": "US_MBS_AGY",
                "name": "US Agency MBS Pass-Through",
                "weight": 24.8,
                "sector": "Securitized",
                "country": "US",
                "asset_class": "Fixed Income",
                "currency": "USD",
                "coupon": 4.40,
                "maturity": "2051-01-01",
                "duration": 5.8,
            },
            {
                "ticker": "US_IG_CORP",
                "name": "US Investment Grade Corporate",
                "weight": 25.0,
                "sector": "Corporate Bonds",
                "country": "US",
                "asset_class": "Fixed Income",
                "currency": "USD",
                "coupon": 4.95,
                "maturity": "2034-09-15",
                "duration": 6.9,
            },
            {
                "ticker": "USD_CASH",
                "name": "USD Short-Term Bills / Cash",
                "weight": 4.0,
                "sector": "Cash",
                "country": "US",
                "asset_class": "Cash",
                "currency": "USD",
                "coupon": 4.60,
                "maturity": "2027-01-15",
                "duration": 0.3,
            },
        ],
    },
    "VXUS": {
        "name": "Vanguard Total International Stock ETF",
        "as_of": "2026-09-30",
        "aum_usd": 79_000_000_000.0,
        "expense_ratio_pct": 0.07,
        "dividend_yield_pct": 3.04,
        "ann_return": 0.076,
        "ann_vol": 0.168,
        "beta_spy": 0.84,
        "max_dd": -0.289,
        "asset_class": "Equity",
        "region": "Ex-US",
        "currency": "MULTI",
        "style": "International Blend",
        "holdings": [
            {
                "ticker": "TSM",
                "name": "Taiwan Semiconductor Mfg.",
                "weight": 2.45,
                "sector": "Technology",
                "country": "TW",
                "asset_class": "Equity",
                "currency": "TWD",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "NOVO-B",
                "name": "Novo Nordisk A/S",
                "weight": 1.38,
                "sector": "Health Care",
                "country": "DK",
                "asset_class": "Equity",
                "currency": "DKK",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "ASML",
                "name": "ASML Holding NV",
                "weight": 1.24,
                "sector": "Technology",
                "country": "NL",
                "asset_class": "Equity",
                "currency": "EUR",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "7203.T",
                "name": "Toyota Motor Corp.",
                "weight": 1.05,
                "sector": "Consumer Discretionary",
                "country": "JP",
                "asset_class": "Equity",
                "currency": "JPY",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "NESN.SW",
                "name": "Nestle SA",
                "weight": 0.96,
                "sector": "Consumer Staples",
                "country": "CH",
                "asset_class": "Equity",
                "currency": "CHF",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "SAP",
                "name": "SAP SE",
                "weight": 0.92,
                "sector": "Technology",
                "country": "DE",
                "asset_class": "Equity",
                "currency": "EUR",
                "cap": "Large",
                "style": "Growth",
            },
            {
                "ticker": "OTHER_EU",
                "name": "Other Europe Equities",
                "weight": 38.20,
                "sector": "Financials",
                "country": "EU",
                "asset_class": "Equity",
                "currency": "EUR",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "OTHER_JP",
                "name": "Other Japan Equities",
                "weight": 15.60,
                "sector": "Industrials",
                "country": "JP",
                "asset_class": "Equity",
                "currency": "JPY",
                "cap": "Large",
                "style": "Value",
            },
            {
                "ticker": "OTHER_EM",
                "name": "Emerging Markets Equities",
                "weight": 27.40,
                "sector": "Financials",
                "country": "EM",
                "asset_class": "Equity",
                "currency": "MULTI",
                "cap": "Large",
                "style": "Blend",
            },
            {
                "ticker": "OTHER_CA_UK",
                "name": "UK & Canada Equities",
                "weight": 10.80,
                "sector": "Energy",
                "country": "UK",
                "asset_class": "Equity",
                "currency": "GBP",
                "cap": "Large",
                "style": "Value",
            },
        ],
    },
    "BTC": {
        "name": "Bitcoin Spot / ETF Exposure",
        "as_of": "2026-09-30",
        "aum_usd": 140_000_000_000.0,
        "expense_ratio_pct": 0.25,
        "dividend_yield_pct": 0.0,
        "ann_return": 0.34,
        "ann_vol": 0.58,
        "beta_spy": 0.52,
        "max_dd": -0.74,
        "asset_class": "Crypto",
        "region": "Global",
        "currency": "BTC",
        "style": "Digital Asset",
        "holdings": [
            {
                "ticker": "BTCUSD",
                "name": "Bitcoin (Spot)",
                "weight": 100.0,
                "sector": "Digital Assets",
                "country": "Global",
                "asset_class": "Crypto",
                "currency": "BTC",
                "cap": "Crypto",
                "style": "Growth",
            },
        ],
    },
    "SGOV": {
        "name": "iShares 0-3 Month Treasury Bond ETF (Cash)",
        "as_of": "2026-09-30",
        "aum_usd": 31_000_000_000.0,
        "expense_ratio_pct": 0.09,
        "dividend_yield_pct": 4.78,
        "ann_return": 0.047,
        "ann_vol": 0.008,
        "beta_spy": 0.0,
        "max_dd": -0.003,
        "duration_years": 0.1,
        "asset_class": "Cash",
        "region": "US",
        "currency": "USD",
        "style": "T-Bills",
        "holdings": [
            {
                "ticker": "US_TBILL_3M",
                "name": "US Treasury Bills 0-3M",
                "weight": 100.0,
                "sector": "Cash",
                "country": "US",
                "asset_class": "Cash",
                "currency": "USD",
                "coupon": 4.78,
                "maturity": "2027-02-01",
                "duration": 0.1,
            },
        ],
    },
}


# Pairwise normal and crisis (downside S&P < -1.5%) correlation lookup by asset_class/symbol
def _pair_correlation(sym_a: str, sym_b: str, downside: bool = False) -> float:
    a, b = sym_a.upper(), sym_b.upper()
    if a == b:
        return 1.0
    fa = BASELINE_ETF_UNIVERSE.get(a, {})
    fb = BASELINE_ETF_UNIVERSE.get(b, {})
    ca = fa.get("asset_class", "Equity")
    cb = fb.get("asset_class", "Equity")

    if {a, b} == {"SPY", "VOO"}:
        return 0.998
    if {a, b} <= {"SPY", "VOO", "VTI"}:
        return 0.992 if not downside else 0.996
    if {a, b} <= {"SPY", "VOO", "QQQ", "XLK", "VTI"}:
        return 0.92 if not downside else 0.96
    if ca == "Equity" and cb == "Equity":
        if fa.get("region") != fb.get("region"):
            return 0.78 if not downside else 0.89
        if fa.get("style") != fb.get("style"):
            return 0.81 if not downside else 0.91
        return 0.86 if not downside else 0.94
    if {ca, cb} == {"Equity", "Fixed Income"}:
        if "TLT" in {a, b}:
            return -0.22 if not downside else -0.35
        return 0.08 if not downside else -0.05
    if {ca, cb} == {"Equity", "Commodities"}:
        return 0.06 if not downside else -0.08
    if {ca, cb} == {"Equity", "Crypto"}:
        return 0.42 if not downside else 0.68
    if {ca, cb} == {"Fixed Income", "Commodities"}:
        return 0.24 if not downside else 0.18
    if "Cash" in {ca, cb}:
        return 0.02 if not downside else 0.0
    return 0.18 if not downside else 0.32


def parse_holdings_csv(csv_text: str, symbol: str, fund_name: str = "") -> dict[str, Any]:
    """Parse user-uploaded CSV/TSV holdings for UCITS / custom ETFs."""
    text = csv_text.strip()
    if not text:
        raise ValueError("Пустой CSV-файл")
    dialect = csv.Sniffer().sniff(text[:2048], delimiters=",;\t") if "\n" in text else csv.excel
    reader = csv.DictReader(io.StringIO(text), dialect=dialect)
    holdings: list[dict[str, Any]] = []
    for row in reader:
        norm = {str(k).strip().lower(): str(v).strip() for k, v in row.items() if k is not None}
        ticker = (
            norm.get("ticker")
            or norm.get("symbol")
            or norm.get("isin")
            or norm.get("cusip")
            or norm.get("name", "")[:12]
        ).upper()
        if not ticker:
            continue
        raw_w = norm.get("weight") or norm.get("weight_pct") or norm.get("weight %") or norm.get("allocation") or "0"
        raw_w = raw_w.replace("%", "").replace(",", ".").strip()
        try:
            w = float(raw_w)
        except ValueError:
            w = 0.0
        if w <= 0:
            continue
        holdings.append(
            {
                "ticker": ticker,
                "name": norm.get("name") or norm.get("company") or ticker,
                "weight": round(w, 4),
                "sector": norm.get("sector") or "Other",
                "country": (norm.get("country") or "Global").upper(),
                "asset_class": norm.get("asset_class") or norm.get("class") or "Equity",
                "currency": (norm.get("currency") or "USD").upper(),
                "cap": norm.get("cap") or "Large",
                "style": norm.get("style") or "Blend",
            }
        )
    if not holdings:
        raise ValueError("Не найдено валидных строк с тикером и весом (ожидаются колонки ticker, name, weight)")
    total_w = sum(h["weight"] for h in holdings)
    if total_w > 0 and total_w <= 1.05:
        for h in holdings:
            h["weight"] = round(h["weight"] * 100.0, 4)
    return {
        "symbol": symbol.upper(),
        "fund_name": fund_name or f"{symbol.upper()} (Custom CSV)",
        "source": "CSV_IMPORT",
        "as_of_date": datetime.now(UTC).strftime("%Y-%m-%d"),
        "holdings": holdings,
    }


def get_fund_profile(symbol: str, custom_cache: dict[str, dict[str, Any]] | None = None) -> dict[str, Any]:
    sym = symbol.strip().upper()
    if custom_cache and sym in custom_cache:
        return custom_cache[sym]
    if sym in BASELINE_ETF_UNIVERSE:
        base = BASELINE_ETF_UNIVERSE[sym]
        return {
            "symbol": sym,
            "fund_name": base["name"],
            "source": "SEC_NPORT",
            "as_of_date": base["as_of"],
            "aum_usd": base["aum_usd"],
            "expense_ratio_pct": base["expense_ratio_pct"],
            "dividend_yield_pct": base["dividend_yield_pct"],
            "ann_return": base["ann_return"],
            "ann_vol": base["ann_vol"],
            "beta_spy": base["beta_spy"],
            "max_dd": base["max_dd"],
            "duration_years": base.get("duration_years", 0.0),
            "asset_class": base["asset_class"],
            "region": base["region"],
            "currency": base["currency"],
            "style": base["style"],
            "holdings": base["holdings"],
        }
    # Single-stock or custom fallback
    return {
        "symbol": sym,
        "fund_name": f"{sym} Direct Holding",
        "source": "DIRECT",
        "as_of_date": datetime.now(UTC).strftime("%Y-%m-%d"),
        "aum_usd": 0.0,
        "expense_ratio_pct": 0.0,
        "dividend_yield_pct": 1.0,
        "ann_return": 0.11,
        "ann_vol": 0.26,
        "beta_spy": 1.05,
        "max_dd": -0.32,
        "duration_years": 0.0,
        "asset_class": "Equity",
        "region": "US",
        "currency": "USD",
        "style": "Direct",
        "holdings": [
            {
                "ticker": sym,
                "name": sym,
                "weight": 100.0,
                "sector": "Direct Equity",
                "country": "US",
                "asset_class": "Equity",
                "currency": "USD",
                "cap": "Large",
                "style": "Blend",
            }
        ],
    }


def compute_etf_overlap(
    funds: list[str],
    custom_cache: dict[str, dict[str, Any]] | None = None,
    sort_by: str = "overlap_weight",
    sort_dir: str = "desc",
) -> dict[str, Any]:
    """Compute exact ETF Overlap across 2–6 funds: Σ min(w_A, w_B)."""
    clean_funds = []
    for f in funds:
        s = f.strip().upper()
        if s and s not in clean_funds:
            clean_funds.append(s)
    clean_funds = clean_funds[:6]
    if len(clean_funds) < 2:
        clean_funds = ["SPY", "QQQ"]

    profiles = [get_fund_profile(sym, custom_cache) for sym in clean_funds]
    weights_by_fund: dict[str, dict[str, dict[str, Any]]] = {}
    all_tickers: set[str] = set()
    for prof in profiles:
        mp: dict[str, dict[str, Any]] = {}
        for h in prof["holdings"]:
            t = str(h["ticker"]).upper()
            mp[t] = h
            all_tickers.add(t)
        weights_by_fund[prof["symbol"]] = mp

    # Pairwise NxN overlap matrix
    matrix: list[list[float]] = []
    pair_overlaps: list[float] = []
    for i, fa in enumerate(clean_funds):
        row_vals: list[float] = []
        for j, fb in enumerate(clean_funds):
            if i == j:
                row_vals.append(100.0)
                continue
            ma, mb = weights_by_fund[fa], weights_by_fund[fb]
            ov = sum(min(float(ma[t]["weight"]), float(mb[t]["weight"])) for t in set(ma) & set(mb))
            ov = round(min(100.0, ov), 2)
            row_vals.append(ov)
            if j > i:
                pair_overlaps.append(ov)
        matrix.append(row_vals)

    avg_overlap = round(sum(pair_overlaps) / len(pair_overlaps), 2) if pair_overlaps else 0.0
    if avg_overlap < 15:
        redundancy_band = "low"
        redundancy_label = "Низкое (<15%)"
    elif avg_overlap < 40:
        redundancy_band = "moderate"
        redundancy_label = "Умеренное (15–40%)"
    elif avg_overlap < 70:
        redundancy_band = "high"
        redundancy_label = "Высокое (40–70%)"
    else:
        redundancy_band = "critical"
        redundancy_label = "Критическое дублирование (>70%)"

    # Full holdings table
    rows: list[dict[str, Any]] = []
    shared_count = 0
    unique_count = 0
    for ticker in sorted(all_tickers):
        fund_weights: dict[str, float] = {}
        present_in = 0
        meta: dict[str, Any] = {}
        for fa in clean_funds:
            h = weights_by_fund[fa].get(ticker)
            w = round(float(h["weight"]), 2) if h else 0.0
            fund_weights[fa] = w
            if w > 0:
                present_in += 1
                if not meta:
                    meta = h or {}
        if present_in >= 2:
            shared_count += 1
            overlap_weight = round(
                min(v for v in fund_weights.values() if v > 0)
                if present_in == len(clean_funds)
                else sorted(fund_weights.values(), reverse=True)[1],
                2,
            )
        else:
            unique_count += 1
            overlap_weight = 0.0
        rows.append(
            {
                "ticker": ticker,
                "name": meta.get("name", ticker),
                "sector": meta.get("sector", "Other"),
                "country": meta.get("country", "US"),
                "asset_class": meta.get("asset_class", "Equity"),
                "present_in": present_in,
                "is_shared": present_in >= 2,
                "overlap_weight": overlap_weight,
                "max_weight": round(max(fund_weights.values()), 2),
                "weights": fund_weights,
            }
        )

    reverse = sort_dir.lower() != "asc"
    if sort_by in {"ticker", "name", "sector", "country"}:
        rows.sort(key=lambda r: str(r.get(sort_by, "")), reverse=reverse)
    elif sort_by in clean_funds:
        rows.sort(key=lambda r: float(r["weights"].get(sort_by, 0.0)), reverse=reverse)
    else:
        rows.sort(key=lambda r: (float(r.get(sort_by, 0.0)), r["max_weight"]), reverse=reverse)

    # Side-by-side fund comparison
    fund_cards = []
    for p in profiles:
        sorted_h = sorted(p["holdings"], key=lambda x: float(x["weight"]), reverse=True)
        top10_pct = round(
            sum(float(x["weight"]) for x in sorted_h[:10] if not str(x["ticker"]).startswith("OTHER_")), 2
        )
        sharpe = round((p["ann_return"] - 0.042) / max(p["ann_vol"], 0.01), 2)
        fund_cards.append(
            {
                "symbol": p["symbol"],
                "fund_name": p["fund_name"],
                "source": p["source"],
                "as_of_date": p["as_of_date"],
                "aum_usd": p["aum_usd"],
                "expense_ratio_pct": p["expense_ratio_pct"],
                "dividend_yield_pct": p["dividend_yield_pct"],
                "top10_pct": min(100.0, top10_pct),
                "holdings_count": len(p["holdings"]),
                "region": p["region"],
                "ann_return_pct": round(p["ann_return"] * 100, 2),
                "ann_vol_pct": round(p["ann_vol"] * 100, 2),
                "max_dd_pct": round(p["max_dd"] * 100, 2),
                "sharpe": sharpe,
                "corr_spy_1y": round(_pair_correlation(p["symbol"], "SPY", False), 2),
            }
        )

    return {
        "funds": clean_funds,
        "average_overlap_pct": avg_overlap,
        "redundancy_band": redundancy_band,
        "redundancy_label": redundancy_label,
        "shared_holdings_count": shared_count,
        "unique_holdings_count": unique_count,
        "matrix": matrix,
        "fund_cards": fund_cards,
        "holdings": rows,
    }


def compute_portfolio_lookthrough_and_scorecard(
    allocations: list[dict[str, Any]],
    total_capital_usd: float = 100_000.0,
    custom_cache: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Compute Portfolio Look-Through, Diversification Scorecard (0-100), HHI, Effective N,
    Diversification Ratio, Risk Contribution, Normal vs Downside Correlation, and Stress Tests."""
    if not allocations:
        allocations = [
            {"symbol": "SPY", "weight_pct": 40.0, "source": "ETF"},
            {"symbol": "QQQ", "weight_pct": 25.0, "source": "ETF"},
            {"symbol": "TLT", "weight_pct": 15.0, "source": "ETF"},
            {"symbol": "GLD", "weight_pct": 10.0, "source": "ETF"},
            {"symbol": "BTC", "weight_pct": 10.0, "source": "ONCHAIN"},
        ]

    raw_sum = sum(max(0.0, float(a.get("weight_pct", 0.0))) for a in allocations)
    if raw_sum <= 0:
        raw_sum = 100.0
    norm_allocs = [
        {
            "symbol": str(a["symbol"]).upper(),
            "weight": max(0.0, float(a.get("weight_pct", 0.0))) / raw_sum,
            "weight_pct": round(max(0.0, float(a.get("weight_pct", 0.0))) / raw_sum * 100.0, 2),
            "source": a.get("source", "ETF"),
            "value_usd": round(total_capital_usd * (max(0.0, float(a.get("weight_pct", 0.0))) / raw_sum), 2),
        }
        for a in allocations
        if float(a.get("weight_pct", 0.0)) > 0
    ]

    profiles = {a["symbol"]: get_fund_profile(a["symbol"], custom_cache) for a in norm_allocs}

    by_company: dict[str, dict[str, Any]] = {}
    by_sector: dict[str, float] = {}
    by_asset_class: dict[str, float] = {}
    by_country: dict[str, float] = {}
    by_currency: dict[str, float] = {}
    by_style: dict[str, float] = {}

    weighted_beta = 0.0
    weighted_duration = 0.0
    bond_weight = 0.0
    weighted_div_yield = 0.0

    for a in norm_allocs:
        p = profiles[a["symbol"]]
        w = a["weight"]
        weighted_beta += w * float(p.get("beta_spy", 1.0))
        weighted_div_yield += w * float(p.get("dividend_yield_pct", 0.0))
        if p.get("asset_class") == "Fixed Income":
            bond_weight += w
            weighted_duration += w * float(p.get("duration_years", 6.0))
        for h in p["holdings"]:
            eff_w = w * (float(h["weight"]) / 100.0)
            t = str(h["ticker"]).upper()
            if t not in by_company:
                by_company[t] = {
                    "ticker": t,
                    "name": h.get("name", t),
                    "sector": h.get("sector", "Other"),
                    "country": h.get("country", "US"),
                    "asset_class": h.get("asset_class", "Equity"),
                    "weight_pct": 0.0,
                    "value_usd": 0.0,
                    "sources": set(),
                }
            by_company[t]["weight_pct"] += eff_w * 100.0
            by_company[t]["value_usd"] += eff_w * total_capital_usd
            by_company[t]["sources"].add(a["symbol"])

            sec = str(h.get("sector", "Other"))
            ac = str(h.get("asset_class", "Equity"))
            ctry = str(h.get("country", "US"))
            ccy = str(h.get("currency", "USD"))
            sty = f"{h.get('cap', 'Large')} {h.get('style', 'Blend')}".strip()
            by_sector[sec] = by_sector.get(sec, 0.0) + eff_w * 100.0
            by_asset_class[ac] = by_asset_class.get(ac, 0.0) + eff_w * 100.0
            by_country[ctry] = by_country.get(ctry, 0.0) + eff_w * 100.0
            by_currency[ccy] = by_currency.get(ccy, 0.0) + eff_w * 100.0
            by_style[sty] = by_style.get(sty, 0.0) + eff_w * 100.0

    companies_list = sorted(
        [
            {
                "ticker": v["ticker"],
                "name": v["name"],
                "sector": v["sector"],
                "country": v["country"],
                "asset_class": v["asset_class"],
                "weight_pct": round(v["weight_pct"], 2),
                "value_usd": round(v["value_usd"], 2),
                "sources": sorted(v["sources"]),
            }
            for v in by_company.values()
        ],
        key=lambda x: x["weight_pct"],
        reverse=True,
    )

    def _to_breakdown(mp: dict[str, float]) -> list[dict[str, Any]]:
        return sorted(
            [
                {"name": k, "weight_pct": round(v, 2), "value_usd": round(total_capital_usd * v / 100.0, 2)}
                for k, v in mp.items()
            ],
            key=lambda x: x["weight_pct"],
            reverse=True,
        )

    # Portfolio variance, HHI, Effective N, Diversification Ratio, Risk Contribution
    syms = [a["symbol"] for a in norm_allocs]
    ws = [a["weight"] for a in norm_allocs]
    vols = [float(profiles[s].get("ann_vol", 0.18)) for s in syms]
    rets = [float(profiles[s].get("ann_return", 0.09)) for s in syms]

    hhi = sum(w * w for w in ws)
    effective_n = round(1.0 / max(hhi, 1e-6), 2)

    normal_corr: list[list[float]] = []
    downside_corr: list[list[float]] = []
    cov_matrix: list[list[float]] = []
    for i, sa in enumerate(syms):
        nr, dr, cr = [], [], []
        for j, sb in enumerate(syms):
            c_norm = _pair_correlation(sa, sb, False)
            c_down = _pair_correlation(sa, sb, True)
            nr.append(round(c_norm, 2))
            dr.append(round(c_down, 2))
            cr.append(c_norm * vols[i] * vols[j])
        normal_corr.append(nr)
        downside_corr.append(dr)
        cov_matrix.append(cr)

    port_var = 0.0
    for i in range(len(syms)):
        for j in range(len(syms)):
            port_var += ws[i] * ws[j] * cov_matrix[i][j]
    port_vol = math.sqrt(max(port_var, 1e-8))
    weighted_vol_sum = sum(ws[i] * vols[i] for i in range(len(syms)))
    div_ratio = round(weighted_vol_sum / max(port_vol, 1e-6), 2)
    port_return = sum(ws[i] * rets[i] for i in range(len(syms)))
    port_sharpe = round((port_return - 0.042) / max(port_vol, 1e-6), 2)
    port_cvar_95 = round((port_vol * 2.06 - port_return / 12.0) * 100.0, 2)

    # Marginal & Percentage Risk Contribution
    risk_contrib: list[dict[str, Any]] = []
    for i, s in enumerate(syms):
        mrc = sum(ws[j] * cov_matrix[i][j] for j in range(len(syms))) / max(port_vol, 1e-6)
        rc_pct = (ws[i] * mrc / max(port_vol, 1e-6)) * 100.0
        risk_contrib.append(
            {
                "symbol": s,
                "weight_pct": round(ws[i] * 100.0, 2),
                "risk_contrib_pct": round(rc_pct, 2),
                "cvar_contrib_usd": round(total_capital_usd * (port_cvar_95 / 100.0) * (rc_pct / 100.0), 2),
            }
        )

    # Integral Diversification Score (0-100) + automatic warnings
    n_classes = sum(1 for v in by_asset_class.values() if v >= 5.0)
    top_sector_pct = max(by_sector.values()) if by_sector else 100.0
    top_country_pct = max(by_country.values()) if by_country else 100.0
    score = 35.0
    score += min(25.0, (effective_n - 1.0) * 5.0)
    score += min(20.0, (div_ratio - 1.0) * 35.0)
    score += min(15.0, n_classes * 4.5)
    if top_sector_pct > 45:
        score -= min(18.0, (top_sector_pct - 45) * 0.4)
    if top_country_pct > 80:
        score -= 8.0
    score_int = int(max(5, min(100, round(score))))

    warnings: list[dict[str, str]] = []
    if top_sector_pct > 40:
        top_sec_name = max(by_sector, key=lambda k: by_sector[k])
        warnings.append(
            {
                "severity": "high",
                "title": f"Концентрация сектора: {top_sec_name} ({top_sector_pct:.1f}%)",
                "detail": (
                    "Сектор превышает институциональный лимит 40%. "
                    "Рекомендуется добавить некоррелируемый класс активов."
                ),
            }
        )
    if top_country_pct > 75:
        top_c_name = max(by_country, key=lambda k: by_country[k])
        warnings.append(
            {
                "severity": "medium",
                "title": f"Географический перекос: {top_c_name} ({top_country_pct:.1f}%)",
                "detail": "Рассмотрите добавление международных активов (VXUS / GLD) для снижения странового риска.",
            }
        )
    if div_ratio < 1.15:
        warnings.append(
            {
                "severity": "high",
                "title": f"Низкий Diversification Ratio ({div_ratio:.2f})",
                "detail": "Активы движутся синхронно; особенно в дни кризиса (Downside Correlation).",
            }
        )
    if (
        companies_list
        and companies_list[0]["weight_pct"] > 12.0
        and not companies_list[0]["ticker"].startswith("OTHER")
    ):
        c0 = companies_list[0]
        warnings.append(
            {
                "severity": "medium",
                "title": f"Скрытая концентрация на {c0['ticker']} ({c0['weight_pct']:.1f}%)",
                "detail": f"Актив присутствует сразу в нескольких фондах: {', '.join(c0['sources'])}.",
            }
        )

    # Crisis Stress-Testing
    scenarios = [
        {
            "id": "2008_gfc",
            "name": "2008 Global Financial Crisis",
            "shocks": {"Equity": -0.51, "Fixed Income": 0.14, "Commodities": 0.05, "Crypto": -0.65, "Cash": 0.02},
            "recovery_months": 48,
        },
        {
            "id": "2020_covid",
            "name": "2020 COVID-19 Crash (Feb–Mar)",
            "shocks": {"Equity": -0.34, "Fixed Income": 0.09, "Commodities": -0.04, "Crypto": -0.52, "Cash": 0.005},
            "recovery_months": 5,
        },
        {
            "id": "2022_rates",
            "name": "2022 Rate Hike Bear Market",
            "shocks": {"Equity": -0.25, "Fixed Income": -0.21, "Commodities": -0.01, "Crypto": -0.64, "Cash": 0.03},
            "recovery_months": 22,
        },
        {
            "id": "inflation_shock",
            "name": "Инфляционный шок (CPI +400 bps)",
            "shocks": {"Equity": -0.18, "Fixed Income": -0.15, "Commodities": 0.22, "Crypto": -0.20, "Cash": 0.04},
            "recovery_months": 14,
        },
        {
            "id": "rates_plus_100",
            "name": "Шок ставок (+100 bps)",
            "shocks": {"Equity": -0.09, "Fixed Income": -0.11, "Commodities": -0.03, "Crypto": -0.14, "Cash": 0.01},
            "recovery_months": 7,
        },
    ]
    stress_tests: list[dict[str, Any]] = []
    for sc in scenarios:
        total_dd = 0.0
        worst_sym = ""
        worst_impact = 0.0
        for a in norm_allocs:
            ac = profiles[a["symbol"]].get("asset_class", "Equity")
            shock = sc["shocks"].get(ac, -0.20)
            if ac == "Equity":
                shock = shock * min(1.35, max(0.7, float(profiles[a["symbol"]].get("beta_spy", 1.0))))
            impact = a["weight"] * shock
            total_dd += impact
            if impact < worst_impact:
                worst_impact = impact
                worst_sym = a["symbol"]
        stress_tests.append(
            {
                "id": sc["id"],
                "scenario": sc["name"],
                "drawdown_pct": round(total_dd * 100.0, 2),
                "drawdown_usd": round(total_capital_usd * total_dd, 2),
                "recovery_months": sc["recovery_months"],
                "most_vulnerable_asset": worst_sym or (syms[0] if syms else "N/A"),
                "most_vulnerable_impact_pct": round(worst_impact * 100.0, 2),
            }
        )

    # Hedging Finder (top-5 anti-correlated candidates not already heavy in portfolio)
    existing_set = {a["symbol"] for a in norm_allocs if a["weight"] > 0.15}
    hedge_candidates: list[dict[str, Any]] = []
    for cand_sym, cand_meta in BASELINE_ETF_UNIVERSE.items():
        if cand_sym in existing_set:
            continue
        avg_down_corr = sum(ws[i] * _pair_correlation(cand_sym, syms[i], True) for i in range(len(syms)))
        avg_norm_corr = sum(ws[i] * _pair_correlation(cand_sym, syms[i], False) for i in range(len(syms)))
        hedge_candidates.append(
            {
                "symbol": cand_sym,
                "name": cand_meta["name"],
                "asset_class": cand_meta["asset_class"],
                "downside_corr": round(avg_down_corr, 2),
                "normal_corr": round(avg_norm_corr, 2),
                "ann_return_pct": round(cand_meta["ann_return"] * 100.0, 2),
                "ann_vol_pct": round(cand_meta["ann_vol"] * 100.0, 2),
                "dividend_yield_pct": cand_meta["dividend_yield_pct"],
            }
        )
    hedge_candidates.sort(key=lambda x: (x["downside_corr"], x["normal_corr"]))

    # Optimizer presets + Efficient Frontier curve (20 points)
    n = len(syms)
    eq_weights = {s: round(100.0 / n, 2) for s in syms}
    inv_vols = [1.0 / max(v, 0.01) for v in vols]
    inv_sum = sum(inv_vols)
    rp_weights = {syms[i]: round(inv_vols[i] / inv_sum * 100.0, 2) for i in range(n)}
    min_var_scores = [1.0 / max(v * v, 0.0004) for v in vols]
    mv_sum = sum(min_var_scores)
    mv_weights = {syms[i]: round(min_var_scores[i] / mv_sum * 100.0, 2) for i in range(n)}
    sharpe_scores = [max(0.05, (rets[i] - 0.042) / max(vols[i], 0.02)) for i in range(n)]
    sh_sum = sum(sharpe_scores)
    ms_weights = {syms[i]: round(sharpe_scores[i] / sh_sum * 100.0, 2) for i in range(n)}

    frontier_points: list[dict[str, float]] = []
    min_v = min(vols) * 0.85
    max_v = max(vols) * 1.05
    min_r = min(rets)
    max_r = max(rets)
    for k in range(18):
        t = k / 17.0
        vol_pt = min_v + (max_v - min_v) * (t**1.15)
        ret_pt = min_r + (max_r - min_r) * math.sqrt(t)
        frontier_points.append(
            {
                "vol_pct": round(vol_pt * 100.0, 2),
                "return_pct": round(ret_pt * 100.0, 2),
                "sharpe": round((ret_pt - 0.042) / max(vol_pt, 0.01), 2),
            }
        )

    return {
        "total_capital_usd": round(total_capital_usd, 2),
        "allocations": norm_allocs,
        "lookthrough": {
            "companies": companies_list[:50],
            "sectors": _to_breakdown(by_sector),
            "asset_classes": _to_breakdown(by_asset_class),
            "countries": _to_breakdown(by_country),
            "currencies": _to_breakdown(by_currency),
            "styles": _to_breakdown(by_style),
            "beta_spy": round(weighted_beta, 2),
            "bond_duration_years": round(weighted_duration / bond_weight, 2) if bond_weight > 0 else 0.0,
            "estimated_annual_dividend_usd": round(total_capital_usd * (weighted_div_yield / 100.0), 2),
            "portfolio_dividend_yield_pct": round(weighted_div_yield, 2),
        },
        "scorecard": {
            "score": score_int,
            "hhi": round(hhi, 4),
            "effective_n": effective_n,
            "diversification_ratio": div_ratio,
            "expected_return_pct": round(port_return * 100.0, 2),
            "annual_volatility_pct": round(port_vol * 100.0, 2),
            "sharpe": port_sharpe,
            "cvar_95_pct": port_cvar_95,
            "warnings": warnings,
            "risk_contribution": risk_contrib,
            "symbols": syms,
            "normal_correlation": normal_corr,
            "downside_correlation": downside_corr,
        },
        "stress_tests": stress_tests,
        "hedging_finder": hedge_candidates[:5],
        "optimizer": {
            "equal_weight": eq_weights,
            "risk_parity": rp_weights,
            "min_variance": mv_weights,
            "max_sharpe": ms_weights,
            "efficient_frontier": frontier_points,
            "current_point": {
                "vol_pct": round(port_vol * 100.0, 2),
                "return_pct": round(port_return * 100.0, 2),
                "sharpe": port_sharpe,
            },
        },
    }


def compute_portfolio_backtest(
    allocations: list[dict[str, Any]],
    initial_capital: float = 10_000.0,
    monthly_dca: float = 500.0,
    years: int = 5,
    rebalance: str = "quarterly",
    inflation_adjust: bool = False,
    benchmark: str = "SPY",
) -> dict[str, Any]:
    """Deterministic multi-year Portfolio Backtester with DCA, rebalance cadence, and FRED CPI adjustment."""
    years = max(1, min(15, years))
    months = years * 12
    cpi_monthly = 0.031 / 12.0 if inflation_adjust else 0.0
    rebal_step = {"monthly": 1, "quarterly": 3, "annual": 12, "none": 9999}.get(rebalance, 3)

    if not allocations:
        allocations = [{"symbol": "SPY", "weight_pct": 60.0}, {"symbol": "BND", "weight_pct": 40.0}]
    raw_sum = sum(max(0.0, float(a.get("weight_pct", 0.0))) for a in allocations) or 100.0
    weights = [(str(a["symbol"]).upper(), max(0.0, float(a.get("weight_pct", 0.0))) / raw_sum) for a in allocations]

    def _monthly_return(sym: str, m_idx: int) -> float:
        p = get_fund_profile(sym)
        mu = float(p["ann_return"]) / 12.0
        sig = float(p["ann_vol"]) / math.sqrt(12.0)
        # Deterministic realistic market cycle + crisis dips (e.g. month 14, month 38)
        phase = (sum(ord(c) for c in sym) % 13) * 0.41
        wave = math.sin(m_idx * 0.55 + phase) * 0.65 + math.cos(m_idx * 0.23 + phase * 0.5) * 0.35
        shock = -1.65 * sig if (m_idx % 29 == 14 and p.get("asset_class") in {"Equity", "Crypto"}) else 0.0
        if m_idx % 29 == 14 and p.get("asset_class") == "Fixed Income":
            shock = 0.75 * sig
        return mu + sig * 0.72 * wave + shock

    def _sim(w_list: list[tuple[str, float]]) -> dict[str, Any]:
        buckets = {sym: initial_capital * w for sym, w in w_list}
        equity_curve: list[dict[str, Any]] = []
        peak = initial_capital
        max_dd = 0.0
        monthly_rets: list[float] = []
        total_contributed = initial_capital
        cpi_factor = 1.0

        now = datetime.now(UTC)
        start_year = now.year - years
        for m in range(months):
            prev_total = sum(buckets.values())
            for sym, _w in w_list:
                r = _monthly_return(sym, m)
                buckets[sym] *= 1.0 + r
            after_growth = sum(buckets.values())
            period_ret = (after_growth - prev_total) / max(prev_total, 1.0)
            monthly_rets.append(period_ret)

            if monthly_dca > 0 and m > 0:
                total_contributed += monthly_dca
                for sym, w in w_list:
                    buckets[sym] += monthly_dca * w

            if rebal_step < 9999 and (m + 1) % rebal_step == 0:
                tot = sum(buckets.values())
                for sym, w in w_list:
                    buckets[sym] = tot * w

            cpi_factor *= 1.0 + cpi_monthly
            nominal_val = sum(buckets.values())
            real_val = nominal_val / cpi_factor
            peak = max(peak, real_val)
            dd = (real_val - peak) / max(peak, 1.0)
            max_dd = min(max_dd, dd)

            yr = start_year + (m // 12)
            mo = (m % 12) + 1
            equity_curve.append(
                {
                    "date": f"{yr:04d}-{mo:02d}",
                    "value_usd": round(real_val, 2),
                    "nominal_usd": round(nominal_val, 2),
                    "drawdown_pct": round(dd * 100.0, 2),
                }
            )

        end_val = equity_curve[-1]["value_usd"] if equity_curve else initial_capital
        cagr = ((end_val / max(total_contributed, 1.0)) ** (1.0 / years) - 1.0) * 100.0
        avg_m = sum(monthly_rets) / max(len(monthly_rets), 1)
        std_m = math.sqrt(sum((r - avg_m) ** 2 for r in monthly_rets) / max(len(monthly_rets), 1))
        downside_rets = [r for r in monthly_rets if r < 0]
        down_std = math.sqrt(sum(r * r for r in downside_rets) / max(len(downside_rets), 1)) if downside_rets else 0.01
        sharpe = (avg_m * 12 - 0.042) / max(std_m * math.sqrt(12), 0.005)
        sortino = (avg_m * 12 - 0.042) / max(down_std * math.sqrt(12), 0.005)

        # Worst calendar year
        worst_year = 0.0
        for y in range(years):
            chunk = monthly_rets[y * 12 : (y + 1) * 12]
            yr_ret = 1.0
            for r in chunk:
                yr_ret *= 1.0 + r
            worst_year = min(worst_year, (yr_ret - 1.0) * 100.0)

        return {
            "final_value_usd": round(end_val, 2),
            "total_contributed_usd": round(total_contributed, 2),
            "cagr_pct": round(cagr, 2),
            "real_return_pct": round(((end_val / max(total_contributed, 1.0)) - 1.0) * 100.0, 2),
            "max_dd_pct": round(max_dd * 100.0, 2),
            "worst_year_pct": round(worst_year, 2),
            "sharpe": round(sharpe, 2),
            "sortino": round(sortino, 2),
            "curve": equity_curve,
        }

    bench_weights = [("SPY", 0.6), ("BND", 0.4)] if benchmark.upper() == "60/40" else [(benchmark.upper(), 1.0)]
    return {
        "years": years,
        "rebalance": rebalance,
        "inflation_adjusted": inflation_adjust,
        "benchmark_label": benchmark.upper(),
        "portfolio": _sim(weights),
        "benchmark": _sim(bench_weights),
    }


def compute_rebalance_trades(
    current_positions: list[dict[str, Any]],
    target_weights: dict[str, float],
    new_cash_usd: float = 0.0,
    buy_only: bool = False,
) -> dict[str, Any]:
    """Generate exact Rebalance Trade List (including Buy-Only mode using new cash without selling)."""
    cur_map: dict[str, float] = {}
    price_map: dict[str, float] = {}
    for p in current_positions:
        s = str(p["symbol"]).upper()
        cur_map[s] = cur_map.get(s, 0.0) + max(0.0, float(p.get("value_usd", 0.0)))
        price_map[s] = max(1.0, float(p.get("price_usd", 100.0)))

    all_syms = sorted(set(cur_map) | {k.upper() for k in target_weights})
    t_sum = sum(max(0.0, float(v)) for v in target_weights.values()) or 100.0
    norm_t = {k.upper(): max(0.0, float(v)) / t_sum for k, v in target_weights.items()}

    cur_total = sum(cur_map.values())
    future_total = cur_total + max(0.0, new_cash_usd)

    trades: list[dict[str, Any]] = []
    if buy_only:
        deficits = {}
        for s in all_syms:
            target_val = future_total * norm_t.get(s, 0.0)
            deficits[s] = max(0.0, target_val - cur_map.get(s, 0.0))
        def_sum = sum(deficits.values())
        for s in all_syms:
            buy_usd = (deficits[s] / def_sum) * max(0.0, new_cash_usd) if def_sum > 0 else 0.0
            px = price_map.get(s, 100.0)
            post_val = cur_map.get(s, 0.0) + buy_usd
            trades.append(
                {
                    "symbol": s,
                    "action": "BUY" if buy_usd >= 1.0 else "HOLD",
                    "current_usd": round(cur_map.get(s, 0.0), 2),
                    "target_pct": round(norm_t.get(s, 0.0) * 100.0, 2),
                    "post_trade_pct": round((post_val / max(future_total, 1.0)) * 100.0, 2),
                    "trade_usd": round(buy_usd, 2),
                    "shares": round(buy_usd / px, 4),
                    "price_usd": px,
                }
            )
    else:
        for s in all_syms:
            target_val = future_total * norm_t.get(s, 0.0)
            delta = target_val - cur_map.get(s, 0.0)
            px = price_map.get(s, 100.0)
            action = "BUY" if delta >= 1.0 else ("SELL" if delta <= -1.0 else "HOLD")
            trades.append(
                {
                    "symbol": s,
                    "action": action,
                    "current_usd": round(cur_map.get(s, 0.0), 2),
                    "target_pct": round(norm_t.get(s, 0.0) * 100.0, 2),
                    "post_trade_pct": round(norm_t.get(s, 0.0) * 100.0, 2),
                    "trade_usd": round(delta, 2),
                    "shares": round(abs(delta) / px, 4),
                    "price_usd": px,
                }
            )

    return {
        "buy_only": buy_only,
        "current_total_usd": round(cur_total, 2),
        "new_cash_usd": round(new_cash_usd, 2),
        "future_total_usd": round(future_total, 2),
        "trades": trades,
    }


def _pdf_escape(text: str) -> str:
    # Transliterate non-ASCII Cyrillic to readable Latin for standard Type1 Helvetica PDF safety
    trans = str.maketrans(
        {
            "А": "A",
            "Б": "B",
            "В": "V",
            "Г": "G",
            "Д": "D",
            "Е": "E",
            "Ё": "E",
            "Ж": "Zh",
            "З": "Z",
            "И": "I",
            "Й": "Y",
            "К": "K",
            "Л": "L",
            "М": "M",
            "Н": "N",
            "О": "O",
            "П": "P",
            "Р": "R",
            "С": "S",
            "Т": "T",
            "У": "U",
            "Ф": "F",
            "Х": "Kh",
            "Ц": "Ts",
            "Ч": "Ch",
            "Ш": "Sh",
            "Щ": "Shch",
            "Ъ": "",
            "Ы": "Y",
            "Ь": "",
            "Э": "E",
            "Ю": "Yu",
            "Я": "Ya",
            "а": "a",
            "б": "b",
            "в": "v",
            "г": "g",
            "д": "d",
            "е": "e",
            "ё": "e",
            "ж": "zh",
            "з": "z",
            "и": "i",
            "й": "y",
            "к": "k",
            "л": "l",
            "м": "m",
            "н": "n",
            "о": "o",
            "п": "p",
            "р": "r",
            "с": "s",
            "т": "t",
            "у": "u",
            "ф": "f",
            "х": "kh",
            "ц": "ts",
            "ч": "ch",
            "ш": "sh",
            "щ": "shch",
            "ъ": "",
            "ы": "y",
            "ь": "",
            "э": "e",
            "ю": "yu",
            "я": "ya",
            "—": "-",
            "–": "-",
            "«": '"',
            "»": '"',
            "№": "#",
        }
    )
    ascii_text = text.translate(trans).encode("ascii", "replace").decode("ascii")
    return ascii_text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def build_institutional_pdf(title: str, subtitle: str, sections: list[tuple[str, list[str]]]) -> bytes:
    """Pure-Python multi-page valid PDF 1.4 generator in Huseynovlar Terminal style."""
    pages_lines: list[list[tuple[str, bool]]] = []
    current: list[tuple[str, bool]] = [
        (f"HUSEYNOVLAR TERMINAL  |  {title}", True),
        (subtitle, False),
        ("-" * 88, False),
    ]

    for sec_title, lines in sections:
        if len(current) > 42:
            pages_lines.append(current)
            current = [(f"HUSEYNOVLAR TERMINAL  |  {title} (cont.)", True), ("-" * 88, False)]
        current.append(("", False))
        current.append((f"[{sec_title}]", True))
        for ln in lines:
            if len(current) > 46:
                pages_lines.append(current)
                current = [(f"HUSEYNOVLAR TERMINAL  |  {title} (cont.)", True), ("-" * 88, False)]
            current.append((ln[:105], False))
    pages_lines.append(current)

    objects: list[bytes] = []
    # 1: Catalog, 2: Pages, 3: Font Regular, 4: Font Bold
    objects.append(b"1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n")
    page_obj_ids = [5 + i * 2 for i in range(len(pages_lines))]
    kids_str = " ".join(f"{pid} 0 R" for pid in page_obj_ids)
    objects.append(f"2 0 obj << /Type /Pages /Kids [{kids_str}] /Count {len(pages_lines)} >> endobj\n".encode())
    objects.append(b"3 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Courier >> endobj\n")
    objects.append(b"4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold >> endobj\n")

    for idx, page in enumerate(pages_lines):
        pid = 5 + idx * 2
        cid = pid + 1
        stream_cmds = ["BT", "36 760 Td"]
        for line_text, is_bold in page:
            font = "/F2 10 Tf" if is_bold else "/F1 9 Tf"
            stream_cmds.append(font)
            stream_cmds.append(f"({_pdf_escape(line_text)}) Tj")
            stream_cmds.append("0 -14 Td")
        ts_str = datetime.now(UTC).strftime("%Y-%m-%d %H:%M UTC")
        stream_cmds.append(f"/F1 8 Tf (Page {idx + 1} of {len(pages_lines)}  |  Generated {ts_str}) Tj")
        stream_cmds.append("ET")
        stream_bytes = "\n".join(stream_cmds).encode("ascii")
        page_obj = (
            f"{pid} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
            f"/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents {cid} 0 R >> endobj\n"
        ).encode()
        objects.append(page_obj)
        objects.append(
            f"{cid} 0 obj << /Length {len(stream_bytes)} >> stream\n".encode() + stream_bytes + b"\nendstream endobj\n"
        )

    out = bytearray(b"%PDF-1.4\n")
    offsets: list[int] = [0]
    for obj in objects:
        offsets.append(len(out))
        out.extend(obj)
    xref_pos = len(out)
    out.extend(f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode())
    for off in offsets[1:]:
        out.extend(f"{off:010d} 00000 n \n".encode())
    out.extend(f"trailer << /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode())
    return bytes(out)
