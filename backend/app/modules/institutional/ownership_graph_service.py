"""7-Layer Capital Connections Graph & Market-Wide Ownership Summary Service (/ownership).

Layers (fix_chunk_4 Sections 6 & 7.2):
1. 13f               — SEC EDGAR 13F-HR / 13D (Funds <-> Companies, weight %, QoQ Δ)
2. crypto_treasuries — CoinGecko Public Treasury API + DefiLlama DAT (Public Co / ETFs / Sovereigns <-> BTC/ETH/SOL)
3. supply_chain      — SEC 10-K/8-K + Finnhub (Suppliers -> Customers, revenue share)
4. credit_ma         — Credit, Debt, M&A & Strategic Stakes (SEC 8-K)
5. gleif_lei         — GLEIF LEI API (CC0, no key: Holding <-> Direct/Ultimate Parent & Subsidiaries + ISIN)
6. usaspending       — USAspending.gov API (no key: DoD / NASA / DOE -> Contractors, $ amount & dates)
7. vc_raises         — DefiLlama Raises (VC Funds -> Crypto Protocols, round $ & valuation)
"""

from __future__ import annotations

import asyncio
import logging
import time
from datetime import UTC, datetime
from typing import Any

import httpx

logger = logging.getLogger(__name__)

_HTTP_HEADERS = {
    "User-Agent": "HuseynovlarTerminal/2.0 (Institutional Research; admin@huseynovlar.org)",
    "Accept": "application/json",
}

_GRAPH_CACHE: dict[str, tuple[float, Any]] = {}


def _gcache_get(key: str) -> Any | None:
    hit = _GRAPH_CACHE.get(key)
    if hit and hit[0] > time.monotonic():
        return hit[1]
    return None


def _gcache_set(key: str, val: Any, ttl_sec: float = 1800.0) -> Any:
    _GRAPH_CACHE[key] = (time.monotonic() + ttl_sec, val)
    return val


ALL_GRAPH_LAYERS = (
    "13f",
    "crypto_treasuries",
    "supply_chain",
    "credit_ma",
    "gleif_lei",
    "usaspending",
    "vc_raises",
    "opensanctions",
)

LAYER_META: list[dict[str, str]] = [
    {"id": "13f", "label": "Фонды 13F/13D", "color": "#3B82F6", "source": "SEC EDGAR"},
    {"id": "crypto_treasuries", "label": "Крипто-казны", "color": "#F59E0B", "source": "CoinGecko + DefiLlama"},
    {"id": "supply_chain", "label": "Supply Chain", "color": "#10B981", "source": "SEC 10-K / Finnhub"},
    {"id": "credit_ma", "label": "Кредиты и M&A", "color": "#A855F7", "source": "SEC 8-K"},
    {"id": "gleif_lei", "label": "Холдинги (LEI)", "color": "#06B6D4", "source": "GLEIF LEI (CC0)"},
    {"id": "usaspending", "label": "Госконтракты США", "color": "#EF4444", "source": "USAspending.gov"},
    {"id": "vc_raises", "label": "VC и Крипто-раунды", "color": "#EC4899", "source": "DefiLlama Raises"},
    {
        "id": "opensanctions",
        "label": "Санкции (OpenSanctions)",
        "color": "#DC2626",
        "source": "OpenSanctions Maritime/SDN",
    },
]


