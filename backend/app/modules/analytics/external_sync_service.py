"""Read-Only External Broker & Crypto Exchange Auto-Sync Service (IBKR Flex, Alpaca, Binance, Bybit, OKX).

All user credentials are stored encrypted in PostgreSQL using AES-256-GCM (VAULT_MASTER_KEY)
and decrypted strictly in-memory during sync. Zero hardcoded API keys.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import logging
import time
import xml.etree.ElementTree as ET
from datetime import UTC, datetime
from typing import Any
from urllib.parse import urlencode

import httpx
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings, get_settings
from app.core.crypto import decrypt_secret
from app.core.database import get_session_factory
from app.core.ws_hub import ws_hub
from app.db.models import ManualCashflow, ManualPortfolio, ManualPosition
from app.modules.options.providers import parse_deribit_instrument_name, parse_occ_symbol
from app.modules.pro_analytics.etf_catalog import ALL_ETF_SYMBOLS

logger = logging.getLogger(__name__)

_STABLECOINS = {"USD", "USDT", "USDC", "BUSD", "FDUSD", "DAI", "TUSD", "PYUSD"}
_COMMON_ETFS = set(ALL_ETF_SYMBOLS) | {"ARKK"}
_SYNC_PROVIDERS = {"IBKR", "ALPACA", "DERIBIT", "BINANCE", "BYBIT", "OKX"}


def _guess_asset_class(symbol: str, raw_class: str = "") -> str:
    rc = raw_class.strip().lower()
    if rc in ("option", "opt", "us_option"):
        return "option"
    if rc in ("crypto", "cryptocurrency"):
        return "crypto"
    if rc in ("bond", "fixed_income", "bill"):
        return "bond"
    if rc in ("etf", "fund") or symbol.upper() in _COMMON_ETFS:
        return "etf"
    return "equity"


async def _sync_ibkr_flex(
    http: httpx.AsyncClient, flex_token: str, query_id: str
) -> tuple[list[dict[str, Any]], float, list[dict[str, Any]]]:
    """Fetch positions, cash balance, and dividends from Interactive Brokers Flex Web Service (Read-Only)."""
    send_resp = await http.get(
        "https://gdcdyn.interactivebrokers.com/Universal/servlet/FlexStatementService.SendRequest",
        params={"t": flex_token, "q": query_id, "v": "3"},
        timeout=20.0,
    )
    if send_resp.status_code != 200:
        raise RuntimeError(f"IBKR Flex SendRequest HTTP {send_resp.status_code}")

    root = ET.fromstring(send_resp.text)
    status_el = root.find("Status")
    if status_el is None or (status_el.text or "").strip().lower() != "success":
        err = (root.findtext("ErrorMessage") or "IBKR Flex error").strip()
        raise RuntimeError(f"IBKR Flex: {err}")
    ref_code = (root.findtext("ReferenceCode") or "").strip()
    base_url = (
        root.findtext("Url")
        or "https://gdcdyn.interactivebrokers.com/Universal/servlet/FlexStatementService.GetStatement"
    ).strip()
    if not ref_code:
        raise RuntimeError("IBKR Flex: пустой ReferenceCode")

    # Poll statement up to 3 times (IBKR generates XML asynchronously)
    stmt_xml = ""
    for _ in range(3):
        await asyncio.sleep(1.5)
        get_resp = await http.get(base_url, params={"q": ref_code, "t": flex_token, "v": "3"}, timeout=25.0)
        if get_resp.status_code == 200 and "<FlexQueryResponse" in get_resp.text:
            stmt_xml = get_resp.text
            break
    if not stmt_xml:
        raise RuntimeError("IBKR Flex: отчёт ещё не готов, повторите синхронизацию через минуту")

    doc = ET.fromstring(stmt_xml)
    positions: list[dict[str, Any]] = []
    for node in doc.iter("OpenPosition"):
        sym = (node.attrib.get("symbol") or "").strip().upper()
        raw_qty = float(node.attrib.get("position") or 0.0)
        qty = abs(raw_qty)
        if not sym or qty <= 0:
            continue
        mark = float(node.attrib.get("markPrice") or 0.0)
        cost_px = float(node.attrib.get("costBasisPrice") or mark or 1.0)
        cat = (node.attrib.get("assetCategory") or "").upper()
        if cat == "OPT":
            put_call = (node.attrib.get("putCall") or "C").upper()
            exp_raw = (node.attrib.get("expiry") or "").strip()
            exp_iso = f"{exp_raw[:4]}-{exp_raw[4:6]}-{exp_raw[6:8]}" if len(exp_raw) == 8 else exp_raw
            und = (node.attrib.get("underlyingSymbol") or sym.split()[0]).strip().upper()
            strike_val = float(node.attrib.get("strike") or 0.0) or None
            mult_val = float(node.attrib.get("multiplier") or 100.0)
            positions.append(
                {
                    "symbol": sym,
                    "asset_class": "option",
                    "quantity": qty,
                    "avg_price": cost_px if cost_px > 0 else mark,
                    "current_price": mark if mark > 0 else cost_px,
                    "underlying_symbol": und,
                    "contract_symbol": sym,
                    "option_type": "put" if put_call.startswith("P") else "call",
                    "side": "short" if raw_qty < 0 else "long",
                    "strike": strike_val,
                    "expiration_date": exp_iso,
                    "multiplier": mult_val,
                    "avg_premium": cost_px if cost_px > 0 else mark,
                    "realized_pnl_usd": 0.0,
                    "notes": "IBKR Flex (OPT)",
                }
            )
        else:
            positions.append(
                {
                    "symbol": sym,
                    "asset_class": _guess_asset_class(
                        sym, "bond" if cat == "BOND" else ("etf" if cat == "FUND" else "")
                    ),
                    "quantity": qty,
                    "avg_price": cost_px if cost_px > 0 else mark,
                    "current_price": mark if mark > 0 else cost_px,
                    "realized_pnl_usd": 0.0,
                    "notes": f"IBKR Flex ({cat or 'STK'})",
                }
            )

    cash_usd = 0.0
    for cnode in doc.iter("CashReportCurrency"):
        if (cnode.attrib.get("currency") or "").upper() in ("BASE_SUMMARY", "USD"):
            val = float(cnode.attrib.get("endingCash") or 0.0)
            if val != 0:
                cash_usd = val
                if (cnode.attrib.get("currency") or "").upper() == "BASE_SUMMARY":
                    break

    dividends: list[dict[str, Any]] = []
    for dnode in doc.iter("CashTransaction"):
        ctype = (dnode.attrib.get("type") or "").lower()
        if "dividend" in ctype:
            amt = float(dnode.attrib.get("amount") or 0.0)
            if amt > 0:
                sym = (dnode.attrib.get("symbol") or "").strip().upper()
                dt_raw = (dnode.attrib.get("dateTime") or dnode.attrib.get("reportDate") or "").strip()
                dividends.append({"symbol": sym, "amount_usd": amt, "date_raw": dt_raw})

    return positions, round(cash_usd, 2), dividends


async def _sync_alpaca(
    http: httpx.AsyncClient, api_key: str, api_secret: str, is_paper: bool
) -> tuple[list[dict[str, Any]], float, list[dict[str, Any]]]:
    """Fetch US stocks/ETF/Option positions and cash balance from Alpaca Trading API v2 (Read-Only)."""
    base = "https://paper-api.alpaca.markets" if is_paper else "https://api.alpaca.markets"
    headers = {"APCA-API-KEY-ID": api_key, "APCA-API-SECRET-KEY": api_secret}
    acc_r = await http.get(f"{base}/v2/account", headers=headers, timeout=15.0)
    if acc_r.status_code != 200:
        raise RuntimeError(
            f"Alpaca API HTTP {acc_r.status_code}: проверьте Read-Only API Key/Secret и режим Live/Paper"
        )
    acc_data = acc_r.json() or {}
    cash_usd = float(acc_data.get("cash") or 0.0)

    pos_r = await http.get(f"{base}/v2/positions", headers=headers, timeout=15.0)
    if pos_r.status_code != 200:
        raise RuntimeError(f"Alpaca Positions HTTP {pos_r.status_code}")

    positions: list[dict[str, Any]] = []
    for row in pos_r.json() or []:
        sym = str(row.get("symbol") or "").strip().upper()
        raw_qty = float(row.get("qty") or 0.0)
        qty = abs(raw_qty)
        if not sym or qty <= 0:
            continue
        avg_px = float(row.get("avg_entry_price") or 0.0)
        cur_px = float(row.get("current_price") or avg_px)
        raw_ac = str(row.get("asset_class") or "")
        ac = _guess_asset_class(sym, raw_ac)
        occ = parse_occ_symbol(sym) if (ac == "option" or len(sym) >= 15) else None
        if occ:
            positions.append(
                {
                    "symbol": sym,
                    "asset_class": "option",
                    "quantity": qty,
                    "avg_price": avg_px if avg_px > 0 else cur_px,
                    "current_price": cur_px if cur_px > 0 else avg_px,
                    "underlying_symbol": occ["underlying"],
                    "contract_symbol": sym,
                    "option_type": occ["option_type"],
                    "side": "short" if raw_qty < 0 else "long",
                    "strike": occ["strike"],
                    "expiration_date": occ["expiration_date"],
                    "multiplier": 100.0,
                    "avg_premium": avg_px if avg_px > 0 else cur_px,
                    "realized_pnl_usd": 0.0,
                    "notes": f"Alpaca {'Paper' if is_paper else 'Live'} Option",
                }
            )
        else:
            positions.append(
                {
                    "symbol": sym,
                    "asset_class": ac,
                    "quantity": qty,
                    "avg_price": avg_px if avg_px > 0 else cur_px,
                    "current_price": cur_px if cur_px > 0 else avg_px,
                    "realized_pnl_usd": 0.0,
                    "notes": f"Alpaca {'Paper' if is_paper else 'Live'} Read-Only",
                }
            )
    return positions, round(cash_usd, 2), []


async def _fetch_binance_spot_prices(http: httpx.AsyncClient) -> dict[str, float]:
    for url in ("https://data-api.binance.vision/api/v3/ticker/price", "https://api.binance.com/api/v3/ticker/price"):
        try:
            r = await http.get(url, timeout=10.0)
            if r.status_code == 200:
                out: dict[str, float] = {}
                for row in r.json() or []:
                    s = str(row.get("symbol") or "")
                    if s.endswith("USDT"):
                        out[s[:-4]] = float(row.get("price") or 0.0)
                if out:
                    return out
        except Exception:
            continue
    return {}


async def _sync_binance(
    http: httpx.AsyncClient, api_key: str, api_secret: str
) -> tuple[list[dict[str, Any]], float, list[dict[str, Any]]]:
    """Fetch Binance Spot Read-Only balances and convert to USD."""
    ts = int(time.time() * 1000)
    qs = urlencode({"timestamp": ts, "recvWindow": 10000})
    sig = hmac.new(api_secret.encode("utf-8"), qs.encode("utf-8"), hashlib.sha256).hexdigest()
    r = await http.get(
        f"https://api.binance.com/api/v3/account?{qs}&signature={sig}",
        headers={"X-MBX-APIKEY": api_key},
        timeout=15.0,
    )
    if r.status_code != 200:
        raise RuntimeError(f"Binance Read-Only API HTTP {r.status_code}: проверьте ключ и права Read-Only")
    prices = await _fetch_binance_spot_prices(http)
    positions: list[dict[str, Any]] = []
    cash_usd = 0.0
    for bal in (r.json() or {}).get("balances") or []:
        asset = str(bal.get("asset") or "").strip().upper()
        qty = float(bal.get("free") or 0.0) + float(bal.get("locked") or 0.0)
        if not asset or qty <= 1e-8:
            continue
        if asset in _STABLECOINS:
            cash_usd += qty
            continue
        px = prices.get(asset, 0.0)
        if px * qty < 1.0:
            continue
        positions.append(
            {
                "symbol": f"{asset}USD",
                "asset_class": "crypto",
                "quantity": qty,
                "avg_price": px,
                "current_price": px,
                "realized_pnl_usd": 0.0,
                "notes": "Binance Spot Read-Only",
            }
        )
    return positions, round(cash_usd, 2), []


async def _sync_bybit(
    http: httpx.AsyncClient, api_key: str, api_secret: str
) -> tuple[list[dict[str, Any]], float, list[dict[str, Any]]]:
    """Fetch Bybit v5 Unified Account Read-Only balances."""
    ts = str(int(time.time() * 1000))
    recv_win = "10000"
    query = "accountType=UNIFIED"
    pre_sign = f"{ts}{api_key}{recv_win}{query}"
    sig = hmac.new(api_secret.encode("utf-8"), pre_sign.encode("utf-8"), hashlib.sha256).hexdigest()
    r = await http.get(
        f"https://api.bybit.com/v5/account/wallet-balance?{query}",
        headers={
            "X-BAPI-API-KEY": api_key,
            "X-BAPI-SIGN": sig,
            "X-BAPI-TIMESTAMP": ts,
            "X-BAPI-RECV-WINDOW": recv_win,
        },
        timeout=15.0,
    )
    if r.status_code != 200:
        raise RuntimeError(f"Bybit Read-Only API HTTP {r.status_code}")
    data = r.json() or {}
    if int(data.get("retCode", -1)) != 0:
        raise RuntimeError(f"Bybit API: {data.get('retMsg', 'auth error')}")

    positions: list[dict[str, Any]] = []
    cash_usd = 0.0
    for acc in (data.get("result") or {}).get("list") or []:
        for coin in acc.get("coin") or []:
            sym = str(coin.get("coin") or "").strip().upper()
            qty = float(coin.get("walletBalance") or 0.0)
            usd_val = float(coin.get("usdValue") or 0.0)
            if not sym or qty <= 1e-8 or usd_val < 1.0:
                continue
            if sym in _STABLECOINS:
                cash_usd += usd_val
                continue
            px = usd_val / qty if qty > 0 else 0.0
            positions.append(
                {
                    "symbol": f"{sym}USD",
                    "asset_class": "crypto",
                    "quantity": qty,
                    "avg_price": px,
                    "current_price": px,
                    "realized_pnl_usd": 0.0,
                    "notes": "Bybit Unified Read-Only",
                }
            )
    return positions, round(cash_usd, 2), []


async def _sync_okx(
    http: httpx.AsyncClient, api_key: str, api_secret: str, passphrase: str
) -> tuple[list[dict[str, Any]], float, list[dict[str, Any]]]:
    """Fetch OKX v5 Read-Only account balances."""
    ts = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    path = "/api/v5/account/balance"
    pre_sign = f"{ts}GET{path}"
    digest = hmac.new(api_secret.encode("utf-8"), pre_sign.encode("utf-8"), hashlib.sha256).digest()
    sig = base64.b64encode(digest).decode("ascii")
    r = await http.get(
        f"https://www.okx.com{path}",
        headers={
            "OK-ACCESS-KEY": api_key,
            "OK-ACCESS-SIGN": sig,
            "OK-ACCESS-TIMESTAMP": ts,
            "OK-ACCESS-PASSPHRASE": passphrase,
        },
        timeout=15.0,
    )
    if r.status_code != 200:
        raise RuntimeError(f"OKX Read-Only API HTTP {r.status_code}")
    data = r.json() or {}
    if str(data.get("code")) != "0":
        raise RuntimeError(f"OKX API: {data.get('msg', 'auth error')}")

    positions: list[dict[str, Any]] = []
    cash_usd = 0.0
    for acc in data.get("data") or []:
        for det in acc.get("details") or []:
            sym = str(det.get("ccy") or "").strip().upper()
            qty = float(det.get("eq") or 0.0)
            usd_val = float(det.get("eqUsd") or 0.0)
            if not sym or qty <= 1e-8 or usd_val < 1.0:
                continue
            if sym in _STABLECOINS:
                cash_usd += usd_val
                continue
            px = usd_val / qty if qty > 0 else 0.0
            positions.append(
                {
                    "symbol": f"{sym}USD",
                    "asset_class": "crypto",
                    "quantity": qty,
                    "avg_price": px,
                    "current_price": px,
                    "realized_pnl_usd": 0.0,
                    "notes": "OKX Spot Read-Only",
                }
            )
    # Also fetch open OKX Option positions (Read-Only)
    try:
        opt_path = "/api/v5/account/positions?instType=OPTION"
        ts2 = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        sig2 = base64.b64encode(
            hmac.new(api_secret.encode("utf-8"), f"{ts2}GET{opt_path}".encode(), hashlib.sha256).digest()
        ).decode("ascii")
        or_resp = await http.get(
            f"https://www.okx.com{opt_path}",
            headers={
                "OK-ACCESS-KEY": api_key,
                "OK-ACCESS-SIGN": sig2,
                "OK-ACCESS-TIMESTAMP": ts2,
                "OK-ACCESS-PASSPHRASE": passphrase,
            },
            timeout=10.0,
        )
        if or_resp.status_code == 200 and str((or_resp.json() or {}).get("code")) == "0":
            for op in (or_resp.json() or {}).get("data") or []:
                inst_id = str(op.get("instId") or "").strip().upper()
                raw_pos = float(op.get("pos") or 0.0)
                if not inst_id or abs(raw_pos) <= 0:
                    continue
                parts = inst_id.split("-")
                und = parts[0] if parts else inst_id
                strike_v = float(parts[3]) if len(parts) >= 5 else None
                otype = "put" if (len(parts) >= 5 and parts[4] == "P") else "call"
                avg_px = float(op.get("avgPx") or 0.0)
                mark_px = float(op.get("markPx") or avg_px)
                positions.append(
                    {
                        "symbol": inst_id,
                        "asset_class": "option",
                        "quantity": abs(raw_pos),
                        "avg_price": avg_px,
                        "current_price": mark_px,
                        "underlying_symbol": und,
                        "contract_symbol": inst_id,
                        "option_type": otype,
                        "side": "short" if raw_pos < 0 else "long",
                        "strike": strike_v,
                        "expiration_date": "",
                        "multiplier": 1.0,
                        "avg_premium": avg_px,
                        "realized_pnl_usd": 0.0,
                        "notes": "OKX Option Read-Only",
                    }
                )
    except Exception:  # noqa: BLE001
        pass

    return positions, round(cash_usd, 2), []


async def _sync_deribit(
    http: httpx.AsyncClient, client_id: str, client_secret: str
) -> tuple[list[dict[str, Any]], float, list[dict[str, Any]]]:
    """Fetch Deribit Read-Only Option positions (BTC, ETH, SOL) via OAuth2 client_credentials."""
    auth_r = await http.get(
        "https://www.deribit.com/api/v2/public/auth",
        params={"grant_type": "client_credentials", "client_id": client_id, "client_secret": client_secret},
        timeout=12.0,
    )
    if auth_r.status_code != 200:
        raise RuntimeError(f"Deribit Auth HTTP {auth_r.status_code}")
    access_token = str(((auth_r.json() or {}).get("result") or {}).get("access_token") or "")
    if not access_token:
        raise RuntimeError("Deribit: неверный Client ID / Client Secret")

    headers = {"Authorization": f"Bearer {access_token}"}
    positions: list[dict[str, Any]] = []
    cash_usd = 0.0
    for cur in ("BTC", "ETH", "SOL"):
        try:
            r = await http.get(
                "https://www.deribit.com/api/v2/private/get_positions",
                params={"currency": cur, "kind": "option"},
                headers=headers,
                timeout=12.0,
            )
            if r.status_code != 200:
                continue
            for row in (r.json() or {}).get("result") or []:
                iname = str(row.get("instrument_name") or "").strip().upper()
                raw_sz = float(row.get("size") or 0.0)
                if not iname or abs(raw_sz) <= 0:
                    continue
                parsed = parse_deribit_instrument_name(iname)
                idx_px = float(row.get("index_price") or 1.0)
                avg_px = float(row.get("average_price_usd") or (float(row.get("average_price") or 0.0) * idx_px))
                mark_px = float(row.get("mark_price") or 0.0) * idx_px
                positions.append(
                    {
                        "symbol": iname,
                        "asset_class": "option",
                        "quantity": abs(raw_sz),
                        "avg_price": round(avg_px, 4),
                        "current_price": round(mark_px if mark_px > 0 else avg_px, 4),
                        "underlying_symbol": parsed["underlying"] if parsed else cur,
                        "contract_symbol": iname,
                        "option_type": parsed["option_type"] if parsed else "call",
                        "side": "short" if raw_sz < 0 else "long",
                        "strike": parsed["strike"] if parsed else None,
                        "expiration_date": parsed["expiration_date"] if parsed else "",
                        "multiplier": 1.0,
                        "avg_premium": round(avg_px, 4),
                        "realized_pnl_usd": float(row.get("realized_profit_loss") or 0.0) * idx_px,
                        "notes": "Deribit Option Read-Only",
                    }
                )
        except Exception:  # noqa: BLE001
            continue
    return positions, round(cash_usd, 2), []


async def sync_external_portfolio(
    db: AsyncSession,
    portfolio: ManualPortfolio,
    settings: Settings | None = None,
) -> dict[str, Any]:
    """Synchronize positions, cash balance, and dividends for an API-connected external portfolio."""
    cfg = settings or get_settings()
    prov = (portfolio.provider or portfolio.kind or "MANUAL").strip().upper()
    if prov not in _SYNC_PROVIDERS:
        return {"status": "skipped", "reason": "manual_portfolio", "positions_synced": 0}

    if not portfolio.api_key_enc:
        portfolio.last_sync_status = "error"
        portfolio.last_sync_error = "Не указаны API-ключи коннектора"
        await db.commit()
        return {"status": "error", "error": portfolio.last_sync_error, "positions_synced": 0}

    try:
        api_key = decrypt_secret(portfolio.api_key_enc, cfg.vault_master_key)
        api_secret = decrypt_secret(portfolio.api_secret_enc, cfg.vault_master_key) if portfolio.api_secret_enc else ""
        api_extra = decrypt_secret(portfolio.api_extra_enc, cfg.vault_master_key) if portfolio.api_extra_enc else ""
    except Exception as exc:  # noqa: BLE001
        portfolio.last_sync_status = "error"
        portfolio.last_sync_error = f"Ошибка расшифровки ключей: {exc}"
        await db.commit()
        return {"status": "error", "error": portfolio.last_sync_error, "positions_synced": 0}

    now = datetime.now(UTC)
    try:
        async with httpx.AsyncClient(timeout=20.0, follow_redirects=True) as http:
            if prov == "IBKR":
                pos_rows, cash_usd, div_rows = await _sync_ibkr_flex(http, api_key, api_extra)
            elif prov == "ALPACA":
                is_paper = portfolio.portfolio_type == "DEMO" or portfolio.kind == "PAPER"
                pos_rows, cash_usd, div_rows = await _sync_alpaca(http, api_key, api_secret, is_paper=is_paper)
            elif prov == "DERIBIT":
                pos_rows, cash_usd, div_rows = await _sync_deribit(http, api_key, api_secret)
            elif prov == "BINANCE":
                pos_rows, cash_usd, div_rows = await _sync_binance(http, api_key, api_secret)
            elif prov == "BYBIT":
                pos_rows, cash_usd, div_rows = await _sync_bybit(http, api_key, api_secret)
            elif prov == "OKX":
                pos_rows, cash_usd, div_rows = await _sync_okx(http, api_key, api_secret, api_extra)
            else:
                return {"status": "skipped", "positions_synced": 0}

        # Replace synced positions atomically
        await db.execute(delete(ManualPosition).where(ManualPosition.portfolio_id == portfolio.id))
        for item in pos_rows:
            db.add(
                ManualPosition(
                    portfolio_id=portfolio.id,
                    symbol=item["symbol"],
                    asset_class=item["asset_class"],
                    quantity=float(item["quantity"]),
                    avg_price=float(item["avg_price"]),
                    current_price=float(item["current_price"]),
                    realized_pnl_usd=float(item.get("realized_pnl_usd") or 0.0),
                    underlying_symbol=str(item.get("underlying_symbol") or ""),
                    contract_symbol=str(item.get("contract_symbol") or ""),
                    option_type=str(item.get("option_type") or ""),
                    side=str(item.get("side") or "long"),
                    strike=item.get("strike"),
                    expiration_date=str(item.get("expiration_date") or ""),
                    multiplier=float(item.get("multiplier") or 1.0),
                    avg_premium=float(item.get("avg_premium") or 0.0),
                    acquired_at=now,
                    notes=str(item.get("notes") or f"{prov} Auto-Sync"),
                )
            )

        # Append any new IBKR dividend cashflows (idempotent by notes tag)
        if div_rows:
            existing_notes = set(
                (
                    await db.execute(
                        select(ManualCashflow.notes).where(
                            ManualCashflow.portfolio_id == portfolio.id,
                            ManualCashflow.kind == "DIVIDEND",
                        )
                    )
                )
                .scalars()
                .all()
            )
            for dv in div_rows:
                tag = f"{prov} DIV {dv['symbol']} {dv['date_raw']} ${dv['amount_usd']:.2f}"
                if tag not in existing_notes:
                    db.add(
                        ManualCashflow(
                            portfolio_id=portfolio.id,
                            kind="DIVIDEND",
                            amount_usd=float(dv["amount_usd"]),
                            flow_date=now,
                            notes=tag,
                        )
                    )

        portfolio.cash_balance_usd = float(cash_usd)
        portfolio.last_sync_at = now
        portfolio.last_sync_status = "ok"
        portfolio.last_sync_error = ""
        await db.commit()
        await ws_hub.broadcast_entity_changed("external_portfolio", "synced", portfolio.id, {"id": portfolio.id})
        return {
            "status": "ok",
            "positions_synced": len(pos_rows),
            "cash_balance_usd": cash_usd,
            "dividends_synced": len(div_rows),
            "synced_at": now.isoformat(),
        }
    except Exception as exc:  # noqa: BLE001
        portfolio.last_sync_at = now
        portfolio.last_sync_status = "error"
        portfolio.last_sync_error = str(exc)[:400]
        await db.commit()
        logger.warning("external_sync_service: %s sync failed for portfolio %s: %s", prov, portfolio.id, exc)
        return {"status": "error", "error": portfolio.last_sync_error, "positions_synced": 0}


async def run_hourly_external_sync_loop(stop_event: asyncio.Event) -> None:
    """Background hourly synchronization of all auto-sync enabled external broker/crypto accounts."""
    while not stop_event.is_set():
        try:
            await asyncio.wait_for(stop_event.wait(), timeout=3600.0)
            break
        except TimeoutError:
            pass
        try:
            factory = get_session_factory()
            settings = get_settings()
            async with factory() as db:
                rows = (
                    (
                        await db.execute(
                            select(ManualPortfolio).where(
                                ManualPortfolio.auto_sync_enabled.is_(True),
                                ManualPortfolio.provider.in_(list(_SYNC_PROVIDERS)),
                            )
                        )
                    )
                    .scalars()
                    .all()
                )
                for p in rows:
                    if stop_event.is_set():
                        break
                    await sync_external_portfolio(db, p, settings)
        except Exception as exc:  # noqa: BLE001
            logger.debug("external_sync_service: hourly loop error: %s", exc)
