from __future__ import annotations

import json
import logging
import re
from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings
from app.db.models import (
    AiInteraction,
    AssetHub,
    Deal,
    EconomicEvent,
    NewsItem,
    OpenPositionLive,
    ResearchNote,
    Robot,
    TradingAccount,
)

logger = logging.getLogger(__name__)

# Strict prompt sanitization patterns (Section 4.1) — never leak secrets, MT5 logins, or wallet addresses
_SANITIZE_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"\b(?:htk|htro|htd)_[A-Za-z0-9_-]{8,}\b"), "[REDACTED_TOKEN]"),
    (re.compile(r"\b(?:sk|pk|rk|ghp|gho|AIza)[A-Za-z0-9_-]{12,}\b"), "[REDACTED_KEY]"),
    (re.compile(r"Bearer\s+[A-Za-z0-9._-]+", re.IGNORECASE), "Bearer [REDACTED]"),
    (
        re.compile(r"(?i)(password|passwd|secret|api[_-]?key|private[_-]?key|mt5[_-]?login)\s*[:=]\s*\S+"),
        r"\1=[REDACTED]",
    ),
    (re.compile(r"\b0x[a-fA-F0-9]{40}\b"), "[REDACTED_EVM_WALLET]"),
    (re.compile(r"\b(?:bc1[a-z0-9]{25,62}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})\b"), "[REDACTED_BTC_WALLET]"),
    (re.compile(r"\bT[A-Za-z1-9]{33}\b"), "[REDACTED_TRX_WALLET]"),
    (re.compile(r"\b\d{7,12}\b"), "[REDACTED_ACC_ID]"),
]

_SENSITIVE_KEYS = {
    "mt5_login",
    "login",
    "password",
    "password_hash",
    "api_key",
    "api_key_enc",
    "api_key_hash",
    "drop_token",
    "drop_token_enc",
    "token",
    "secret",
    "private_key",
    "wallet_address",
    "address",
}


def sanitize_text(text: str) -> str:
    cleaned = text
    for pattern, repl in _SANITIZE_PATTERNS:
        cleaned = pattern.sub(repl, cleaned)
    return cleaned


def sanitize_context(obj: Any) -> Any:
    """Recursively strip sensitive keys and redact secrets/account numbers/wallets before LLM calls."""
    if isinstance(obj, dict):
        out: dict[str, Any] = {}
        for k, v in obj.items():
            if str(k).lower() in _SENSITIVE_KEYS:
                continue
            out[str(k)] = sanitize_context(v)
        return out
    if isinstance(obj, list):
        return [sanitize_context(i) for i in obj[:50]]
    if isinstance(obj, str):
        return sanitize_text(obj)
    return obj