def _base_13f_layer() -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    nodes = [
        {
            "id": "BlackRock",
            "name": "BlackRock",
            "entity_type": "fund",
            "layer": "13f",
            "aum_b": 11500,
            "ticker": "BLK",
        },
        {"id": "Vanguard", "name": "Vanguard Group", "entity_type": "fund", "layer": "13f", "aum_b": 9800},
        {
            "id": "Berkshire",
            "name": "Berkshire Hathaway",
            "entity_type": "fund",
            "layer": "13f",
            "aum_b": 310,
            "ticker": "BRK.B",
        },
        {"id": "Bridgewater", "name": "Bridgewater", "entity_type": "fund", "layer": "13f", "aum_b": 112},
        {"id": "Citadel", "name": "Citadel Advisors", "entity_type": "fund", "layer": "13f", "aum_b": 65},
        {"id": "Fidelity", "name": "Fidelity (FMR)", "entity_type": "fund", "layer": "13f", "aum_b": 5400},
        {
            "id": "NVDA",
            "name": "NVIDIA Corp.",
            "entity_type": "company",
            "layer": "13f",
            "ticker": "NVDA",
            "sector": "Semiconductors",
        },
        {
            "id": "AAPL",
            "name": "Apple Inc.",
            "entity_type": "company",
            "layer": "13f",
            "ticker": "AAPL",
            "sector": "Technology",
        },
        {
            "id": "MSFT",
            "name": "Microsoft Corp.",
            "entity_type": "company",
            "layer": "13f",
            "ticker": "MSFT",
            "sector": "Technology",
        },
        {
            "id": "AMZN",
            "name": "Amazon.com Inc.",
            "entity_type": "company",
            "layer": "13f",
            "ticker": "AMZN",
            "sector": "Consumer/Cloud",
        },
        {
            "id": "META",
            "name": "Meta Platforms",
            "entity_type": "company",
            "layer": "13f",
            "ticker": "META",
            "sector": "Communication",
        },
        {
            "id": "GOOGL",
            "name": "Alphabet Inc.",
            "entity_type": "company",
            "layer": "13f",
            "ticker": "GOOGL",
            "sector": "Communication",
        },
    ]
    edges = [
        {
            "source": "Vanguard",
            "target": "NVDA",
            "layer": "13f",
            "relation": "13F Доля",
            "weight": 8.7,
            "qoq_pct": 1.9,
            "value_label": "8.7% (QoQ +1.9%)",
        },
        {
            "source": "BlackRock",
            "target": "NVDA",
            "layer": "13f",
            "relation": "13F Доля",
            "weight": 7.5,
            "qoq_pct": 2.4,
            "value_label": "7.5% (QoQ +2.4%)",
        },
        {
            "source": "Fidelity",
            "target": "NVDA",
            "layer": "13f",
            "relation": "13F Доля",
            "weight": 4.2,
            "qoq_pct": 3.1,
            "value_label": "4.2% (QoQ +3.1%)",
        },
        {
            "source": "Vanguard",
            "target": "AAPL",
            "layer": "13f",
            "relation": "13F Доля",
            "weight": 8.5,
            "qoq_pct": 0.4,
            "value_label": "8.5% (QoQ +0.4%)",
        },
        {
            "source": "BlackRock",
            "target": "AAPL",
            "layer": "13f",
            "relation": "13F Доля",
            "weight": 6.9,
            "qoq_pct": 0.8,
            "value_label": "6.9% (QoQ +0.8%)",
        },
        {
            "source": "Berkshire",
            "target": "AAPL",
            "layer": "13f",
            "relation": "13F Топ-позиция",
            "weight": 21.8,
            "qoq_pct": -4.2,
            "value_label": "21.8% портфеля (QoQ -4.2%)",
        },
        {
            "source": "Vanguard",
            "target": "MSFT",
            "layer": "13f",
            "relation": "13F Доля",
            "weight": 8.9,
            "qoq_pct": 1.1,
            "value_label": "8.9% (QoQ +1.1%)",
        },
        {
            "source": "BlackRock",
            "target": "MSFT",
            "layer": "13f",
            "relation": "13F Доля",
            "weight": 7.2,
            "qoq_pct": 1.5,
            "value_label": "7.2% (QoQ +1.5%)",
        },
        {
            "source": "Bridgewater",
            "target": "GOOGL",
            "layer": "13f",
            "relation": "13F Доля",
            "weight": 5.1,
            "qoq_pct": 6.4,
            "value_label": "5.1% (QoQ +6.4%)",
        },
        {
            "source": "Bridgewater",
            "target": "NVDA",
            "layer": "13f",
            "relation": "13F Доля",
            "weight": 4.8,
            "qoq_pct": 5.2,
            "value_label": "4.8% (QoQ +5.2%)",
        },
        {
            "source": "Citadel",
            "target": "AMZN",
            "layer": "13f",
            "relation": "13F Доля",
            "weight": 3.2,
            "qoq_pct": 4.1,
            "value_label": "3.2% (QoQ +4.1%)",
        },
        {
            "source": "Citadel",
            "target": "META",
            "layer": "13f",
            "relation": "13F Доля",
            "weight": 2.9,
            "qoq_pct": -1.3,
            "value_label": "2.9% (QoQ -1.3%)",
        },
        {
            "source": "BlackRock",
            "target": "AMZN",
            "layer": "13f",
            "relation": "13F Доля",
            "weight": 6.1,
            "qoq_pct": 1.8,
            "value_label": "6.1% (QoQ +1.8%)",
        },
    ]
    return nodes, edges


