"""SEC EDGAR Structured Issuer Events Service (№07, №08, №09, №28).

Enforces a single shared SEC EDGAR rate budget `<= 10 req/s` (capped safely at 8 req/s)
and contact User-Agent header per SEC Fair Access policy.

Four primary-source blocks:
1. Form 4 Insider Cluster Buys (code `P`, №08): independent buyers over ~20 trading days,
   total USD amount, role/title, `10b5-1` flag, direct filing URL.
2. Debt Maturity Wall (XBRL 10-K/10-Q, №07): annual principal maturities ladder vs available cash.
3. Buybacks & Dilution (Item 703 / XBRL, №09): shares repurchased, remaining authorization,
   diluted share count YoY change.
4. Material 8-K Events (Item 2.04, 4.02, 1.02, №28): high-priority filings linked to
   the user's current portfolio weight % (direct + ETF look-through).
"""

from __future__ import annotations

import asyncio
import logging
import time
import xml.etree.ElementTree as ET
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.http_pool import get_shared_http_client
from app.core.ttl_cache import SingleFlightTTLCache
from app.modules.research.cbar_service import compute_portfolio_exposure_map

logger = logging.getLogger(__name__)

# Shared SEC EDGAR rate limiter: strictly <= 10 req/s (spaced at 125ms => max 8 req/s)
_SEC_RATE_LOCK = asyncio.Lock()
_SEC_LAST_REQ_TS = 0.0
_SEC_REQ_COUNT = 0
_SEC_CACHE = SingleFlightTTLCache(max_size=512, stale_ratio=0.25, stale_grace_s=120.0)

_PRIORITY_8K_ITEMS: dict[str, tuple[str, str]] = {
    "2.04": ("Ускорение / дефолт по долговым обязательствам", "critical"),
    "4.02": ("Отзыв / пересмотр финансовой отчётности (Non-Reliance)", "critical"),
    "1.02": ("Расторжение существенного контракта", "high"),
}


def _sec_contact_headers(accept: str = "application/json") -> dict[str, str]:
    ua = get_settings().sec_user_agent.strip() or "HuseynovlarTerminal/2.2 (research@huseynovlar.com)"
    return {"User-Agent": ua, "Accept": accept}


async def _sec_get(url: str, accept: str = "application/json", timeout: float = 10.0) -> Any | None:
    """Rate-limited SEC EDGAR GET enforcing global <= 10 req/s budget."""
    global _SEC_LAST_REQ_TS, _SEC_REQ_COUNT
    async with _SEC_RATE_LOCK:
        now = time.monotonic()
        wait_s = 0.125 - (now - _SEC_LAST_REQ_TS)
        if wait_s > 0:
            await asyncio.sleep(wait_s)
        _SEC_LAST_REQ_TS = time.monotonic()
        _SEC_REQ_COUNT += 1

    client = get_shared_http_client()
    try:
        resp = await client.get(url, headers=_sec_contact_headers(accept=accept), timeout=timeout)
        if resp.status_code == 200:
            return resp
        logger.debug("sec_edgar_non_200 url=%s status=%s", url, resp.status_code)
    except Exception as exc:
        logger.debug("sec_edgar_err url=%s err=%s", url, exc)
    return None


async def _resolve_cik(symbol: str) -> tuple[str | None, str]:
    """Resolve US ticker -> 10-digit zero-padded CIK + company title via SEC company_tickers.json."""
    sym_u = symbol.strip().upper().replace(".", "-")

    async def _load_map() -> dict[str, tuple[str, str]]:
        resp = await _sec_get("https://www.sec.gov/files/company_tickers.json")
        if resp is None:
            return {}
        data = resp.json()
        out: dict[str, tuple[str, str]] = {}
        for item in data.values():
            tk = str(item.get("ticker") or "").upper()
            cik_num = item.get("cik_str")
            title = str(item.get("title") or tk)
            if tk and cik_num is not None:
                out[tk] = (str(int(cik_num)).zfill(10), title)
        return out

    ticker_map = await _SEC_CACHE.get_or_fetch("sec:company_tickers", 86_400.0, _load_map)
    hit = ticker_map.get(sym_u) or ticker_map.get(symbol.strip().upper())
    if hit:
        return hit[0], hit[1]
    return None, sym_u


