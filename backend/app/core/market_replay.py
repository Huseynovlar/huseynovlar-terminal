"""Bounded market-data replay store (Redis Streams + in-memory ring fallback).

Master Spec Section 7 invariants:
- Gated behind `MARKET_REPLAY_ENABLED=false` by default (zero prod overhead while disabled).
- Bounded memory & disk footprint (`maxlen` per stream + max tracked streams + retention TTL)
  respecting MAIN host disk/RAM budget.
- Unique event identity `(feed_id, stream_epoch, instrument_id, seq)` with idempotent append.
- Explicit expiration reporting (`expired=True` / `REPLAY_EXPIRED`) when a requested cursor
  falls behind the oldest retained sequence in the bounded window.
"""

from __future__ import annotations

import json
import logging
import time
from collections import OrderedDict, deque
from dataclasses import dataclass, field
from typing import Any

from app.core.orjson_response import orjson_dumps_str

logger = logging.getLogger(__name__)


@dataclass(slots=True)
class ReplayResult:
    events: list[dict[str, Any]]
    expired: bool
    highest_seq: int
    oldest_seq: int | None
    error_code: str | None = None
    has_more: bool = False
    has_gap: bool = False
    gap_ranges: list[tuple[int, int]] = field(default_factory=list)


class BoundedReplayStore:
    """Bounded per-(provider_id, instrument_id) replay buffer backed by Redis Streams when available."""

    def __init__(
        self,
        *,
        max_events_per_stream: int = 5000,
        max_streams: int = 1024,
        retention_sec: int = 1800,
        max_watermarks: int | None = None,
    ) -> None:
        self._max_events = max(16, int(max_events_per_stream))
        self._max_streams = max(16, int(max_streams))
        self._retention_sec = max(60, int(retention_sec))
        self._max_watermarks = max(64, int(max_watermarks if max_watermarks is not None else self._max_streams * 4))
        # OrderedDict for bounded LRU eviction of inactive streams: (provider_id, instrument_id) -> deque
        self._rings: OrderedDict[tuple[str, str], deque[dict[str, Any]]] = OrderedDict()
        # Bounded LRU watermark per (feed_id, stream_epoch, instrument_id) for idempotence
        self._seen_watermark: OrderedDict[tuple[str, str, str], int] = OrderedDict()
        self._redis: Any = None
        self._total_appended: int = 0
        self._total_duplicates_skipped: int = 0
        self._total_expired_requests: int = 0

    def attach_redis(self, redis_client: Any | None) -> None:
        self._redis = redis_client

    def reset_for_tests(self) -> None:
        self._rings.clear()
        self._seen_watermark.clear()
        self._total_appended = 0
        self._total_duplicates_skipped = 0
        self._total_expired_requests = 0

    @staticmethod
    def _stream_key(provider_id: str, instrument_id: str) -> str:
        return f"market:replay:{provider_id}:{instrument_id}"

    def _evict_expired_from_ring(self, ring: deque[dict[str, Any]], now_ms: int) -> None:
        cutoff_ms = now_ms - self._retention_sec * 1000
        while ring and int(ring[0].get("_stored_at_ms") or 0) < cutoff_ms:
            ring.popleft()

    async def append_event(
        self,
        *,
        provider_id: str,
        instrument_id: str,
        feed_id: str,
        stream_epoch: str,
        seq: int,
        event_type: str,
        payload: dict[str, Any],
    ) -> bool:
        """Idempotently append an event to the bounded replay buffer & optional Redis Stream.

        Returns True if the event was newly appended, False if it was a duplicate.
        """
        wm_key = (feed_id, stream_epoch, instrument_id)
        prev_seq = self._seen_watermark.get(wm_key, -1)
        if seq <= prev_seq:
            if wm_key in self._seen_watermark:
                self._seen_watermark.move_to_end(wm_key)
            self._total_duplicates_skipped += 1
            return False

        now_ms = int(time.time() * 1000)
        record = {
            "feed_id": feed_id,
            "stream_epoch": stream_epoch,
            "provider_id": provider_id,
            "instrument_id": instrument_id,
            "seq": int(seq),
            "event_type": event_type,
            "payload": payload,
            "_stored_at_ms": now_ms,
        }

        ring_key = (provider_id, instrument_id)
        ring = self._rings.get(ring_key)
        if ring is None:
            if len(self._rings) >= self._max_streams:
                self._rings.popitem(last=False)
            ring = deque(maxlen=self._max_events)
            self._rings[ring_key] = ring
        else:
            self._rings.move_to_end(ring_key)

        self._evict_expired_from_ring(ring, now_ms)
        ring.append(record)
        self._seen_watermark[wm_key] = int(seq)
        self._seen_watermark.move_to_end(wm_key)
        while len(self._seen_watermark) > self._max_watermarks:
            self._seen_watermark.popitem(last=False)
        self._total_appended += 1

        if self._redis is not None:
            stream_key = self._stream_key(provider_id, instrument_id)
            try:
                encoded = orjson_dumps_str(record)
                await self._redis.xadd(
                    stream_key,
                    {
                        "seq": str(int(seq)),
                        "epoch": stream_epoch,
                        "feed_id": feed_id,
                        "data": encoded,
                    },
                    maxlen=self._max_events,
                    approximate=True,
                )
                await self._redis.expire(stream_key, self._retention_sec)
            except Exception as exc:  # noqa: BLE001
                logger.debug("market_replay: Redis xadd skipped for %s: %s", stream_key, exc)
        return True

    async def _read_from_redis(self, provider_id: str, instrument_id: str) -> list[dict[str, Any]]:
        if self._redis is None:
            return []
        stream_key = self._stream_key(provider_id, instrument_id)
        out: list[dict[str, Any]] = []
        try:
            raw_entries = await self._redis.xrange(stream_key, min="-", max="+", count=self._max_events)
            for _entry_id, fields in raw_entries or []:
                raw_data = fields.get("data") if isinstance(fields, dict) else None
                if isinstance(raw_data, bytes):
                    raw_data = raw_data.decode("utf-8", errors="ignore")
                if isinstance(raw_data, str):
                    try:
                        parsed = json.loads(raw_data)
                        if isinstance(parsed, dict):
                            out.append(parsed)
                    except json.JSONDecodeError:
                        continue
        except Exception as exc:  # noqa: BLE001
            logger.debug("market_replay: Redis xrange failed for %s: %s", stream_key, exc)
        return out

    async def read_since(
        self,
        *,
        provider_id: str,
        instrument_id: str,
        after_seq: int,
        stream_epoch: str | None = None,
        limit: int = 500,
    ) -> ReplayResult:
        """Read retained events strictly after `after_seq` for `(provider_id, instrument_id)`.

        Checks local bounded ring first; falls back to Redis Stream when ring is absent, empty,
        or does not cover `after_seq + 1` (e.g. after backend worker restart).
        Reports `expired=True` + `error_code="REPLAY_EXPIRED"` if `after_seq` precedes the oldest
        retained sequence, detects internal sequence gaps (`has_gap`, `gap_ranges`), and reports
        `has_more=True` when additional events remain beyond `limit`.
        """
        eff_limit = max(1, min(int(limit), 2000))
        now_ms = int(time.time() * 1000)
        ring_key = (provider_id, instrument_id)
        records: list[dict[str, Any]] = []

        ring = self._rings.get(ring_key)
        if ring is not None:
            self._evict_expired_from_ring(ring, now_ms)
            records = list(ring)

        filtered_ring = [r for r in records if stream_epoch is None or r.get("stream_epoch") == stream_epoch]
        need_redis_fallback = self._redis is not None and (
            not filtered_ring or (after_seq >= 0 and int(filtered_ring[0]["seq"]) > (after_seq + 1))
        )
        if need_redis_fallback:
            redis_records = await self._read_from_redis(provider_id, instrument_id)
            if redis_records:
                records = redis_records

        if stream_epoch is not None:
            records = [r for r in records if r.get("stream_epoch") == stream_epoch]

        if not records:
            expired = after_seq > 0
            if expired:
                self._total_expired_requests += 1
            return ReplayResult(
                events=[],
                expired=expired,
                highest_seq=after_seq,
                oldest_seq=None,
                error_code="REPLAY_EXPIRED" if expired else None,
                has_more=False,
                has_gap=False,
                gap_ranges=[],
            )

        oldest_seq = int(records[0]["seq"])
        highest_seq = int(records[-1]["seq"])
        # If the client wants events after `after_seq`, the next expected seq is `after_seq + 1`.
        # If `oldest_seq > after_seq + 1`, we already evicted events between `after_seq + 1` and `oldest_seq - 1`.
        expired = after_seq >= 0 and oldest_seq > (after_seq + 1)
        if expired:
            self._total_expired_requests += 1

        all_matched = [
            {k: v for k, v in r.items() if k != "_stored_at_ms"}
            for r in records
            if int(r["seq"]) > after_seq
        ]
        has_more = len(all_matched) > eff_limit
        matched = all_matched[:eff_limit]

        # Detect internal sequence gaps across matched events (starting from after_seq + 1 when after_seq > 0)
        gap_ranges: list[tuple[int, int]] = []
        if matched:
            expected_seq = (after_seq + 1) if after_seq > 0 else int(matched[0]["seq"])
            for ev in matched:
                ev_seq = int(ev["seq"])
                if ev_seq > expected_seq:
                    gap_ranges.append((expected_seq, ev_seq - 1))
                expected_seq = ev_seq + 1

        return ReplayResult(
            events=matched,
            expired=expired,
            highest_seq=highest_seq,
            oldest_seq=oldest_seq,
            error_code="REPLAY_EXPIRED" if expired else None,
            has_more=has_more,
            has_gap=bool(gap_ranges),
            gap_ranges=gap_ranges,
        )

    def get_metrics(self) -> dict[str, Any]:
        total_items = sum(len(r) for r in self._rings.values())
        oldest_age_ms = 0
        now_ms = int(time.time() * 1000)
        for r in self._rings.values():
            if r:
                age = max(0, now_ms - int(r[0].get("_stored_at_ms") or now_ms))
                if age > oldest_age_ms:
                    oldest_age_ms = age
        return {
            "streams_count": len(self._rings),
            "watermarks_count": len(self._seen_watermark),
            "buffered_events": total_items,
            "oldest_age_ms": oldest_age_ms,
            "max_events_per_stream": self._max_events,
            "retention_sec": self._retention_sec,
            "total_appended": self._total_appended,
            "total_duplicates_skipped": self._total_duplicates_skipped,
            "total_expired_requests": self._total_expired_requests,
            "redis_attached": self._redis is not None,
        }