async def collect_page_context(
    db: AsyncSession,
    page_route: str,
    *,
    entity_label: str = "",
    symbol: str = "",
    env: str = "live",
    client_page_context: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Collect anonymized, rich real-time terminal context for the current page (Section 4.2 + Full Page Context)."""
    route = (page_route or "/dashboard").strip().lower()
    sym = (symbol or entity_label or "").strip().upper()
    if not sym and isinstance(client_page_context, dict):
        sym = str(client_page_context.get("symbol") or "").strip().upper()
    now = datetime.now(UTC)

    acc_stmt = select(TradingAccount).where(TradingAccount.is_active.is_(True))
    if env == "live":
        acc_stmt = acc_stmt.where(TradingAccount.is_demo.is_(False))
    elif env == "demo":
        acc_stmt = acc_stmt.where(TradingAccount.is_demo.is_(True))
    accounts = (await db.execute(acc_stmt)).scalars().all()
    acc_ids = [a.id for a in accounts]

    total_bal = sum(float(a.last_balance) / max(float(a.currency_divisor or 1.0), 1.0) for a in accounts)
    total_eq = sum(float(a.last_equity) / max(float(a.currency_divisor or 1.0), 1.0) for a in accounts)
    total_pnl = sum(float(a.last_floating_pnl) / max(float(a.currency_divisor or 1.0), 1.0) for a in accounts)

    ctx: dict[str, Any] = {
        "page_route": route,
        "entity_label": entity_label,
        "symbol": sym,
        "env": env,
        "timestamp_utc": now.isoformat(),
        "portfolio_summary": {
            "accounts_count": len(accounts),
            "total_balance_usd": round(total_bal, 2),
            "total_equity_usd": round(total_eq, 2),
            "floating_pnl_usd": round(total_pnl, 2),
            "daily_dd_pct": round(((total_eq - total_bal) / total_bal * 100.0) if total_bal > 0 else 0.0, 2),
        },
    }

    if isinstance(client_page_context, dict) and client_page_context:
        ctx["active_page_data"] = sanitize_context(client_page_context)

    # Open positions
    if acc_ids:
        pos_rows = (
            (await db.execute(select(OpenPositionLive).where(OpenPositionLive.account_id.in_(acc_ids)).limit(25)))
            .scalars()
            .all()
        )
        ctx["open_positions"] = [
            {
                "symbol": p.symbol,
                "side": p.side,
                "volume": p.volume,
                "profit_usd": round(float(p.profit_usd), 2),
                "mae_usd": round(float(p.mae_usd), 2),
                "mfe_usd": round(float(p.mfe_usd), 2),
            }
            for p in pos_rows
            if not sym or sym in p.symbol.upper()
        ]

        # Active robots
        rb_rows = (
            (await db.execute(select(Robot).where(Robot.account_id.in_(acc_ids), Robot.is_active.is_(True)).limit(30)))
            .scalars()
            .all()
        )
        ctx["robots"] = [
            {
                "name": r.name,
                "symbol": r.symbol,
                "timeframe": r.timeframe,
                "magic_number": r.magic_number,
                "live_status": r.live_status,
                "last_execution_ms": r.last_execution_ms,
            }
            for r in rb_rows
            if not sym or sym in (r.symbol or "").upper()
        ]

        # Recent deals for analytics / journal / robots
        if any(k in route for k in ("analytics", "journal", "robots", "dashboard")):
            deal_rows = (
                (
                    await db.execute(
                        select(Deal)
                        .where(Deal.account_id.in_(acc_ids), Deal.entry_type.in_([1, 2, 3]))
                        .order_by(Deal.time_msc.desc())
                        .limit(40)
                    )
                )
                .scalars()
                .all()
            )
            wins = [d for d in deal_rows if d.net_profit_usd > 0]
            losses = [d for d in deal_rows if d.net_profit_usd < 0]
            ctx["recent_deals_metrics"] = {
                "count": len(deal_rows),
                "win_rate_pct": round(len(wins) / len(deal_rows) * 100.0, 1) if deal_rows else 0.0,
                "net_pnl_usd": round(sum(float(d.net_profit_usd) for d in deal_rows), 2),
                "avg_win_usd": round(sum(float(d.net_profit_usd) for d in wins) / len(wins), 2) if wins else 0.0,
                "avg_loss_usd": round(sum(float(d.net_profit_usd) for d in losses) / len(losses), 2) if losses else 0.0,
            }

    # Upcoming High-Impact calendar events
    upcoming_events = (
        (
            await db.execute(
                select(EconomicEvent)
                .where(
                    EconomicEvent.event_time >= now - timedelta(hours=2),
                    EconomicEvent.event_time <= now + timedelta(days=5),
                )
                .order_by(EconomicEvent.event_time.asc())
                .limit(12)
            )
        )
        .scalars()
        .all()
    )
    ctx["upcoming_macro_events"] = [
        {
            "title": e.title,
            "currency": e.currency,
            "impact": e.impact,
            "forecast": e.forecast,
            "previous": e.previous,
            "event_time_utc": e.event_time.isoformat(),
        }
        for e in upcoming_events
    ]

    # Recent relevant news
    news_rows = (await db.execute(select(NewsItem).order_by(NewsItem.published_at.desc()).limit(15))).scalars().all()
    filtered_news = [
        {
            "source": n.source,
            "title": n.title,
            "sentiment": n.sentiment,
            "impact_score": n.impact_score,
            "affected_assets": n.affected_assets or [],
        }
        for n in news_rows
        if not sym or sym in [a.upper() for a in (n.affected_assets or [])] or sym in n.title.upper()
    ][:8]
    ctx["recent_news"] = filtered_news

    # Portfolio assets list
    assets = (await db.execute(select(AssetHub).where(AssetHub.status == "active").limit(20))).scalars().all()
    ctx["tracked_assets"] = [a.code for a in assets]

    # Research Notes & Trade Thesis context (Chunk 7 §4.17)
    notes_stmt = select(ResearchNote).order_by(ResearchNote.created_at.desc()).limit(10)
    if sym:
        notes_stmt = (
            select(ResearchNote).where(ResearchNote.symbol == sym).order_by(ResearchNote.created_at.desc()).limit(8)
        )
    note_rows = (await db.execute(notes_stmt)).scalars().all()
    ctx["research_notes"] = [
        {
            "symbol": n.symbol,
            "title": n.title,
            "tags": n.tags_json or [],
            "body": (n.body_markdown or "")[:400],
            "timeframe": n.timeframe,
            "price_ref": n.price_ref,
            "has_snapshot": bool(n.snapshot_data_url),
        }
        for n in note_rows
    ]

    return sanitize_context(ctx)


def build_price_forecast(ctx: dict[str, Any]) -> dict[str, Any] | None:
    """Build structured institutional Price Movement Forecast block for AssetTerminalView."""
    sym = str(ctx.get("symbol") or "").strip().upper()
    if not sym:
        return None
    page_data = ctx.get("active_page_data") if isinstance(ctx.get("active_page_data"), dict) else {}
    price = float(page_data.get("price") or 0.0)
    chg_24h = float(page_data.get("change_24h_pct") or 0.0)
    high_24h = float(page_data.get("high_24h") or 0.0)
    low_24h = float(page_data.get("low_24h") or 0.0)
    mtf = page_data.get("mtf_confluence") if isinstance(page_data.get("mtf_confluence"), list) else []
    mt5_zones = page_data.get("mt5_zones") if isinstance(page_data.get("mt5_zones"), dict) else {}

    # Determine bias from MTF confluence + 24h momentum
    bull_votes = sum(1 for row in mtf if str(row.get("bias") or "").upper() in ("BULL", "BULLISH", "BUY"))
    bear_votes = sum(1 for row in mtf if str(row.get("bias") or "").upper() in ("BEAR", "BEARISH", "SELL"))
    if bull_votes > bear_votes or (bull_votes == bear_votes and chg_24h >= 0.45):
        scenario = "Бычий"
        scenario_code = "BULLISH"
    elif bear_votes > bull_votes or (bull_votes == bear_votes and chg_24h <= -0.45):
        scenario = "Медвежий"
        scenario_code = "BEARISH"
    else:
        scenario = "Флэт"
        scenario_code = "NEUTRAL"

    # Derive key support / resistance / invalidation levels from actual price & 24h range
    rng = max(high_24h - low_24h, price * 0.012) if price > 0 else 0.0
    decimals = 4 if 0 < price < 5 else 2
    if price > 0:
        s1 = round(low_24h if 0 < low_24h < price else price - rng * 0.65, decimals)
        s2 = round(s1 - rng * 0.55, decimals)
        r1 = round(high_24h if high_24h > price else price + rng * 0.65, decimals)
        r2 = round(r1 + rng * 0.55, decimals)
        invalidation = s1 if scenario_code == "BULLISH" else (r1 if scenario_code == "BEARISH" else s2)
    else:
        s1 = s2 = r1 = r2 = invalidation = 0.0

    zones: list[str] = []
    if mt5_zones:
        for k in ("buy_zone", "fair", "mean", "sell_zone"):
            if mt5_zones.get(k):
                zones.append(f"MT5 {k.upper().replace('_', ' ')}: {mt5_zones[k]}")
    if price > 0:
        vwap_est = round((high_24h + low_24h + price) / 3.0 if high_24h > 0 and low_24h > 0 else price, decimals)
        zones.append(f"VWAP сессии: ~{vwap_est}")
    if sym in ("BTCUSD", "ETHUSD", "BTC", "ETH"):
        zones.append("Deribit Options GEX / Gamma Flip зона отслеживается в /onchain")
    elif sym in ("XAUUSD", "XAGUSD", "USOIL", "WTI", "BRENT"):
        zones.append("Физический поток COMEX / запасы EIA (подробнее в /commodities)")

    macro_events = ctx.get("upcoming_macro_events") or []
    drivers = [
        f"{ev.get('currency', '')} {ev.get('title', '')} ({ev.get('impact', '')})"
        for ev in macro_events[:3]
        if ev.get("title")
    ]
    if not drivers:
        drivers = ["Ближайшие High-Impact релизы USD/EUR и динамика DXY / US10Y"]

    return {
        "symbol": sym,
        "scenario": scenario,
        "scenario_code": scenario_code,
        "horizon": "Intraday / 1–3 дня",
        "current_price": round(price, decimals) if price > 0 else None,
        "support_levels": [s1, s2] if price > 0 else [],
        "resistance_levels": [r1, r2] if price > 0 else [],
        "zones": zones,
        "macro_drivers": drivers,
        "invalidation_level": invalidation if price > 0 else None,
        "disclaimer": (
            "Вероятностная аналитическая оценка на базе рыночных данных терминала; "
            "не является индивидуальной инвестиционной рекомендацией."
        ),
    }


def _build_system_prompt(language: str, include_forecast: bool = False) -> str:
    norm_lang = (language or "ru").strip().lower()[:2]
    lang_directive = {
        "ru": "STRICT LANGUAGE RULE: You MUST reply ONLY in Russian (на русском языке). Never switch to English.",
        "en": "STRICT LANGUAGE RULE: You MUST reply ONLY in English. Never switch to Russian or another language.",
        "az": (
            "STRICT LANGUAGE RULE: You MUST reply ONLY in Azerbaijani (Azərbaycan dilində). "
            "Never switch to English or Russian."
        ),
        "tr": "STRICT LANGUAGE RULE: You MUST reply ONLY in Turkish (Türkçe). Never switch to English.",
    }.get(
        norm_lang,
        "STRICT LANGUAGE RULE: You MUST reply ONLY in Russian (на русском языке). Never switch to English.",
    )
    extra = (
        " If `price_forecast` is present in the context, include a structured breakdown of the base scenario "
        "(Bullish/Bearish/Range), key support/resistance levels, MT5/VWAP/GEX/COMEX zones, macro drivers, "
        "and invalidation level."
        if include_forecast
        else ""
    )
    return (
        f"You are an institutional quant analyst for Huseynovlar Terminal. {lang_directive} "
        "Analyze FIRST AND FOREMOST the active workspace content in `active_page_data` "
        "(visible tables, KPI cards, active tabs, selected inspector item, chart symbol/timeframe, "
        "robots, calendars, commodities, DCF/risk, ETFs/dividends) rather than only the top header balance. "
        "Response format: clean bullet points (• or -) only, concise, specific, with numbers and $ currency signs. "
        "STRICTLY FORBIDDEN: Markdown tables (|---|) and generic filler introductions."
        + extra
    )


def _build_fallback_summary(context: dict[str, Any], user_prompt: str, language: str) -> str:
    ps = context.get("portfolio_summary") or {}
    bal = ps.get("total_balance_usd", 0.0)
    eq = ps.get("total_equity_usd", 0.0)
    pnl = ps.get("floating_pnl_usd", 0.0)
    dd = ps.get("daily_dd_pct", 0.0)
    pos_cnt = len(context.get("open_positions") or [])
    rb_cnt = len(context.get("robots") or [])
    events = context.get("upcoming_macro_events") or []
    news = context.get("recent_news") or []
    route = context.get("page_route") or "/dashboard"
    sym = context.get("symbol") or context.get("entity_label") or ""
    page_data = context.get("active_page_data") if isinstance(context.get("active_page_data"), dict) else {}

    lines = [
        f"• Контекст экрана `{route}`"
        + (f" ({sym})" if sym else "")
        + f" · Среда: {str(context.get('env', 'live')).upper()}",
    ]
    if page_data:
        summary_bits = []
        for k, v in list(page_data.items())[:6]:
            if isinstance(v, (str, int, float, bool)) and v not in ("", None):
                summary_bits.append(f"{k}: {v}")
        if summary_bits:
            lines.append("• Данные открытой страницы: " + " · ".join(summary_bits) + ".")
    lines.extend(
        [
            f"• Портфель: баланс ${bal:,.2f}, эквити ${eq:,.2f}, "
            f"плавающий PnL {'+' if pnl >= 0 else ''}${pnl:,.2f} (DD {dd:+.2f}%).",
            f"• Активность: открытых позиций — {pos_cnt}, активных торговых роботов — {rb_cnt}.",
        ]
    )
    if context.get("price_forecast"):
        pf = context["price_forecast"]
        lines.append(
            f"• Сценарий ({pf['horizon']}): {pf['scenario']} · Поддержка: {pf['support_levels']} · "
            f"Сопротивление: {pf['resistance_levels']} · Отмена: {pf['invalidation_level']}."
        )
    if context.get("recent_deals_metrics"):
        dm = context["recent_deals_metrics"]
        lines.append(
            f"• Статистика последних сделок ({dm['count']}): Win Rate {dm['win_rate_pct']}%, "
            f"чистый результат {'+' if dm['net_pnl_usd'] >= 0 else ''}${dm['net_pnl_usd']:,.2f}."
        )
    if events:
        top_ev = events[0]
        lines.append(f"• Ближайшее макро-событие: {top_ev['title']} ({top_ev['currency']}, {top_ev['impact']}).")
    if news:
        lines.append(f"• Ключевой новостной фон ({news[0]['source']}): {news[0]['title'][:140]}.")
    if user_prompt.strip():
        q_short = sanitize_text(user_prompt.strip())[:120]
        lines.append(
            f"• По вашему вопросу «{q_short}»: ориентируйтесь на уровни и метрики активной страницы, "
            "текущую просадку и ближайшие High-Impact релизы."
        )
    return "\n".join(lines)


async def stream_ai_response(
    settings: Settings,
    *,
    context: dict[str, Any],
    user_prompt: str = "",
    language: str = "ru",
) -> AsyncIterator[tuple[str, str]]:
    """Stream (chunk_text, provider_model) from FreeLLMAPI -> OpenAI-compatible fallback -> Gemini -> fallback."""
    clean_ctx = sanitize_context(context)
    if "institutional_snapshot" not in clean_ctx:
        try:
            from app.modules.institutional.open_apis_service import get_ai_institutional_snapshot

            clean_ctx["institutional_snapshot"] = await get_ai_institutional_snapshot()
        except Exception:  # noqa: BLE001
            pass
    has_forecast = bool(clean_ctx.get("price_forecast"))
    clean_prompt = (
        sanitize_text(user_prompt.strip())
        if user_prompt
        else (
            "Сделай краткую институциональную сводку по текущей странице терминала, данным на экране, "
            "рискам и ключевым сигналам."
        )
    )
    system_prompt = _build_system_prompt(language, include_forecast=has_forecast)
    user_content = f"Контекст терминала (JSON):\n{json.dumps(clean_ctx, ensure_ascii=False)}\n\nЗапрос: {clean_prompt}"

    # 1. Try FreeLLMAPI (http://freellmapi:3001/v1) and OpenAI-compatible fallback
    candidates: list[tuple[str, str, str]] = []
    if settings.freellmapi_url:
        candidates.append(
            (
                settings.freellmapi_url.rstrip("/"),
                settings.freellmapi_api_key or "freellmapi-local",
                settings.freellmapi_model or "auto",
            )
        )
    if settings.llm_base_url and settings.llm_api_key:
        candidates.append(
            (
                settings.llm_base_url.rstrip("/"),
                settings.llm_api_key,
                settings.llm_model or "deepseek/deepseek-chat:free",
            )
        )

    for base_url, api_key, model_name in candidates:
        url = f"{base_url}/chat/completions" if not base_url.endswith("/chat/completions") else base_url
        headers = {"Content-Type": "application/json", "Authorization": f"Bearer {api_key}"}
        body = {
            "model": model_name,
            "stream": True,
            "temperature": 0.3,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_content},
            ],
        }
        try:
            async with (
                httpx.AsyncClient(timeout=25.0) as http,
                http.stream("POST", url, json=body, headers=headers) as resp,
            ):
                if resp.status_code >= 400:
                    continue
                yielded = False
                async for line in resp.aiter_lines():
                    if not line or not line.startswith("data:"):
                        continue
                    data_str = line[5:].strip()
                    if data_str == "[DONE]":
                        break
                    try:
                        parsed = json.loads(data_str)
                        delta = (parsed.get("choices") or [{}])[0].get("delta") or {}
                        chunk = delta.get("content")
                        if chunk:
                            yielded = True
                            yield str(chunk), f"{model_name}"
                    except Exception:
                        continue
                if yielded:
                    return
        except Exception as exc:
            logger.debug("AI upstream %s unavailable: %s", url, exc)
            continue

    # 2. Try Google Gemini direct fallback if key configured
    if settings.google_ai_api_key:
        gem_model = settings.google_ai_default_model or "gemini-2.5-flash"
        gem_url = f"https://generativelanguage.googleapis.com/v1beta/models/{gem_model}:generateContent?key={settings.google_ai_api_key}"
        try:
            async with httpx.AsyncClient(timeout=20.0) as http:
                resp = await http.post(
                    gem_url,
                    json={
                        "contents": [{"parts": [{"text": f"{system_prompt}\n\n{user_content}"}]}],
                    },
                )
                if resp.status_code == 200:
                    data = resp.json()
                    parts = ((data.get("candidates") or [{}])[0].get("content") or {}).get("parts") or []
                    text = "".join(str(p.get("text") or "") for p in parts).strip()
                    if text:
                        for i in range(0, len(text), 48):
                            yield text[i : i + 48], f"gemini/{gem_model}"
                        return
        except Exception as exc:
            logger.debug("Gemini fallback failed: %s", exc)

    # 3. Deterministic institutional bullet summary fallback (never errors out)
    fallback = _build_fallback_summary(clean_ctx, clean_prompt, language)
    for i in range(0, len(fallback), 36):
        yield fallback[i : i + 36], "terminal-quant-fallback"


async def save_ai_interaction(
    db: AsyncSession,
    *,
    user_id: str,
    page_route: str,
    entity_label: str,
    provider_model: str,
    prompt_type: str,
    user_prompt: str,
    ai_response: str,
    context_snapshot: dict[str, Any],
) -> AiInteraction:
    row = AiInteraction(
        user_id=user_id,
        page_route=page_route[:120],
        entity_label=entity_label[:120],
        provider_model=provider_model[:120],
        prompt_type=prompt_type,
        user_prompt=sanitize_text(user_prompt),
        ai_response=ai_response,
        context_snapshot_json=sanitize_context(context_snapshot),
    )
    db.add(row)
    await db.commit()
    await db.refresh(row)
    return row