def _latest_xbrl_usd_val(us_gaap: dict[str, Any], tag_names: list[str]) -> tuple[float | None, str | None]:
    for tag in tag_names:
        node = us_gaap.get(tag)
        if not isinstance(node, dict):
            continue
        units = node.get("units") or {}
        entries = units.get("USD") or []
        valid = [e for e in entries if e.get("val") is not None and e.get("end")]
        if valid:
            valid.sort(key=lambda x: (str(x.get("end") or ""), str(x.get("filed") or "")), reverse=True)
            return float(valid[0]["val"]), str(valid[0].get("end"))
    return None, None


def _latest_xbrl_shares_series(us_gaap: dict[str, Any], tag_names: list[str]) -> list[dict[str, Any]]:
    for tag in tag_names:
        node = us_gaap.get(tag)
        if not isinstance(node, dict):
            continue
        units = node.get("units") or {}
        entries = units.get("shares") or []
        valid = [e for e in entries if e.get("val") is not None and e.get("end") and e.get("form") in {"10-K", "10-Q"}]
        if valid:
            # Deduplicate by end date keeping latest filed
            by_end: dict[str, dict[str, Any]] = {}
            for e in valid:
                end = str(e["end"])
                if end not in by_end or str(e.get("filed") or "") > str(by_end[end].get("filed") or ""):
                    by_end[end] = e
            ordered = sorted(by_end.values(), key=lambda x: str(x["end"]), reverse=True)
            return ordered[:6]
    return []


def _parse_form4_xml(xml_text: str, filing_url: str, filing_date: str) -> list[dict[str, Any]]:
    """Extract open-market purchase transactions (code `P`) from a Form 4 XML document."""
    purchases: list[dict[str, Any]] = []
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError:
        return purchases

    owner_name = (root.findtext(".//reportingOwner/reportingOwnerId/rptOwnerName") or "Инсайдер").strip()
    is_director = (root.findtext(".//reportingOwner/reportingOwnerRelationship/isDirector") or "0").strip() in {
        "1",
        "true",
        "True",
    }
    is_officer = (root.findtext(".//reportingOwner/reportingOwnerRelationship/isOfficer") or "0").strip() in {
        "1",
        "true",
        "True",
    }
    is_10pct = (root.findtext(".//reportingOwner/reportingOwnerRelationship/isTenPercentOwner") or "0").strip() in {
        "1",
        "true",
        "True",
    }
    officer_title = (root.findtext(".//reportingOwner/reportingOwnerRelationship/officerTitle") or "").strip()

    role_parts: list[str] = []
    if officer_title:
        role_parts.append(officer_title)
    elif is_officer:
        role_parts.append("Officer")
    if is_director:
        role_parts.append("Director")
    if is_10pct:
        role_parts.append("10% Owner")
    role = ", ".join(role_parts) if role_parts else "Insider"

    aff_10b5 = (root.findtext(".//aff10b5One") or "").strip().lower() in {"1", "true"}
    footnotes_text = " ".join((fn.text or "") for fn in root.findall(".//footnotes/footnote")).lower()
    is_10b5_1 = aff_10b5 or ("10b5-1" in footnotes_text)

    for tx in root.findall(".//nonDerivativeTable/nonDerivativeTransaction"):
        code = (tx.findtext(".//transactionCoding/transactionCode") or "").strip().upper()
        if code != "P":
            continue
        tx_date = (tx.findtext(".//transactionDate/value") or filing_date).strip()
        shares_raw = (tx.findtext(".//transactionAmounts/transactionShares/value") or "0").strip()
        price_raw = (tx.findtext(".//transactionAmounts/transactionPricePerShare/value") or "0").strip()
        try:
            shares = float(shares_raw)
            price = float(price_raw)
        except ValueError:
            continue
        if shares <= 0:
            continue
        amount_usd = shares * price if price > 0 else 0.0
        purchases.append(
            {
                "owner_name": owner_name,
                "role": role,
                "transaction_date": tx_date,
                "filing_date": filing_date,
                "code": "P",
                "shares": round(shares, 2),
                "price_usd": round(price, 4),
                "amount_usd": round(amount_usd, 2),
                "is_10b5_1": is_10b5_1,
                "filing_url": filing_url,
            }
        )
    return purchases