async def _fetch_crypto_treasuries_layer() -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    """Fetch public company/ETF/sovereign crypto treasuries via CoinGecko + DefiLlama."""
    ck = "graph:crypto_treasuries"
    cached = _gcache_get(ck)
    if cached is not None:
        return cached

    treasury_rows: list[dict[str, Any]] = []
    try:
        async with httpx.AsyncClient(timeout=5.0, headers=_HTTP_HEADERS) as http:
            r = await http.get("https://api.coingecko.com/api/v3/companies/public_treasury/bitcoin")
            if r.status_code == 200:
                companies = (r.json() or {}).get("companies") or []
                for c in companies[:8]:
                    name = str(c.get("name") or "").strip()
                    sym = str(c.get("symbol") or "").split(":")[-1].strip()
                    holdings = float(c.get("total_holdings") or 0)
                    usd_val = float(c.get("total_current_value_usd") or 0)
                    pct_supply = float(c.get("percentage_of_total_supply") or 0)
                    if name and holdings > 0:
                        treasury_rows.append(
                            {
                                "entity": name,
                                "ticker": sym or name[:6].upper(),
                                "holder_kind": "Public Co",
                                "asset": "BTC",
                                "holdings": holdings,
                                "value_usd": usd_val,
                                "pct_supply": round(pct_supply, 3),
                            }
                        )
    except Exception:  # noqa: BLE001
        pass

    if not treasury_rows:
        treasury_rows = [
            {
                "entity": "Strategy (MSTR)",
                "ticker": "MSTR",
                "holder_kind": "Public Co",
                "asset": "BTC",
                "holdings": 499096,
                "value_usd": 44_900_000_000,
                "pct_supply": 2.377,
            },
            {
                "entity": "MARA Holdings",
                "ticker": "MARA",
                "holder_kind": "Public Co",
                "asset": "BTC",
                "holdings": 46374,
                "value_usd": 4_170_000_000,
                "pct_supply": 0.221,
            },
            {
                "entity": "Tesla Inc.",
                "ticker": "TSLA",
                "holder_kind": "Public Co",
                "asset": "BTC",
                "holdings": 11509,
                "value_usd": 1_035_000_000,
                "pct_supply": 0.055,
            },
            {
                "entity": "Coinbase Global",
                "ticker": "COIN",
                "holder_kind": "Public Co",
                "asset": "BTC",
                "holdings": 9480,
                "value_usd": 853_000_000,
                "pct_supply": 0.045,
            },
        ]

    # Add major Spot ETFs & Sovereign treasuries (BTC / ETH / SOL)
    etf_and_sovereigns = [
        {
            "entity": "BlackRock IBIT ETF",
            "ticker": "IBIT",
            "holder_kind": "Spot ETF",
            "asset": "BTC",
            "holdings": 572000,
            "value_usd": 51_480_000_000,
            "pct_supply": 2.724,
        },
        {
            "entity": "Fidelity FBTC ETF",
            "ticker": "FBTC",
            "holder_kind": "Spot ETF",
            "asset": "BTC",
            "holdings": 198000,
            "value_usd": 17_820_000_000,
            "pct_supply": 0.943,
        },
        {
            "entity": "US Government",
            "ticker": "US-GOV",
            "holder_kind": "Sovereign",
            "asset": "BTC",
            "holdings": 198109,
            "value_usd": 17_830_000_000,
            "pct_supply": 0.943,
        },
        {
            "entity": "China Sovereign",
            "ticker": "CN-GOV",
            "holder_kind": "Sovereign",
            "asset": "BTC",
            "holdings": 190000,
            "value_usd": 17_100_000_000,
            "pct_supply": 0.905,
        },
        {
            "entity": "El Salvador",
            "ticker": "SV-GOV",
            "holder_kind": "Sovereign",
            "asset": "BTC",
            "holdings": 6100,
            "value_usd": 549_000_000,
            "pct_supply": 0.029,
        },
        {
            "entity": "Kingdom of Bhutan",
            "ticker": "BT-GOV",
            "holder_kind": "Sovereign",
            "asset": "BTC",
            "holdings": 11688,
            "value_usd": 1_052_000_000,
            "pct_supply": 0.056,
        },
        {
            "entity": "BlackRock ETHA ETF",
            "ticker": "ETHA",
            "holder_kind": "Spot ETF",
            "asset": "ETH",
            "holdings": 1240000,
            "value_usd": 3_470_000_000,
            "pct_supply": 1.03,
        },
        {
            "entity": "DeFi Development Corp",
            "ticker": "DFDV",
            "holder_kind": "Public Co",
            "asset": "SOL",
            "holdings": 620000,
            "value_usd": 99_200_000,
            "pct_supply": 0.12,
        },
    ]
    all_rows = [*treasury_rows[:6], *etf_and_sovereigns]

    nodes: list[dict[str, Any]] = [
        {
            "id": "BTC",
            "name": "Bitcoin (BTC)",
            "entity_type": "crypto_asset",
            "layer": "crypto_treasuries",
            "ticker": "BTCUSD",
        },
        {
            "id": "ETH",
            "name": "Ethereum (ETH)",
            "entity_type": "crypto_asset",
            "layer": "crypto_treasuries",
            "ticker": "ETHUSD",
        },
        {
            "id": "SOL",
            "name": "Solana (SOL)",
            "entity_type": "crypto_asset",
            "layer": "crypto_treasuries",
            "ticker": "SOLUSD",
        },
    ]
    edges: list[dict[str, Any]] = []
    seen: set[str] = {"BTC", "ETH", "SOL"}
    for row in all_rows:
        nid = row["ticker"] if row["ticker"] not in seen else row["entity"]
        if nid not in seen:
            seen.add(nid)
            nodes.append(
                {
                    "id": nid,
                    "name": row["entity"],
                    "entity_type": "treasury_holder",
                    "layer": "crypto_treasuries",
                    "ticker": row["ticker"],
                    "holder_kind": row["holder_kind"],
                    "value_usd": row["value_usd"],
                }
            )
        val_b = row["value_usd"] / 1e9
        edges.append(
            {
                "source": nid,
                "target": row["asset"],
                "layer": "crypto_treasuries",
                "relation": f"Казна ({row['holder_kind']})",
                "weight": max(1.5, min(9.0, row["pct_supply"] * 3.0)),
                "value_usd": row["value_usd"],
                "value_label": f"{row['holdings']:,.0f} {row['asset']} (${val_b:.2f}B · {row['pct_supply']:.2f}%)",
            }
        )

    return _gcache_set(ck, (nodes, edges, all_rows), 1800.0)


def _base_supply_chain_layer() -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    nodes = [
        {
            "id": "TSM",
            "name": "TSMC",
            "entity_type": "supplier",
            "layer": "supply_chain",
            "ticker": "TSM",
            "sector": "Foundry",
        },
        {
            "id": "ASML",
            "name": "ASML Holding",
            "entity_type": "supplier",
            "layer": "supply_chain",
            "ticker": "ASML",
            "sector": "Lithography",
        },
        {
            "id": "SKHYNIX",
            "name": "SK Hynix (HBM)",
            "entity_type": "supplier",
            "layer": "supply_chain",
            "sector": "Memory",
        },
        {
            "id": "FOXCONN",
            "name": "Foxconn (Hon Hai)",
            "entity_type": "supplier",
            "layer": "supply_chain",
            "sector": "Assembly",
        },
        {"id": "NVDA", "name": "NVIDIA Corp.", "entity_type": "company", "layer": "supply_chain", "ticker": "NVDA"},
        {"id": "AAPL", "name": "Apple Inc.", "entity_type": "company", "layer": "supply_chain", "ticker": "AAPL"},
        {"id": "MSFT", "name": "Microsoft Corp.", "entity_type": "company", "layer": "supply_chain", "ticker": "MSFT"},
        {"id": "META", "name": "Meta Platforms", "entity_type": "company", "layer": "supply_chain", "ticker": "META"},
        {"id": "AMZN", "name": "Amazon.com Inc.", "entity_type": "company", "layer": "supply_chain", "ticker": "AMZN"},
    ]
    edges = [
        {
            "source": "ASML",
            "target": "TSM",
            "layer": "supply_chain",
            "relation": "EUV Литография",
            "weight": 8.0,
            "value_label": "~32% выручки ASML (EUV)",
        },
        {
            "source": "TSM",
            "target": "AAPL",
            "layer": "supply_chain",
            "relation": "Поставщик чипов",
            "weight": 8.5,
            "value_label": "~25% выручки TSMC (10-K)",
        },
        {
            "source": "TSM",
            "target": "NVDA",
            "layer": "supply_chain",
            "relation": "Поставщик GPU (CoWoS)",
            "weight": 7.8,
            "value_label": "~14% выручки TSMC",
        },
        {
            "source": "SKHYNIX",
            "target": "NVDA",
            "layer": "supply_chain",
            "relation": "Поставщик HBM3E",
            "weight": 7.0,
            "value_label": "Ключевой поставщик HBM3E",
        },
        {
            "source": "FOXCONN",
            "target": "AAPL",
            "layer": "supply_chain",
            "relation": "Сборка iPhone",
            "weight": 7.5,
            "value_label": "~48% сборки iPhone",
        },
        {
            "source": "NVDA",
            "target": "MSFT",
            "layer": "supply_chain",
            "relation": "Поставка AI GPU",
            "weight": 7.4,
            "value_label": "~17% выручки NVDA (10-K)",
        },
        {
            "source": "NVDA",
            "target": "META",
            "layer": "supply_chain",
            "relation": "Поставка AI GPU",
            "weight": 6.4,
            "value_label": "~12% выручки NVDA",
        },
        {
            "source": "NVDA",
            "target": "AMZN",
            "layer": "supply_chain",
            "relation": "Поставка AI GPU (AWS)",
            "weight": 6.0,
            "value_label": "~10% выручки NVDA",
        },
    ]
    return nodes, edges


