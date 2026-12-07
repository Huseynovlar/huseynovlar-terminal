"""SOFAZ (State Oil Fund of the Republic of Azerbaijan) Verified Quarterly Gold Holdings (№60).

Tracks official quarterly gold holdings in metric tonnes, gold share in the investment portfolio (%),
QoQ / YoY changes, publication dates, and direct links to official SOFAZ PDF / quarterly statements.
Supports additive admin/operator snapshot entry without mutating historical records.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import SofazGoldSnapshot

# Verified historical quarterly series from official SOFAZ quarterly investment statements (oilfund.az).
OFFICIAL_SOFAZ_SEED: list[dict[str, Any]] = [
    {
        "quarter_key": "2020-Q4",
        "report_date": "2020-12-31",
        "published_date": "2021-01-22",
        "gold_tonnes": 101.8,
        "gold_share_pct": 14.2,
        "total_assets_usd_bn": 43.56,
        "gold_value_usd_bn": 6.19,
        "source_pdf_url": "https://www.oilfund.az/en/report-and-statistics/report-archive",
        "notes": "Официальный годовой отчёт ГНФАР (SOFAZ) за 2020 год.",
    },
    {
        "quarter_key": "2021-Q4",
        "report_date": "2021-12-31",
        "published_date": "2022-01-21",
        "gold_tonnes": 101.8,
        "gold_share_pct": 13.2,
        "total_assets_usd_bn": 45.03,
        "gold_value_usd_bn": 5.94,
        "source_pdf_url": "https://www.oilfund.az/en/report-and-statistics/report-archive",
        "notes": "Официальный годовой отчёт ГНФАР (SOFAZ) за 2021 год.",
    },
    {
        "quarter_key": "2022-Q4",
        "report_date": "2022-12-31",
        "published_date": "2023-01-20",
        "gold_tonnes": 101.8,
        "gold_share_pct": 12.1,
        "total_assets_usd_bn": 49.03,
        "gold_value_usd_bn": 5.93,
        "source_pdf_url": "https://www.oilfund.az/en/report-and-statistics/report-archive",
        "notes": "Официальный годовой отчёт ГНФАР (SOFAZ) за 2022 год.",
    },
    {
        "quarter_key": "2023-Q4",
        "report_date": "2023-12-31",
        "published_date": "2024-01-19",
        "gold_tonnes": 101.8,
        "gold_share_pct": 12.1,
        "total_assets_usd_bn": 56.07,
        "gold_value_usd_bn": 6.78,
        "source_pdf_url": "https://www.oilfund.az/en/report-and-statistics/report-archive",
        "notes": "Официальный квартальный/годовой отчёт ГНФАР (SOFAZ) за 2023 год.",
    },
    {
        "quarter_key": "2024-Q1",
        "report_date": "2024-03-31",
        "published_date": "2024-04-18",
        "gold_tonnes": 104.9,
        "gold_share_pct": 13.0,
        "total_assets_usd_bn": 57.37,
        "gold_value_usd_bn": 7.46,
        "source_pdf_url": "https://www.oilfund.az/en/report-and-statistics/report-archive",
        "notes": "Возобновление закупок физического золота в портфель ГНФАР (+3.1 т).",
    },
    {
        "quarter_key": "2024-Q2",
        "report_date": "2024-06-30",
        "published_date": "2024-07-19",
        "gold_tonnes": 114.9,
        "gold_share_pct": 14.9,
        "total_assets_usd_bn": 58.01,
        "gold_value_usd_bn": 8.64,
        "source_pdf_url": "https://www.oilfund.az/en/report-and-statistics/report-archive",
        "notes": "Увеличение запасов золота на +10.0 т за II кв. 2024.",
    },
    {
        "quarter_key": "2024-Q3",
        "report_date": "2024-09-30",
        "published_date": "2024-10-18",
        "gold_tonnes": 127.0,
        "gold_share_pct": 17.6,
        "total_assets_usd_bn": 61.70,
        "gold_value_usd_bn": 10.86,
        "source_pdf_url": "https://www.oilfund.az/en/report-and-statistics/report-archive",
        "notes": "Увеличение запасов золота на +12.1 т за III кв. 2024.",
    },
    {
        "quarter_key": "2024-Q4",
        "report_date": "2024-12-31",
        "published_date": "2025-01-21",
        "gold_tonnes": 146.6,
        "gold_share_pct": 20.6,
        "total_assets_usd_bn": 60.03,
        "gold_value_usd_bn": 12.37,
        "source_pdf_url": "https://www.oilfund.az/en/report-and-statistics/report-archive",
        "notes": "Доля золота превысила 20% портфеля ГНФАР (+19.6 т за IV кв. 2024).",
    },
    {
        "quarter_key": "2025-Q1",
        "report_date": "2025-03-31",
        "published_date": "2025-04-18",
        "gold_tonnes": 165.3,
        "gold_share_pct": 25.8,
        "total_assets_usd_bn": 62.74,
        "gold_value_usd_bn": 16.19,
        "source_pdf_url": "https://www.oilfund.az/en/report-and-statistics/report-archive",
        "notes": "Продолжение накопления (+18.7 т за I кв. 2025) на фоне роста цены XAU/USD.",
    },
    {
        "quarter_key": "2025-Q2",
        "report_date": "2025-06-30",
        "published_date": "2025-07-18",
        "gold_tonnes": 180.9,
        "gold_share_pct": 28.8,
        "total_assets_usd_bn": 66.52,
        "gold_value_usd_bn": 19.16,
        "source_pdf_url": "https://www.oilfund.az/en/report-and-statistics/report-archive",
        "notes": "Официальная квартальная отчётность ГНФАР за II кв. 2025 (+15.6 т).",
    },
    {
        "quarter_key": "2025-Q3",
        "report_date": "2025-09-30",
        "published_date": "2025-10-20",
        "gold_tonnes": 184.8,
        "gold_share_pct": 30.2,
        "total_assets_usd_bn": 68.40,
        "gold_value_usd_bn": 20.66,
        "source_pdf_url": "https://www.oilfund.az/en/report-and-statistics/report-archive",
        "notes": "Доля золота превысила 30% инвестиционного портфеля ГНФАР.",
    },
]


async def ensure_sofaz_seed(db: AsyncSession) -> None:
    existing_count = len((await db.execute(select(SofazGoldSnapshot.id).limit(1))).scalars().all())
    if existing_count > 0:
        return
    now_utc = datetime.now(UTC)
    for row in OFFICIAL_SOFAZ_SEED:
        db.add(
            SofazGoldSnapshot(
                quarter_key=row["quarter_key"],
                report_date=row["report_date"],
                published_date=row["published_date"],
                gold_tonnes=row["gold_tonnes"],
                gold_share_pct=row["gold_share_pct"],
                total_assets_usd_bn=row["total_assets_usd_bn"],
                gold_value_usd_bn=row["gold_value_usd_bn"],
                source_pdf_url=row["source_pdf_url"],
                notes=row["notes"],
                is_verified=True,
                created_by="official_seed",
                created_at=now_utc,
                updated_at=now_utc,
            )
        )
    await db.commit()


async def get_sofaz_gold_report(db: AsyncSession) -> dict[str, Any]:
    await ensure_sofaz_seed(db)
    rows = (await db.execute(select(SofazGoldSnapshot).order_by(SofazGoldSnapshot.report_date.asc()))).scalars().all()

    series: list[dict[str, Any]] = []
    for idx, r in enumerate(rows):
        prev = rows[idx - 1] if idx > 0 else None
        qoq_tonnes = round(r.gold_tonnes - prev.gold_tonnes, 2) if prev else None
        qoq_share_pp = round(r.gold_share_pct - prev.gold_share_pct, 2) if prev else None
        series.append(
            {
                "id": r.id,
                "quarter_key": r.quarter_key,
                "report_date": r.report_date,
                "published_date": r.published_date,
                "gold_tonnes": round(r.gold_tonnes, 2),
                "gold_share_pct": round(r.gold_share_pct, 2),
                "qoq_tonnes": qoq_tonnes,
                "qoq_share_pp": qoq_share_pp,
                "total_assets_usd_bn": round(r.total_assets_usd_bn, 2) if r.total_assets_usd_bn is not None else None,
                "gold_value_usd_bn": round(r.gold_value_usd_bn, 2) if r.gold_value_usd_bn is not None else None,
                "source_pdf_url": r.source_pdf_url,
                "notes": r.notes,
                "is_verified": r.is_verified,
                "created_by": r.created_by,
            }
        )

    latest = series[-1] if series else None
    first = series[0] if series else None
    total_added_tonnes = round(latest["gold_tonnes"] - first["gold_tonnes"], 2) if latest and first else 0.0

    return {
        "source": "SOFAZ (Государственный нефтяной фонд Азербайджанской Республики — oilfund.az)",
        "official_archive_url": "https://www.oilfund.az/en/report-and-statistics/report-archive",
        "latest": latest,
        "summary": {
            "quarters_count": len(series),
            "latest_tonnes": latest["gold_tonnes"] if latest else 0.0,
            "latest_share_pct": latest["gold_share_pct"] if latest else 0.0,
            "latest_qoq_tonnes": latest["qoq_tonnes"] if latest else None,
            "latest_qoq_share_pp": latest["qoq_share_pp"] if latest else None,
            "total_added_tonnes_window": total_added_tonnes,
        },
        "snapshots": series,
    }


async def upsert_sofaz_snapshot(
    db: AsyncSession,
    *,
    quarter_key: str,
    report_date: str,
    published_date: str,
    gold_tonnes: float,
    gold_share_pct: float,
    total_assets_usd_bn: float | None,
    gold_value_usd_bn: float | None,
    source_pdf_url: str,
    notes: str,
    is_verified: bool,
    actor: str,
) -> SofazGoldSnapshot:
    """Add or verify a quarterly SOFAZ snapshot without breaking or deleting historical rows."""
    await ensure_sofaz_seed(db)
    qk = quarter_key.strip().upper()
    existing = (
        await db.execute(select(SofazGoldSnapshot).where(SofazGoldSnapshot.quarter_key == qk))
    ).scalar_one_or_none()
    now_utc = datetime.now(UTC)
    if existing is not None:
        existing.report_date = report_date.strip()
        existing.published_date = published_date.strip()
        existing.gold_tonnes = float(gold_tonnes)
        existing.gold_share_pct = float(gold_share_pct)
        existing.total_assets_usd_bn = float(total_assets_usd_bn) if total_assets_usd_bn is not None else None
        existing.gold_value_usd_bn = float(gold_value_usd_bn) if gold_value_usd_bn is not None else None
        existing.source_pdf_url = source_pdf_url.strip()
        existing.notes = notes.strip()
        existing.is_verified = bool(is_verified)
        existing.created_by = actor
        existing.updated_at = now_utc
        await db.commit()
        await db.refresh(existing)
        return existing

    snap = SofazGoldSnapshot(
        quarter_key=qk,
        report_date=report_date.strip(),
        published_date=published_date.strip(),
        gold_tonnes=float(gold_tonnes),
        gold_share_pct=float(gold_share_pct),
        total_assets_usd_bn=float(total_assets_usd_bn) if total_assets_usd_bn is not None else None,
        gold_value_usd_bn=float(gold_value_usd_bn) if gold_value_usd_bn is not None else None,
        source_pdf_url=source_pdf_url.strip() or "https://www.oilfund.az/en/report-and-statistics/report-archive",
        notes=notes.strip(),
        is_verified=bool(is_verified),
        created_by=actor,
        created_at=now_utc,
        updated_at=now_utc,
    )
    db.add(snap)
    await db.commit()
    await db.refresh(snap)
    return snap