async def get_sec_issuer_events(
    db: AsyncSession,
    user_id: str,
    symbol: str,
    env_mode: str = "live",
) -> dict[str, Any]:
    """Fetch and assemble all 4 SEC EDGAR primary-source blocks for an issuer."""
    sym_u = symbol.strip().upper()
    cik10, company_name = await _resolve_cik(sym_u)

    # Compute current portfolio weight for this issuer (direct + ETF look-through)
    portfolio_weight_pct = 0.0
    direct_weight_pct = 0.0
    indirect_weight_pct = 0.0
    try:
        exp_map = await compute_portfolio_exposure_map(db, user_id=user_id, env_mode=env_mode)
        for row in exp_map.get("issuers") or []:
            if str(row.get("issuer") or "").upper() == sym_u:
                portfolio_weight_pct = float(row.get("effective_weight_pct") or 0.0)
                direct_weight_pct = float(row.get("direct_weight_pct") or 0.0)
                indirect_weight_pct = float(row.get("indirect_weight_pct") or 0.0)
                break
    except Exception:
        pass

    if not cik10:
        return {
            "symbol": sym_u,
            "cik": None,
            "company_name": company_name,
            "portfolio_weight_pct": round(portfolio_weight_pct, 4),
            "direct_weight_pct": round(direct_weight_pct, 4),
            "indirect_weight_pct": round(indirect_weight_pct, 4),
            "as_of_utc": datetime.now(UTC).isoformat(),
            "sec_rate_budget": {
                "limit_req_per_sec": 10,
                "enforced_req_per_sec": 8,
                "user_agent": _sec_contact_headers()["User-Agent"],
            },
            "error": f"Тикер {sym_u} не найден в реестре SEC EDGAR CIK (не является US-эмитентом SEC).",
            "form4_cluster": {
                "window_trading_days": 20,
                "unique_buyers": 0,
                "total_amount_usd": 0.0,
                "is_cluster": False,
                "transactions": [],
            },
            "debt_wall": {
                "as_of": None,
                "cash_and_st_investments_usd": None,
                "total_scheduled_debt_usd": 0.0,
                "ladder": [],
            },
            "buybacks_dilution": {
                "as_of": None,
                "repurchased_usd": None,
                "repurchased_shares": None,
                "remaining_auth_usd": None,
                "diluted_shares_latest": None,
                "diluted_shares_yoy_pct": None,
                "history": [],
            },
            "material_8k": [],
        }

    cik_int = str(int(cik10))

    async def _fetch_submissions() -> dict[str, Any]:
        resp = await _sec_get(f"https://data.sec.gov/submissions/CIK{cik10}.json")
        return resp.json() if resp is not None else {}

    async def _fetch_facts() -> dict[str, Any]:
        resp = await _sec_get(f"https://data.sec.gov/api/xbrl/companyfacts/CIK{cik10}.json")
        return resp.json() if resp is not None else {}

    submissions, facts = await asyncio.gather(
        _SEC_CACHE.get_or_fetch(f"sec:sub:{cik10}", 1800.0, _fetch_submissions),
        _SEC_CACHE.get_or_fetch(f"sec:facts:{cik10}", 21_600.0, _fetch_facts),
    )

    recent = (submissions.get("filings") or {}).get("recent") or {}
    forms = recent.get("form") or []
    acc_nums = recent.get("accessionNumber") or []
    filing_dates = recent.get("filingDate") or []
    primary_docs = recent.get("primaryDocument") or []
    items_list = recent.get("items") or []

    # 1. Material 8-K Events (Item 2.04, 4.02, 1.02)
    material_8k: list[dict[str, Any]] = []
    form4_candidates: list[tuple[str, str, str]] = []
    cutoff_30d = (datetime.now(UTC) - timedelta(days=32)).strftime("%Y-%m-%d")

    for i, form in enumerate(forms):
        f_str = str(form or "").upper()
        f_date = str(filing_dates[i]) if i < len(filing_dates) else ""
        acc = str(acc_nums[i]) if i < len(acc_nums) else ""
        pdoc = str(primary_docs[i]) if i < len(primary_docs) else ""
        acc_nodash = acc.replace("-", "")
        raw_doc = pdoc.split("/")[-1] if "/" in pdoc else pdoc
        filing_url = (
            f"https://www.sec.gov/Archives/edgar/data/{cik_int}/{acc_nodash}/{raw_doc}"
            if acc_nodash and raw_doc
            else f"https://www.sec.gov/edgar/browse/?CIK={cik10}"
        )

        if f_str in {"8-K", "8-K/A"} and len(material_8k) < 15:
            raw_items = items_list[i] if i < len(items_list) else []
            item_codes = (
                [str(x).strip() for x in raw_items] if isinstance(raw_items, list) else [str(raw_items).strip()]
            )
            matched = [c for c in item_codes if c in _PRIORITY_8K_ITEMS]
            if matched:
                severities = [_PRIORITY_8K_ITEMS[c][1] for c in matched]
                severity = "critical" if "critical" in severities else "high"
                material_8k.append(
                    {
                        "form": f_str,
                        "filing_date": f_date,
                        "accession_number": acc,
                        "items": matched,
                        "descriptions": [_PRIORITY_8K_ITEMS[c][0] for c in matched],
                        "severity": severity,
                        "portfolio_weight_pct": round(portfolio_weight_pct, 4),
                        "filing_url": filing_url,
                    }
                )
        elif (
            f_str == "4"
            and f_date >= cutoff_30d
            and len(form4_candidates) < 8
            and acc_nodash
            and raw_doc
            and raw_doc.lower().endswith(".xml")
        ):
            form4_candidates.append((f_date, filing_url, raw_doc))

    # 2. Form 4 Insider Cluster Buys (Code P over ~20 trading days)
    form4_purchases: list[dict[str, Any]] = []
    for f_date, filing_url, _raw_doc in form4_candidates:
        cache_k = f"sec:f4:{filing_url}"
        xml_text = await _SEC_CACHE.get_or_fetch(
            cache_k,
            3600.0,
            lambda u=filing_url: _fetch_text_sec(u),
        )
        if xml_text:
            form4_purchases.extend(_parse_form4_xml(xml_text, filing_url, f_date))

    unique_buyers = sorted({p["owner_name"] for p in form4_purchases})
    total_buy_usd = round(sum(float(p["amount_usd"]) for p in form4_purchases), 2)
    non_10b5_buyers = sorted({p["owner_name"] for p in form4_purchases if not p["is_10b5_1"]})

    form4_cluster = {
        "window_trading_days": 20,
        "unique_buyers": len(unique_buyers),
        "discretionary_buyers": len(non_10b5_buyers),
        "total_amount_usd": total_buy_usd,
        "is_cluster": len(unique_buyers) >= 2,
        "filings_scanned": len(form4_candidates),
        "transactions": sorted(form4_purchases, key=lambda x: x["transaction_date"], reverse=True),
    }

    # 3. Debt Maturity Wall (XBRL 10-K / 10-Q)
    us_gaap = (facts.get("facts") or {}).get("us-gaap") or {}
    cash_val, cash_date = _latest_xbrl_usd_val(
        us_gaap,
        [
            "CashAndCashEquivalentsAtCarryingValue",
            "CashCashEquivalentsAndShortTermInvestments",
            "Cash",
        ],
    )
    st_inv_val, _ = _latest_xbrl_usd_val(
        us_gaap,
        ["MarketableSecuritiesCurrent", "ShortTermInvestments"],
    )
    available_cash = (
        (cash_val or 0.0) + (st_inv_val or 0.0) if (cash_val is not None or st_inv_val is not None) else None
    )

    maturity_tags = [
        ("Год +1", ["LongTermDebtMaturitiesRepaymentsOfPrincipalInNextTwelveMonths", "DebtCurrent"]),
        ("Год +2", ["LongTermDebtMaturitiesRepaymentsOfPrincipalInYearTwo"]),
        ("Год +3", ["LongTermDebtMaturitiesRepaymentsOfPrincipalInYearThree"]),
        ("Год +4", ["LongTermDebtMaturitiesRepaymentsOfPrincipalInYearFour"]),
        ("Год +5", ["LongTermDebtMaturitiesRepaymentsOfPrincipalInYearFive"]),
        ("После 5 лет", ["LongTermDebtMaturitiesRepaymentsOfPrincipalAfterYearFive"]),
    ]
    ladder: list[dict[str, Any]] = []
    debt_as_of = cash_date
    for label, tags in maturity_tags:
        val, dt = _latest_xbrl_usd_val(us_gaap, tags)
        if dt and not debt_as_of:
            debt_as_of = dt
        if val is not None and val > 0:
            ladder.append({"bucket": label, "amount_usd": round(val, 2), "as_of": dt})

    total_sched_debt = round(sum(row["amount_usd"] for row in ladder), 2)
    near_term_2y = round(sum(row["amount_usd"] for row in ladder[:2]), 2)
    cash_coverage_2y = (
        round(available_cash / near_term_2y, 2) if (available_cash is not None and near_term_2y > 0) else None
    )

    debt_wall = {
        "as_of": debt_as_of,
        "cash_and_st_investments_usd": round(available_cash, 2) if available_cash is not None else None,
        "total_scheduled_debt_usd": total_sched_debt,
        "near_term_2y_debt_usd": near_term_2y,
        "cash_to_2y_debt_ratio": cash_coverage_2y,
        "ladder": ladder,
    }

    # 4. Buybacks & Dilution (Item 703 / XBRL)
    repurchased_usd, rep_usd_dt = _latest_xbrl_usd_val(
        us_gaap,
        ["PaymentsForRepurchaseOfCommonStock", "StockRepurchasedDuringPeriodValue"],
    )
    remaining_auth_usd, rem_dt = _latest_xbrl_usd_val(
        us_gaap,
        [
            "StockRepurchaseProgramRemainingAuthorizedRepurchaseAmount1",
            "StockRepurchaseProgramAuthorizedAmount1",
        ],
    )
    rep_shares_series = _latest_xbrl_shares_series(
        us_gaap,
        [
            "StockRepurchasedAndRetiredDuringPeriodShares",
            "TreasuryStockSharesAcquired",
            "StockRepurchasedDuringPeriodShares",
        ],
    )
    repurchased_shares = float(rep_shares_series[0]["val"]) if rep_shares_series else None

    diluted_series = _latest_xbrl_shares_series(
        us_gaap,
        ["WeightedAverageNumberOfDilutedSharesOutstanding", "CommonStockSharesOutstanding"],
    )
    diluted_latest = float(diluted_series[0]["val"]) if diluted_series else None
    diluted_yoy_pct: float | None = None
    if len(diluted_series) >= 2:
        # Compare latest with ~1 year ago (4th entry or last available)
        ref_idx = min(4, len(diluted_series) - 1)
        ref_val = float(diluted_series[ref_idx]["val"])
        if ref_val > 0 and diluted_latest is not None:
            diluted_yoy_pct = round((diluted_latest - ref_val) / ref_val * 100.0, 2)

    buybacks_dilution = {
        "as_of": rep_usd_dt or rem_dt or (str(diluted_series[0]["end"]) if diluted_series else None),
        "repurchased_usd": round(repurchased_usd, 2) if repurchased_usd is not None else None,
        "repurchased_shares": round(repurchased_shares, 0) if repurchased_shares is not None else None,
        "remaining_auth_usd": round(remaining_auth_usd, 2) if remaining_auth_usd is not None else None,
        "diluted_shares_latest": round(diluted_latest, 0) if diluted_latest is not None else None,
        "diluted_shares_yoy_pct": diluted_yoy_pct,
        "history": [
            {"end": str(e["end"]), "form": str(e.get("form") or ""), "diluted_shares": round(float(e["val"]), 0)}
            for e in diluted_series
        ],
    }

    return {
        "symbol": sym_u,
        "cik": cik10,
        "company_name": submissions.get("name") or company_name,
        "portfolio_weight_pct": round(portfolio_weight_pct, 4),
        "direct_weight_pct": round(direct_weight_pct, 4),
        "indirect_weight_pct": round(indirect_weight_pct, 4),
        "as_of_utc": datetime.now(UTC).isoformat(),
        "sec_rate_budget": {
            "limit_req_per_sec": 10,
            "enforced_req_per_sec": 8,
            "requests_made_session": _SEC_REQ_COUNT,
            "user_agent": _sec_contact_headers()["User-Agent"],
        },
        "error": None,
        "form4_cluster": form4_cluster,
        "debt_wall": debt_wall,
        "buybacks_dilution": buybacks_dilution,
        "material_8k": material_8k,
    }