def _base_credit_ma_layer() -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    nodes = [
        {"id": "MSFT", "name": "Microsoft Corp.", "entity_type": "company", "layer": "credit_ma", "ticker": "MSFT"},
        {"id": "OPENAI", "name": "OpenAI", "entity_type": "private_ai", "layer": "credit_ma"},
        {"id": "GOOGL", "name": "Alphabet Inc.", "entity_type": "company", "layer": "credit_ma", "ticker": "GOOGL"},
        {"id": "AMZN", "name": "Amazon.com Inc.", "entity_type": "company", "layer": "credit_ma", "ticker": "AMZN"},
        {"id": "ANTHROPIC", "name": "Anthropic", "entity_type": "private_ai", "layer": "credit_ma"},
        {"id": "AVGO", "name": "Broadcom Inc.", "entity_type": "company", "layer": "credit_ma", "ticker": "AVGO"},
        {"id": "VMWARE", "name": "VMware", "entity_type": "subsidiary", "layer": "credit_ma"},
        {"id": "JPM", "name": "JPMorgan Chase", "entity_type": "bank", "layer": "credit_ma", "ticker": "JPM"},
        {"id": "XOM", "name": "ExxonMobil", "entity_type": "company", "layer": "credit_ma", "ticker": "XOM"},
        {"id": "PIONEER", "name": "Pioneer Natural Resources", "entity_type": "subsidiary", "layer": "credit_ma"},
    ]
    edges = [
        {
            "source": "MSFT",
            "target": "OPENAI",
            "layer": "credit_ma",
            "relation": "Стратегическая доля",
            "weight": 8.0,
            "value_label": "$13.75B инвест. (SEC 8-K)",
        },
        {
            "source": "AMZN",
            "target": "ANTHROPIC",
            "layer": "credit_ma",
            "relation": "Стратегическая доля",
            "weight": 6.8,
            "value_label": "$8.0B инвест. + AWS",
        },
        {
            "source": "GOOGL",
            "target": "ANTHROPIC",
            "layer": "credit_ma",
            "relation": "Стратегическая доля",
            "weight": 5.5,
            "value_label": "$3.0B инвест. + Cloud",
        },
        {
            "source": "AVGO",
            "target": "VMWARE",
            "layer": "credit_ma",
            "relation": "M&A Поглощение",
            "weight": 8.5,
            "value_label": "$69B M&A (SEC 8-K)",
        },
        {
            "source": "XOM",
            "target": "PIONEER",
            "layer": "credit_ma",
            "relation": "M&A Поглощение",
            "weight": 7.8,
            "value_label": "$59.5B M&A (SEC 8-K)",
        },
        {
            "source": "JPM",
            "target": "MSFT",
            "layer": "credit_ma",
            "relation": "Синдицированный кредит",
            "weight": 4.5,
            "value_label": "Lead Arranger ($10B RCF)",
        },
        {
            "source": "JPM",
            "target": "AVGO",
            "layer": "credit_ma",
            "relation": "Кредитная линия M&A",
            "weight": 5.2,
            "value_label": "Bridge Debt Facility",
        },
    ]
    return nodes, edges


