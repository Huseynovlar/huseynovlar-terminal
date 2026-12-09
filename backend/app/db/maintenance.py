"""Explicit local administrator procedure. Preview by default."""

from __future__ import annotations

import argparse
import asyncio
import getpass
import json

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

from app.core.config import get_settings
from app.core.database import build_engine
from app.db.models import AuditLog
from app.db.schema_sync import SCHEMA_SYNC_LOCK_ID

DEAD_RSS_URLS = (
    "https://www.kitco.com/rss/category/commodities/gold",
    "https://finance.yahoo.com/news/rssindex",
)

DEAD_RSS_SOURCES_CLEANUP_PG_SQL = """
UPDATE news_sources
SET is_enabled = FALSE
WHERE is_enabled = TRUE
  AND (
      url IN (
          'https://www.kitco.com/rss/category/commodities/gold',
          'https://finance.yahoo.com/news/rssindex'
      )
      OR LOWER(TRIM(name)) IN ('kitco gold news', 'yahoo finance global')
  )
"""

DEAD_RSS_SOURCES_CLEANUP_SQLITE_SQL = """
UPDATE news_sources
SET is_enabled = 0
WHERE is_enabled = 1
  AND (
      url IN (
          'https://www.kitco.com/rss/category/commodities/gold',
          'https://finance.yahoo.com/news/rssindex'
      )
      OR LOWER(TRIM(name)) IN ('kitco gold news', 'yahoo finance global')
  )
"""

PHANTOM_ROBOTS_CLEANUP_SQL = """
DELETE FROM robots
WHERE name IS NULL
   OR LOWER(TRIM(name)) IN ('', '(null)', 'null', 'none', 'unknown')
   OR LOWER(TRIM(version)) = 'vauto'
   OR UPPER(TRIM(COALESCE(timeframe, ''))) = 'PERIOD_CURRENT'
"""


async def maintain(engine: AsyncEngine, *, confirm: str | None = None) -> dict[str, int]:
    if confirm not in (None, "apply-legacy-cleanup"):
        raise ValueError("Invalid confirmation")
    async with engine.begin() as conn:
        postgres = conn.dialect.name == "postgresql"
        if postgres and confirm:
            await conn.execute(text(f"SELECT pg_advisory_xact_lock({SCHEMA_SYNC_LOCK_ID})"))
        rss = DEAD_RSS_SOURCES_CLEANUP_PG_SQL if postgres else DEAD_RSS_SOURCES_CLEANUP_SQLITE_SQL
        counts = {}
        for table, statement in (("robots", PHANTOM_ROBOTS_CLEANUP_SQL), ("news_sources", rss)):
            if confirm:
                counts[table] = (await conn.execute(text(statement))).rowcount
            else:
                where = statement.split("WHERE", 1)[1]
                counts[table] = (await conn.execute(text(f"SELECT count(*) FROM {table} WHERE {where}"))).scalar_one()
        if confirm:
            await conn.execute(
                AuditLog.__table__.insert().values(
                    user_name=getpass.getuser(),
                    action="maintenance.legacy_cleanup",
                    client_type="CLI",
                    verification_method="OS account",
                    details=counts,
                )
            )
        return counts


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--confirm", choices=["apply-legacy-cleanup"])
    args = parser.parse_args()
    engine = build_engine(get_settings().database_url)
    try:
        print(json.dumps(await maintain(engine, confirm=args.confirm)))
    finally:
        await engine.dispose()


if __name__ == "__main__":
    asyncio.run(main())