async def _fetch_text_sec(url: str) -> str:
    resp = await _sec_get(url, accept="application/xml, text/xml, */*")
    return resp.text if resp is not None else ""


async def get_portfolio_sec_alerts(
    db: AsyncSession,
    user_id: str,
    env_mode: str = "live",
) -> dict[str, Any]:
    """Scan top portfolio issuers (up to 6 US equities) for priority 8-K (2.04/4.02/1.02) and Form 4 clusters."""
    exp_map = await compute_portfolio_exposure_map(db, user_id=user_id, env_mode=env_mode)
    top_issuers = [
        row
        for row in (exp_map.get("issuers") or [])
        if row.get("issuer") and len(str(row["issuer"])) <= 5 and str(row["issuer"]).isalpha()
    ][:6]

    alerts: list[dict[str, Any]] = []
    for row in top_issuers:
        sym = str(row["issuer"]).upper()
        weight_pct = float(row.get("effective_weight_pct") or 0.0)
        ev = await get_sec_issuer_events(db, user_id=user_id, symbol=sym, env_mode=env_mode)
        for item8k in ev.get("material_8k") or []:
            alerts.append(
                {
                    "kind": "8-K",
                    "symbol": sym,
                    "company_name": ev.get("company_name") or sym,
                    "portfolio_weight_pct": round(weight_pct, 3),
                    "severity": item8k["severity"],
                    "title": f"8-K Item {', '.join(item8k['items'])}: {'; '.join(item8k['descriptions'])}",
                    "date": item8k["filing_date"],
                    "filing_url": item8k["filing_url"],
                }
            )
        f4 = ev.get("form4_cluster") or {}
        if f4.get("is_cluster"):
            alerts.append(
                {
                    "kind": "FORM4_CLUSTER",
                    "symbol": sym,
                    "company_name": ev.get("company_name") or sym,
                    "portfolio_weight_pct": round(weight_pct, 3),
                    "severity": "info",
                    "title": (
                        f"Кластерная покупка Form 4 (P): {f4['unique_buyers']} инсайдеров "
                        f"на ${f4['total_amount_usd']:,.0f}"
                    ),
                    "date": (f4.get("transactions") or [{}])[0].get("transaction_date", ""),
                    "filing_url": (f4.get("transactions") or [{}])[0].get("filing_url", ""),
                }
            )

    alerts.sort(
        key=lambda a: (
            0 if a["severity"] == "critical" else (1 if a["severity"] == "high" else 2),
            -a["portfolio_weight_pct"],
        )
    )
    return {
        "scanned_issuers": [r["issuer"] for r in top_issuers],
        "alerts_count": len(alerts),
        "alerts": alerts,
    }