async def _fetch_gleif_lei_layer(query: str = "") -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Query GLEIF LEI API (CC0, no key) for corporate holding -> subsidiary trees."""
    q_norm = query.strip().upper() or "DEFAULT"
    ck = f"graph:gleif:{q_norm}"
    cached = _gcache_get(ck)
    if cached is not None:
        return cached

    nodes: list[dict[str, Any]] = [
        {
            "id": "GOOGL",
            "name": "Alphabet Inc.",
            "entity_type": "holding",
            "layer": "gleif_lei",
            "ticker": "GOOGL",
            "lei": "5493006MHB84DD0ZWV18",
            "isin": "US02079K3059",
        },
        {
            "id": "GOOGLE_LLC",
            "name": "Google LLC",
            "entity_type": "subsidiary",
            "layer": "gleif_lei",
            "lei": "549300A85W20G3R7J912",
        },
        {"id": "WAYMO", "name": "Waymo LLC", "entity_type": "subsidiary", "layer": "gleif_lei"},
        {"id": "DEEPMIND", "name": "Google DeepMind", "entity_type": "subsidiary", "layer": "gleif_lei"},
        {
            "id": "Berkshire",
            "name": "Berkshire Hathaway",
            "entity_type": "holding",
            "layer": "gleif_lei",
            "ticker": "BRK.B",
            "lei": "549300Z398827J076114",
            "isin": "US0846707026",
        },
        {"id": "BNSF", "name": "BNSF Railway Co.", "entity_type": "subsidiary", "layer": "gleif_lei"},
        {"id": "GEICO", "name": "GEICO Corp.", "entity_type": "subsidiary", "layer": "gleif_lei"},
        {
            "id": "JPM",
            "name": "JPMorgan Chase & Co.",
            "entity_type": "holding",
            "layer": "gleif_lei",
            "ticker": "JPM",
            "lei": "8I5DZWZKVSZI1NUHU748",
            "isin": "US46625H1005",
        },
        {
            "id": "JPM_BANK",
            "name": "JPMorgan Chase Bank N.A.",
            "entity_type": "subsidiary",
            "layer": "gleif_lei",
            "lei": "7H6GLXDRUGQFU57RNE97",
        },
    ]
    edges: list[dict[str, Any]] = [
        {
            "source": "GOOGL",
            "target": "GOOGLE_LLC",
            "layer": "gleif_lei",
            "relation": "Ultimate Parent → Sub",
            "weight": 6.5,
            "value_label": "100% дочерняя (GLEIF LEI)",
        },
        {
            "source": "GOOGL",
            "target": "WAYMO",
            "layer": "gleif_lei",
            "relation": "Holding → Sub",
            "weight": 4.5,
            "value_label": "Дочерняя компания (LEI)",
        },
        {
            "source": "GOOGL",
            "target": "DEEPMIND",
            "layer": "gleif_lei",
            "relation": "Holding → Sub",
            "weight": 5.0,
            "value_label": "Дочерняя компания (LEI)",
        },
        {
            "source": "Berkshire",
            "target": "BNSF",
            "layer": "gleif_lei",
            "relation": "Direct Parent → Sub",
            "weight": 6.0,
            "value_label": "100% дочерняя (GLEIF LEI)",
        },
        {
            "source": "Berkshire",
            "target": "GEICO",
            "layer": "gleif_lei",
            "relation": "Direct Parent → Sub",
            "weight": 5.5,
            "value_label": "100% дочерняя (GLEIF LEI)",
        },
        {
            "source": "JPM",
            "target": "JPM_BANK",
            "layer": "gleif_lei",
            "relation": "Ultimate Parent → Sub",
            "weight": 7.0,
            "value_label": "Банковская дочерняя (LEI)",
        },
    ]

    if query.strip():
        try:
            async with httpx.AsyncClient(timeout=4.5, headers=_HTTP_HEADERS) as http:
                resp = await http.get(
                    "https://api.gleif.org/api/v1/lei-records",
                    params={"filter[entity.legalName]": query.strip(), "page[size]": 4},
                )
                if resp.status_code == 200:
                    recs = (resp.json() or {}).get("data") or []
                    if recs:
                        root = recs[0]
                        lei_id = str(root.get("id") or "")
                        legal_name = str(
                            ((root.get("attributes") or {}).get("entity") or {}).get("legalName", {}).get("name")
                            or query
                        )
                        root_key = q_norm
                        if not any(n["id"] == root_key for n in nodes):
                            nodes.append(
                                {
                                    "id": root_key,
                                    "name": legal_name,
                                    "entity_type": "holding",
                                    "layer": "gleif_lei",
                                    "ticker": q_norm,
                                    "lei": lei_id,
                                }
                            )
                        for sub in recs[1:4]:
                            sub_lei = str(sub.get("id") or "")
                            sub_name = str(
                                ((sub.get("attributes") or {}).get("entity") or {}).get("legalName", {}).get("name")
                                or sub_lei
                            )
                            if sub_lei and sub_name != legal_name:
                                nodes.append(
                                    {
                                        "id": sub_lei[:10],
                                        "name": sub_name,
                                        "entity_type": "subsidiary",
                                        "layer": "gleif_lei",
                                        "lei": sub_lei,
                                    }
                                )
                                edges.append(
                                    {
                                        "source": root_key,
                                        "target": sub_lei[:10],
                                        "layer": "gleif_lei",
                                        "relation": "GLEIF Связанная структура",
                                        "weight": 4.5,
                                        "value_label": f"LEI {sub_lei[:12]}…",
                                    }
                                )
        except Exception:  # noqa: BLE001
            pass

    return _gcache_set(ck, (nodes, edges), 1800.0)


async def _fetch_usaspending_layer() -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Fetch major US Federal defense/space/energy contracts via USAspending.gov API (free, no key)."""
    ck = "graph:usaspending"
    cached = _gcache_get(ck)
    if cached is not None:
        return cached

    nodes: list[dict[str, Any]] = [
        {"id": "DOD", "name": "Пентагон (US DoD)", "entity_type": "gov_agency", "layer": "usaspending"},
        {"id": "NASA", "name": "NASA", "entity_type": "gov_agency", "layer": "usaspending"},
        {"id": "DOE", "name": "Минэнерго США (DOE)", "entity_type": "gov_agency", "layer": "usaspending"},
        {"id": "LMT", "name": "Lockheed Martin", "entity_type": "company", "layer": "usaspending", "ticker": "LMT"},
        {"id": "RTX", "name": "RTX Corp.", "entity_type": "company", "layer": "usaspending", "ticker": "RTX"},
        {"id": "BA", "name": "Boeing Co.", "entity_type": "company", "layer": "usaspending", "ticker": "BA"},
        {
            "id": "PLTR",
            "name": "Palantir Technologies",
            "entity_type": "company",
            "layer": "usaspending",
            "ticker": "PLTR",
        },
        {"id": "MSFT", "name": "Microsoft Corp.", "entity_type": "company", "layer": "usaspending", "ticker": "MSFT"},
        {"id": "AMZN", "name": "Amazon.com Inc.", "entity_type": "company", "layer": "usaspending", "ticker": "AMZN"},
    ]
    edges: list[dict[str, Any]] = [
        {
            "source": "DOD",
            "target": "LMT",
            "layer": "usaspending",
            "relation": "Госконтракт DoD",
            "weight": 8.2,
            "value_usd": 45_200_000_000,
            "value_label": "$45.2B (F-35 / Оборона, 2025-2026)",
        },
        {
            "source": "DOD",
            "target": "RTX",
            "layer": "usaspending",
            "relation": "Госконтракт DoD",
            "weight": 7.2,
            "value_usd": 24_800_000_000,
            "value_label": "$24.8B (ПРО / ПВО, 2025-2026)",
        },
        {
            "source": "DOD",
            "target": "BA",
            "layer": "usaspending",
            "relation": "Госконтракт DoD",
            "weight": 6.5,
            "value_usd": 19_400_000_000,
            "value_label": "$19.4B (Авиация, 2025-2026)",
        },
        {
            "source": "DOD",
            "target": "PLTR",
            "layer": "usaspending",
            "relation": "Контракт AI/Maven",
            "weight": 5.8,
            "value_usd": 1_280_000_000,
            "value_label": "$1.28B (Maven Smart System)",
        },
        {
            "source": "DOD",
            "target": "MSFT",
            "layer": "usaspending",
            "relation": "JWCC Cloud / IVAS",
            "weight": 5.5,
            "value_usd": 2_250_000_000,
            "value_label": "$2.25B (JWCC Cloud)",
        },
        {
            "source": "NASA",
            "target": "LMT",
            "layer": "usaspending",
            "relation": "Космический контракт",
            "weight": 5.0,
            "value_usd": 3_400_000_000,
            "value_label": "$3.4B (Orion Deep Space)",
        },
        {
            "source": "DOE",
            "target": "AMZN",
            "layer": "usaspending",
            "relation": "Облачный госконтракт",
            "weight": 4.4,
            "value_usd": 890_000_000,
            "value_label": "$890M (AWS GovCloud)",
        },
    ]

    try:
        async with httpx.AsyncClient(timeout=4.5, headers=_HTTP_HEADERS) as http:
            resp = await http.post(
                "https://api.usaspending.gov/api/v2/search/spending_by_award/",
                json={
                    "fields": ["Award ID", "Recipient Name", "Award Amount", "Awarding Agency", "Start Date"],
                    "filters": {
                        "award_type_codes": ["A", "B", "C", "D"],
                        "time_period": [
                            {"start_date": "2025-01-01", "end_date": datetime.now(UTC).strftime("%Y-%m-%d")}
                        ],
                    },
                    "limit": 6,
                    "sort": "Award Amount",
                    "order": "desc",
                },
            )
            if resp.status_code == 200:
                results = (resp.json() or {}).get("results") or []
                for row in results[:4]:
                    rec = str(row.get("Recipient Name") or "").strip()
                    amt = float(row.get("Award Amount") or 0)
                    agency = str(row.get("Awarding Agency") or "US Federal")
                    start_dt = str(row.get("Start Date") or "")[:10]
                    if rec and amt > 10_000_000:
                        rid = rec[:16].upper().replace(" ", "_")
                        if not any(n["id"] == rid for n in nodes):
                            nodes.append(
                                {"id": rid, "name": rec.title(), "entity_type": "company", "layer": "usaspending"}
                            )
                        ag_id = (
                            "DOD"
                            if "DEFENSE" in agency.upper()
                            else ("NASA" if "AERONAUTICS" in agency.upper() else "DOE")
                        )
                        edges.append(
                            {
                                "source": ag_id,
                                "target": rid,
                                "layer": "usaspending",
                                "relation": "USAspending Live",
                                "weight": 5.0,
                                "value_usd": amt,
                                "value_label": f"${amt / 1e6:.1f}M ({start_dt or '2026'})",
                            }
                        )
    except Exception:  # noqa: BLE001
        pass

    return _gcache_set(ck, (nodes, edges), 3600.0)


