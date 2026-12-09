"""Produce bounded Stage 6 history envelopes from a verified terminal session."""

from datetime import UTC, datetime
from decimal import Decimal

from app.modules.balance_ledger.history_sync import HistoryEvent


def read_deals(terminal, start: datetime, end: datetime):
    """Read one half-open UTC interval. An IPC failure must never advance a cursor."""
    if start.tzinfo is None or end.tzinfo is None or not 0 < (end - start).total_seconds() <= 86400:
        raise ValueError("Expected a positive history interval of at most one day")
    deals = terminal.history_deals_get(start.astimezone(UTC), end.astimezone(UTC))
    if deals is None:
        raise RuntimeError("MT5 history unavailable")
    events = []
    for deal in sorted(deals, key=lambda item: (item.time_msc, item.ticket)):
        if not start.timestamp() * 1000 <= deal.time_msc < end.timestamp() * 1000:
            continue
        components = {}
        for key in ("commission", "profit", "swap", "fee"):
            raw = getattr(deal, key, None)
            components[key] = format(Decimal(str(raw)), "f") if raw is not None else None
        events.append(
            HistoryEvent(
                mt5_deal_ticket=deal.ticket,
                time_msc=deal.time_msc,
                deal_type=deal.type,
                entry_type=deal.entry,
                order_ticket=deal.order,
                position_id=deal.position_id,
                magic_number=deal.magic,
                symbol=deal.symbol,
                ledger_components=components,
            )
        )
    return events


def enqueue_history(terminal, spool, start, end):
    """Retries of the same captured page use a stable ID derived from its financial contents."""
    import hashlib
    import json

    events = read_deals(terminal, start, end)
    for offset in range(0, len(events), 128):
        page = [event.model_dump(mode="json") for event in events[offset : offset + 128]]
        payload = json.dumps({"events": page}, sort_keys=True, separators=(",", ":")).encode()
        spool.append(hashlib.sha256(payload).hexdigest(), payload)
    return len(events)


def sync_window(terminal, spool, checkpoint, start, end):
    """Persist a completed interval only after all its pages have reached the local spool."""
    import json
    import os

    checkpoint.parent.mkdir(parents=True, exist_ok=True)
    count = enqueue_history(terminal, spool, start, end)
    temporary = checkpoint.with_name(checkpoint.name + ".tmp")
    with temporary.open("w", encoding="utf-8") as handle:
        json.dump({"until": end.astimezone(UTC).isoformat()}, handle)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(temporary, checkpoint)
    directory = os.open(checkpoint.parent, os.O_RDONLY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)
    return count