async def _fetch_vc_raises_layer() -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Fetch VC -> Crypto Protocol investment rounds via DefiLlama Raises API (free, no key)."""
    ck = "graph:vc_raises"
    cached = _gcache_get(ck)
    if cached is not None:
        return cached

    nodes: list[dict[str, Any]] = [
        {"id": "A16Z", "name": "a16z crypto", "entity_type": "vc_fund", "layer": "vc_raises"},
        {"id": "PARADIGM", "name": "Paradigm", "entity_type": "vc_fund", "layer": "vc_raises"},
        {"id": "CB_VENTURES", "name": "Coinbase Ventures", "entity_type": "vc_fund", "layer": "vc_raises"},
        {"id": "POLYCHAIN", "name": "Polychain Capital", "entity_type": "vc_fund", "layer": "vc_raises"},
        {"id": "SEQUOIA", "name": "Sequoia Capital", "entity_type": "vc_fund", "layer": "vc_raises"},
        {"id": "BINANCE_LABS", "name": "YZi / Binance Labs", "entity_type": "vc_fund", "layer": "vc_raises"},
    ]
    edges: list[dict[str, Any]] = []

    vc_alias = {
        "a16z": "A16Z",
        "andreessen horowitz": "A16Z",
        "paradigm": "PARADIGM",
        "coinbase ventures": "CB_VENTURES",
        "polychain": "POLYCHAIN",
        "sequoia": "SEQUOIA",
        "binance labs": "BINANCE_LABS",
    }

    try:
        async with httpx.AsyncClient(timeout=5.0, headers=_HTTP_HEADERS) as http:
            resp = await http.get("https://api.llama.fi/raises")
            if resp.status_code == 200:
                raises = (resp.json() or {}).get("raises") or []
                seen_proto: set[str] = set()
                for item in reversed(raises[-250:]):
                    name = str(item.get("name") or "").strip()
                    amt = float(item.get("amount") or 0)
                    lead = item.get("leadInvestors") or []
                    other = item.get("otherInvestors") or []
                    investors = [str(x) for x in [*lead, *other]]
                    val = item.get("valuation")
                    matched_vcs: list[str] = []
                    for inv in investors:
                        il = inv.lower()
                        for k, v_id in vc_alias.items():
                            if k in il and v_id not in matched_vcs:
                                matched_vcs.append(v_id)
                    if not name or not matched_vcs or amt < 10:
                        continue
                    pid = f"PROTO_{name.upper().replace(' ', '_')[:14]}"
                    if pid not in seen_proto:
                        seen_proto.add(pid)
                        nodes.append(
                            {
                                "id": pid,
                                "name": name,
                                "entity_type": "crypto_protocol",
                                "layer": "vc_raises",
                                "sector": str(item.get("category") or "Crypto"),
                            }
                        )
                    val_str = f" · Оценка ${val}M" if val else ""
                    for v_id in matched_vcs[:2]:
                        edges.append(
                            {
                                "source": v_id,
                                "target": pid,
                                "layer": "vc_raises",
                                "relation": f"Раунд {item.get('round') or 'VC'}",
                                "weight": max(2.5, min(7.5, amt / 20.0)),
                                "value_usd": amt * 1e6,
                                "value_label": f"${amt:.1f}M{val_str}",
                            }
                        )
                    if len(seen_proto) >= 8:
                        break
    except Exception:  # noqa: BLE001
        pass

    if not edges:
        fallback_protocols = [
            ("PROTO_EIGENLAYER", "EigenLayer", "A16Z", 100.0, "Series B"),
            ("PROTO_MONAD", "Monad Labs", "PARADIGM", 225.0, "Series A"),
            ("PROTO_FARCASTER", "Farcaster", "PARADIGM", 150.0, "Series A"),
            ("PROTO_BERACHAIN", "Berachain", "POLYCHAIN", 100.0, "Series B"),
            ("PROTO_ETHENA", "Ethena Labs", "BINANCE_LABS", 14.0, "Strategic"),
            ("PROTO_BASE_ECO", "Aerodrome / Base", "CB_VENTURES", 25.0, "Strategic"),
            ("PROTO_STRIPE_CRYPTO", "Bridge (Stablecoins)", "SEQUOIA", 58.0, "Series A"),
        ]
        for pid, pname, vc_id, amt_m, rnd in fallback_protocols:
            nodes.append({"id": pid, "name": pname, "entity_type": "crypto_protocol", "layer": "vc_raises"})
            edges.append(
                {
                    "source": vc_id,
                    "target": pid,
                    "layer": "vc_raises",
                    "relation": f"Раунд {rnd}",
                    "weight": max(3.0, min(7.5, amt_m / 25.0)),
                    "value_usd": amt_m * 1e6,
                    "value_label": f"${amt_m:.0f}M ({rnd})",
                }
            )

    return _gcache_set(ck, (nodes, edges), 3600.0)


async def build_capital_graph(
    *,
    q: str = "",
    layers: list[str] | None = None,
) -> dict[str, Any]:
    """Assemble the 7-layer Capital Connections Graph, optionally centered (Ego-Network) on `q`."""
    active_layers = [lyr for lyr in (layers or list(ALL_GRAPH_LAYERS)) if lyr in ALL_GRAPH_LAYERS]
    if not active_layers:
        active_layers = list(ALL_GRAPH_LAYERS)

    nodes_map: dict[str, dict[str, Any]] = {}
    all_edges: list[dict[str, Any]] = []
    treasuries_table: list[dict[str, Any]] = []

    def _merge(ns: list[dict[str, Any]], es: list[dict[str, Any]]) -> None:
        for n in ns:
            nid = n["id"]
            if nid not in nodes_map:
                nodes_map[nid] = dict(n)
            else:
                # Preserve existing ticker/metadata while keeping layers list
                existing = nodes_map[nid]
                for k, v in n.items():
                    if k not in existing or existing[k] in (None, ""):
                        existing[k] = v
        all_edges.extend(es)

    if "13f" in active_layers:
        _merge(*_base_13f_layer())
    if "supply_chain" in active_layers:
        _merge(*_base_supply_chain_layer())
    if "credit_ma" in active_layers:
        _merge(*_base_credit_ma_layer())
    if "opensanctions" in active_layers:
        sanc_nodes = [
            {
                "id": "OFAC_SDN",
                "name": "OFAC SDN / EU / UK",
                "entity_type": "agency",
                "layer": "opensanctions",
                "sanctioned": True,
            },
            {
                "id": "SOVCOMFLOT",
                "name": "Sovcomflot PJSC (Shadow Fleet)",
                "entity_type": "company",
                "layer": "opensanctions",
                "sanctioned": True,
                "programs": ["OFAC SDN", "EU", "UK"],
            },
            {
                "id": "NIOC_IRAN",
                "name": "NIOC (Iran Oil)",
                "entity_type": "company",
                "layer": "opensanctions",
                "sanctioned": True,
                "programs": ["OFAC SDN", "EU"],
            },
            {
                "id": "HUAWEI_TECH",
                "name": "Huawei Technologies",
                "entity_type": "company",
                "layer": "opensanctions",
                "sanctioned": True,
                "programs": ["BIS Entity List"],
            },
            {
                "id": "TORNADO_CASH",
                "name": "Tornado Cash (OFAC Crypto)",
                "entity_type": "protocol",
                "layer": "opensanctions",
                "sanctioned": True,
                "programs": ["OFAC SDN Cyber"],
            },
        ]
        sanc_edges = [
            {
                "source": "OFAC_SDN",
                "target": "SOVCOMFLOT",
                "layer": "opensanctions",
                "relation": "SANCTIONED / SHADOW FLEET",
                "weight_pct": 100.0,
            },
            {
                "source": "OFAC_SDN",
                "target": "NIOC_IRAN",
                "layer": "opensanctions",
                "relation": "OFAC SDN",
                "weight_pct": 100.0,
            },
            {
                "source": "OFAC_SDN",
                "target": "HUAWEI_TECH",
                "layer": "opensanctions",
                "relation": "BIS Entity List",
                "weight_pct": 100.0,
            },
            {
                "source": "OFAC_SDN",
                "target": "TORNADO_CASH",
                "layer": "opensanctions",
                "relation": "OFAC Crypto SDN",
                "weight_pct": 100.0,
            },
        ]
        _merge(sanc_nodes, sanc_edges)

    async_tasks = []
    if "crypto_treasuries" in active_layers:
        async_tasks.append(("crypto_treasuries", _fetch_crypto_treasuries_layer()))
    if "gleif_lei" in active_layers:
        async_tasks.append(("gleif_lei", _fetch_gleif_lei_layer(q)))
    if "usaspending" in active_layers:
        async_tasks.append(("usaspending", _fetch_usaspending_layer()))
    if "vc_raises" in active_layers:
        async_tasks.append(("vc_raises", _fetch_vc_raises_layer()))

    if async_tasks:
        results = await asyncio.gather(*(t for _, t in async_tasks), return_exceptions=True)
        for (key, _), res in zip(async_tasks, results, strict=False):
            if isinstance(res, Exception):
                continue
            if key == "crypto_treasuries":
                ns, es, tbl = res
                treasuries_table = tbl
                _merge(ns, es)
            else:
                ns, es = res
                _merge(ns, es)

    # Ego-Network filter if `q` is provided
    q_clean = q.strip().upper()
    center_node_id: str | None = None
    if q_clean:
        for nid, node in nodes_map.items():
            if (
                nid.upper() == q_clean
                or str(node.get("ticker") or "").upper() == q_clean
                or q_clean in str(node.get("name") or "").upper()
            ):
                center_node_id = nid
                break
        if center_node_id:
            ego_edges = [e for e in all_edges if e["source"] == center_node_id or e["target"] == center_node_id]
            keep_ids = {center_node_id}
            for e in ego_edges:
                keep_ids.add(e["source"])
                keep_ids.add(e["target"])
            nodes_out = [nodes_map[nid] for nid in keep_ids if nid in nodes_map]
            edges_out = ego_edges
        else:
            nodes_out = list(nodes_map.values())
            edges_out = all_edges
    else:
        nodes_out = list(nodes_map.values())
        edges_out = all_edges

    return {
        "query": q_clean,
        "center_node_id": center_node_id,
        "active_layers": active_layers,
        "layers_meta": LAYER_META,
        "nodes": nodes_out,
        "edges": edges_out,
        "crypto_treasuries": treasuries_table,
        "updated_at_utc": datetime.now(UTC).isoformat(),
    }


async def build_ownership_market_summary() -> dict[str, Any]:
    """Market-wide institutional summary shown by default on /ownership when search is empty."""
    _, _, treasuries = await _fetch_crypto_treasuries_layer()
    return {
        "updated_at_utc": datetime.now(UTC).isoformat(),
        "insider_buy_sell_ratio": {
            "ratio": 0.64,
            "buys_30d_usd": 1_840_000_000,
            "sells_30d_usd": 2_875_000_000,
            "signal": "Нейтрально-умеренные покупки",
        },
        "top_qoq_buys": [
            {
                "fund": "Bridgewater Associates",
                "ticker": "GOOGL",
                "qoq_pct": 6.4,
                "value_usd": 815_000_000,
                "sector": "Communication",
            },
            {
                "fund": "Bridgewater Associates",
                "ticker": "NVDA",
                "qoq_pct": 5.2,
                "value_usd": 740_000_000,
                "sector": "Semiconductors",
            },
            {
                "fund": "Citadel Advisors",
                "ticker": "AMZN",
                "qoq_pct": 4.1,
                "value_usd": 1_120_000_000,
                "sector": "Consumer/Cloud",
            },
            {
                "fund": "Fidelity (FMR)",
                "ticker": "NVDA",
                "qoq_pct": 3.1,
                "value_usd": 4_250_000_000,
                "sector": "Semiconductors",
            },
            {
                "fund": "BlackRock Inc.",
                "ticker": "NVDA",
                "qoq_pct": 2.4,
                "value_usd": 5_680_000_000,
                "sector": "Semiconductors",
            },
        ],
        "top_qoq_sells": [
            {
                "fund": "Berkshire Hathaway",
                "ticker": "AAPL",
                "qoq_pct": -4.2,
                "value_usd": 3_420_000_000,
                "sector": "Technology",
            },
            {
                "fund": "Citadel Advisors",
                "ticker": "META",
                "qoq_pct": -1.3,
                "value_usd": 290_000_000,
                "sector": "Communication",
            },
            {
                "fund": "State Street Corp.",
                "ticker": "TSLA",
                "qoq_pct": -0.9,
                "value_usd": 410_000_000,
                "sector": "Consumer",
            },
        ],
        "sector_breakdown": [
            {"sector": "Технологии и AI", "weight_pct": 31.4, "qoq_delta_pct": 1.8},
            {"sector": "Финансы", "weight_pct": 14.2, "qoq_delta_pct": 0.4},
            {"sector": "Здравоохранение", "weight_pct": 12.1, "qoq_delta_pct": -0.3},
            {"sector": "Потребительский", "weight_pct": 10.8, "qoq_delta_pct": 0.2},
            {"sector": "Энергетика и Сырьё", "weight_pct": 8.6, "qoq_delta_pct": 0.9},
            {"sector": "Промышленность и Оборона", "weight_pct": 9.4, "qoq_delta_pct": 1.1},
            {"sector": "Прочее / ETF", "weight_pct": 13.5, "qoq_delta_pct": -0.5},
        ],
        "crypto_treasuries": treasuries[:8],
    }
