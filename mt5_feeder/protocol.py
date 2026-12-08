"""Protocol V2 message builders, strict validators, and raw market-data normalization.

Design invariants (Master Spec Section 4):
- Strict UTF-8 JSON; non-finite numbers (NaN, Infinity, -Infinity) are ALWAYS rejected.
- Full source floating-point precision preserved (no global round(5)).
- Honest raw fields: genuine source zeros are preserved; missing/unavailable API fields
  are represented as explicit null (`None`), never fabricated (`Last = Mid`, `volume = 1.0`,
  `ask = bid`, or `time = now()`).
- Derived fields (`mid`, `spread`, `quote_direction`) are computed ONLY from valid inputs
  and kept strictly separate from raw broker fields and confirmed trade aggressor `trade_side`.
- Constant-time API key verification and frame/batch size bounds enforced before allocation.
"""

from __future__ import annotations

import hmac
import json
import math
from typing import Any

SCHEMA_VERSION = 2
MAX_FRAME_BYTES = 4 * 1024 * 1024  # 4 MiB
MAX_BATCH_EVENTS = 512

RPC_MAX_BARS = 2000
RPC_MAX_TICKS = 1000
RPC_MAX_QUOTES = 100

SUPPORTED_CAPABILITIES: tuple[str, ...] = (
    "tick_batch",
    "catalog_snapshot",
    "dom_snapshot",
    "bar_update",
    "heartbeat",
    "ack",
    "resume",
    "gap",
    "replay",
    "rpc",
)

RPC_METHODS: frozenset[str] = frozenset(
    {"get_quotes", "get_bars", "get_ticks", "subscribe_dom", "unsubscribe_dom"}
)

RPC_ERROR_CODES: frozenset[str] = frozenset(
    {
        "INVALID_REQUEST",
        "UNKNOWN_INSTRUMENT",
        "TIMEOUT",
        "IPC_UNAVAILABLE",
        "HISTORY_INCOMPLETE",
        "REPLAY_EXPIRED",
        "OVERLOADED",
    }
)

# MT5 MqlTick flags bitmask (MetaTrader5 documentation)
TICK_FLAG_BID = 2
TICK_FLAG_ASK = 4
TICK_FLAG_LAST = 8
TICK_FLAG_VOLUME = 16
TICK_FLAG_BUY = 32
TICK_FLAG_SELL = 64

# Book entry types mapped from MT5 BOOK_TYPE_*
BOOK_TYPE_MAP: dict[int, str] = {
    1: "ask_limit",  # BOOK_TYPE_SELL
    2: "bid_limit",  # BOOK_TYPE_BUY
    3: "ask_market",  # BOOK_TYPE_SELL_MARKET
    4: "bid_market",  # BOOK_TYPE_BUY_MARKET
}

VALID_BOOK_TYPES: frozenset[str] = frozenset(
    {"bid_limit", "ask_limit", "bid_market", "ask_market", "l1_quote", "unknown"}
)


class ProtocolValidationError(ValueError):
    """Raised when a Protocol V2 frame or payload violates schema, type, finiteness, or size bounds."""

    def __init__(self, message: str, *, error_code: str = "INVALID_REQUEST") -> None:
        super().__init__(message)
        self.error_code = error_code


def verify_api_key(provided: str | None, expected: str | None) -> bool:
    """Constant-time API key comparison."""
    if not expected:
        return False
    if not provided:
        return False
    return hmac.compare_digest(provided.encode("utf-8"), expected.encode("utf-8"))


def _reject_nonfinite_constant(token: str) -> Any:
    raise ProtocolValidationError(f"Non-finite JSON constant rejected: {token}")


def _assert_no_nonfinite(value: Any, path: str = "$") -> None:
    """Recursively verify that no NaN/Infinity float exists anywhere in the payload."""
    if isinstance(value, float):
        if not math.isfinite(value):
            raise ProtocolValidationError(f"Non-finite float at {path}: {value!r}")
    elif isinstance(value, dict):
        for k, v in value.items():
            _assert_no_nonfinite(v, f"{path}.{k}")
    elif isinstance(value, list | tuple):
        for idx, item in enumerate(value):
            _assert_no_nonfinite(item, f"{path}[{idx}]")


def dumps_strict(payload: dict[str, Any], *, max_bytes: int = MAX_FRAME_BYTES) -> str:
    """Serialize a Protocol V2 message to UTF-8 JSON, rejecting NaN/Infinity and oversized frames."""
    _assert_no_nonfinite(payload)
    try:
        encoded = json.dumps(payload, allow_nan=False, separators=(",", ":"))
    except ValueError as exc:
        raise ProtocolValidationError(f"JSON serialization rejected: {exc}") from exc
    if len(encoded.encode("utf-8")) > max_bytes:
        raise ProtocolValidationError(
            f"Encoded frame exceeds max_bytes ({max_bytes})",
            error_code="OVERLOADED",
        )
    return encoded


def loads_strict(raw: str | bytes, *, max_bytes: int = MAX_FRAME_BYTES) -> dict[str, Any]:
    """Parse a JSON frame with strict byte limit and NaN/Infinity rejection before allocation."""
    if isinstance(raw, bytes):
        if len(raw) > max_bytes:
            raise ProtocolValidationError(
                f"Frame size {len(raw)} exceeds limit {max_bytes}",
                error_code="OVERLOADED",
            )
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ProtocolValidationError(f"Invalid UTF-8 frame: {exc}") from exc
    elif isinstance(raw, str):
        raw_len = len(raw.encode("utf-8"))
        if raw_len > max_bytes:
            raise ProtocolValidationError(
                f"Frame size {raw_len} exceeds limit {max_bytes}",
                error_code="OVERLOADED",
            )
        text = raw
    else:
        raise ProtocolValidationError("Frame must be str or bytes")

    try:
        data = json.loads(text, parse_constant=_reject_nonfinite_constant)
    except ProtocolValidationError:
        raise
    except json.JSONDecodeError as exc:
        raise ProtocolValidationError(f"Malformed JSON: {exc}") from exc

    if not isinstance(data, dict):
        raise ProtocolValidationError("Protocol V2 frame root must be a JSON object")
    _assert_no_nonfinite(data)
    return data


def _req_str(obj: dict[str, Any], key: str, *, allow_empty: bool = False) -> str:
    val = obj.get(key)
    if not isinstance(val, str):
        raise ProtocolValidationError(f"Field '{key}' must be a string")
    if not allow_empty and not val.strip():
        raise ProtocolValidationError(f"Field '{key}' must be non-empty")
    return val


def _req_int(obj: dict[str, Any], key: str, *, minimum: int | None = None, maximum: int | None = None) -> int:
    val = obj.get(key)
    if not isinstance(val, int) or isinstance(val, bool):
        raise ProtocolValidationError(f"Field '{key}' must be an integer")
    if minimum is not None and val < minimum:
        raise ProtocolValidationError(f"Field '{key}' must be >= {minimum}")
    if maximum is not None and val > maximum:
        raise ProtocolValidationError(f"Field '{key}' must be <= {maximum}")
    return val


def _opt_int_field(obj: dict[str, Any], key: str, *, minimum: int | None = None) -> int | None:
    val = obj.get(key)
    if val is None:
        return None
    if not isinstance(val, int) or isinstance(val, bool):
        raise ProtocolValidationError(f"Field '{key}' must be int or null")
    if minimum is not None and val < minimum:
        raise ProtocolValidationError(f"Field '{key}' must be >= {minimum}")
    return val


def _opt_num_field(obj: dict[str, Any], key: str) -> float | None:
    val = obj.get(key)
    if val is None:
        return None
    if isinstance(val, bool) or not isinstance(val, int | float):
        raise ProtocolValidationError(f"Field '{key}' must be finite number or null")
    fval = float(val)
    if not math.isfinite(fval):
        raise ProtocolValidationError(f"Field '{key}' must be finite")
    return fval


def _req_num_field(obj: dict[str, Any], key: str) -> float:
    val = _opt_num_field(obj, key)
    if val is None:
        raise ProtocolValidationError(f"Field '{key}' is required and must be a finite number")
    return val


def _req_bool(obj: dict[str, Any], key: str) -> bool:
    val = obj.get(key)
    if not isinstance(val, bool):
        raise ProtocolValidationError(f"Field '{key}' must be boolean")
    return val


def _req_list(obj: dict[str, Any], key: str, *, max_len: int | None = None) -> list[Any]:
    val = obj.get(key)
    if not isinstance(val, list):
        raise ProtocolValidationError(f"Field '{key}' must be a list")
    if max_len is not None and len(val) > max_len:
        raise ProtocolValidationError(f"Field '{key}' exceeds max length {max_len}", error_code="OVERLOADED")
    return val


def _validate_envelope_base(msg: dict[str, Any], expected_type: str) -> None:
    if msg.get("type") != expected_type:
        raise ProtocolValidationError(f"Expected message type '{expected_type}', got {msg.get('type')!r}")
    sv = _req_int(msg, "schema_version")
    if sv != SCHEMA_VERSION:
        raise ProtocolValidationError(f"Unsupported schema_version: {sv} (expected {SCHEMA_VERSION})")
    _req_str(msg, "feed_id")
    _req_str(msg, "stream_epoch")


# ---------------------------------------------------------------------------
# Raw tick normalization (truthful raw fields, zero preserved, null if absent)
# ---------------------------------------------------------------------------


def _coerce_raw_float(val: Any, flag_name: str, quality_flags: list[str]) -> float | None:
    if val is None:
        return None
    if isinstance(val, bool):
        quality_flags.append(flag_name)
        return None
    try:
        f = float(val)
    except (TypeError, ValueError):
        quality_flags.append(flag_name)
        return None
    if not math.isfinite(f):
        quality_flags.append("nan_or_inf_rejected")
        return None
    return f


def _coerce_raw_int(val: Any, flag_name: str, quality_flags: list[str]) -> int | None:
    if val is None:
        return None
    if isinstance(val, bool):
        quality_flags.append(flag_name)
        return None
    try:
        if isinstance(val, float) and not math.isfinite(val):
            quality_flags.append("nan_or_inf_rejected")
            return None
        return int(val)
    except (TypeError, ValueError):
        quality_flags.append(flag_name)
        return None


def normalize_raw_tick(
    *,
    seq: int,
    capture_time_utc_ms: int,
    bid: Any = None,
    ask: Any = None,
    last: Any = None,
    volume_integer: Any = None,
    volume_real: Any = None,
    flags: Any = None,
    source_time_ms_raw: Any = None,
    source_time_utc_ms: int | None = None,
    utc_mapping_confirmed: bool = True,
    prev_mid: float | None = None,
) -> dict[str, Any]:
    """Normalize a raw broker tick into a Protocol V2 tick event without fabricating missing values.

    - Preserves genuine 0 values in raw fields (bid, ask, last_raw, volume_integer, volume_real).
    - Represents unavailable normalized `last` as `None` (with `last_unavailable` flag) when raw last
      is missing or zero sentinel (`0.0`), while preserving `last_raw`.
    - Never substitutes `last = mid`, `volume = 1.0`, `ask = bid`, or `source_time = now()`.
    - Rejects/nullifies NaN/Infinity fields and flags `nan_or_inf_rejected`.
    - Flags crossed quotes (`bid > ask`) without fabricating valid `mid` or `spread`.
    - Preserves full floating-point precision (no global `round(5)`).
    """
    qflags: list[str] = []

    bid_f = _coerce_raw_float(bid, "invalid_price", qflags)
    ask_f = _coerce_raw_float(ask, "invalid_price", qflags)
    last_raw_f = _coerce_raw_float(last, "invalid_price", qflags)
    vol_int = _coerce_raw_int(volume_integer, "volume_unavailable", qflags)
    vol_real = _coerce_raw_float(volume_real, "volume_unavailable", qflags)
    flags_int = _coerce_raw_int(flags, "invalid_flags", qflags)
    raw_ts = _coerce_raw_int(source_time_ms_raw, "missing_source_time", qflags)

    if raw_ts is None or raw_ts <= 0:
        raw_ts = None
        qflags.append("missing_source_time")

    if source_time_utc_ms is not None:
        utc_ts: int | None = source_time_utc_ms if source_time_utc_ms > 0 else None
    elif raw_ts is not None and utc_mapping_confirmed:
        utc_ts = raw_ts
    else:
        utc_ts = None
        if raw_ts is not None and not utc_mapping_confirmed:
            qflags.append("utc_mapping_uncertain")

    # Price validity checks (preserve zero raw values; never fabricate opposite side)
    if bid_f is None:
        qflags.append("missing_bid")
    elif bid_f == 0.0:
        qflags.append("zero_bid")
    elif bid_f < 0.0:
        qflags.append("invalid_price")

    if ask_f is None:
        qflags.append("missing_ask")
    elif ask_f == 0.0:
        qflags.append("zero_ask")
    elif ask_f < 0.0:
        qflags.append("invalid_price")

    two_sided_valid = (
        bid_f is not None
        and ask_f is not None
        and bid_f > 0.0
        and ask_f > 0.0
        and bid_f <= ask_f
    )
    if bid_f is not None and ask_f is not None and bid_f > 0.0 and ask_f > 0.0 and bid_f > ask_f:
        qflags.append("crossed_quote")
    elif (bid_f is not None and bid_f > 0.0) != (ask_f is not None and ask_f > 0.0):
        qflags.append("one_sided_quote")

    # Normalized last: 0.0 sentinel or absent => None (preserve raw separately in last_raw)
    if last_raw_f is None or last_raw_f <= 0.0:
        last_norm: float | None = None
        qflags.append("last_unavailable")
    else:
        last_norm = last_raw_f

    if vol_int is None and vol_real is None:
        qflags.append("volume_unavailable")

    # Derived fields: ONLY when valid two-sided quote; exact precision (no round(5))
    mid: float | None = (bid_f + ask_f) / 2.0 if two_sided_valid else None
    spread: float | None = (ask_f - bid_f) if two_sided_valid else None

    quote_direction: str | None = None
    if mid is not None and prev_mid is not None:
        if mid > prev_mid:
            quote_direction = "up"
        elif mid < prev_mid:
            quote_direction = "down"
        else:
            quote_direction = "unchanged"

    # Confirmed trade aggressor side ONLY from broker flags (never inferred from mid!)
    trade_side: str | None = None
    kind = "quote"
    if flags_int is not None:
        has_buy = bool(flags_int & TICK_FLAG_BUY)
        has_sell = bool(flags_int & TICK_FLAG_SELL)
        if has_buy and not has_sell:
            trade_side = "buy"
        elif has_sell and not has_buy:
            trade_side = "sell"

        has_trade = bool(flags_int & (TICK_FLAG_LAST | TICK_FLAG_BUY | TICK_FLAG_SELL))
        has_quote = bool(flags_int & (TICK_FLAG_BID | TICK_FLAG_ASK))
        has_vol = bool(flags_int & TICK_FLAG_VOLUME)
        if has_trade and last_norm is not None:
            kind = "trade"
        elif has_vol and not has_quote and not has_trade:
            kind = "volume_update"
    elif last_norm is not None and not two_sided_valid:
        kind = "trade"

    # Deduplicate quality flags preserving deterministic order
    seen_qf: set[str] = set()
    dedup_qflags: list[str] = []
    for qf in qflags:
        if qf not in seen_qf:
            seen_qf.add(qf)
            dedup_qflags.append(qf)

    return {
        "seq": int(seq),
        "source_time_ms_raw": raw_ts,
        "source_time_utc_ms": utc_ts,
        "capture_time_utc_ms": int(capture_time_utc_ms),
        "bid": bid_f,
        "ask": ask_f,
        "last": last_norm,
        "last_raw": last_raw_f,
        "volume_integer": vol_int,
        "volume_real": vol_real,
        "flags": flags_int,
        "mid": mid,
        "spread": spread,
        "price_valid": two_sided_valid,
        "quote_direction": quote_direction,
        "trade_side": trade_side,
        "quality_flags": dedup_qflags,
        "kind": kind,
    }


# ---------------------------------------------------------------------------
# Protocol V2 Message Builders
# ---------------------------------------------------------------------------


def build_hello(
    *,
    feed_id: str,
    stream_epoch: str,
    catalog_revision: int,
    implementation_version: str = "dev",
    capabilities: list[str] | tuple[str, ...] = SUPPORTED_CAPABILITIES,
) -> dict[str, Any]:
    msg = {
        "type": "hello",
        "schema_version": SCHEMA_VERSION,
        "feed_id": feed_id,
        "stream_epoch": stream_epoch,
        "capabilities": list(capabilities),
        "catalog_revision": int(catalog_revision),
        "implementation_version": implementation_version,
    }
    return validate_hello(msg)


def build_tick_batch(
    *,
    feed_id: str,
    stream_epoch: str,
    instrument_id: str,
    provider_id: str,
    broker_symbol: str,
    events: list[dict[str, Any]],
    is_replay: bool = False,
) -> dict[str, Any]:
    if not events:
        raise ProtocolValidationError("tick_batch must contain at least one event")
    first_seq = int(events[0]["seq"])
    msg: dict[str, Any] = {
        "type": "tick_batch",
        "schema_version": SCHEMA_VERSION,
        "feed_id": feed_id,
        "stream_epoch": stream_epoch,
        "instrument_id": instrument_id,
        "provider_id": provider_id,
        "broker_symbol": broker_symbol,
        "first_seq": first_seq,
        "events": events,
    }
    if is_replay:
        msg["is_replay"] = True
    return validate_tick_batch(msg)


def build_catalog_snapshot(
    *,
    feed_id: str,
    stream_epoch: str,
    catalog_revision: int,
    entries: list[dict[str, Any]],
    collisions: list[dict[str, Any]],
    subscription_failures: list[str] | None = None,
    discovered_new_symbols: list[str] | None = None,
) -> dict[str, Any]:
    msg = {
        "type": "catalog_snapshot",
        "schema_version": SCHEMA_VERSION,
        "feed_id": feed_id,
        "stream_epoch": stream_epoch,
        "catalog_revision": int(catalog_revision),
        "entries": entries,
        "collisions": collisions,
        "subscription_failures": list(subscription_failures or []),
        "discovered_new_symbols": list(discovered_new_symbols or []),
    }
    return validate_catalog_snapshot(msg)


def build_dom_snapshot(
    *,
    feed_id: str,
    stream_epoch: str,
    instrument_id: str,
    provider_id: str,
    broker_symbol: str,
    seq: int,
    capture_time_utc_ms: int,
    depth_mode: str,
    bids: list[dict[str, Any]],
    asks: list[dict[str, Any]],
    complete_snapshot: bool = True,
    source_time_ms_raw: int | None = None,
    source_time_utc_ms: int | None = None,
    quality_flags: list[str] | None = None,
) -> dict[str, Any]:
    msg = {
        "type": "dom_snapshot",
        "schema_version": SCHEMA_VERSION,
        "feed_id": feed_id,
        "stream_epoch": stream_epoch,
        "instrument_id": instrument_id,
        "provider_id": provider_id,
        "broker_symbol": broker_symbol,
        "seq": int(seq),
        "capture_time_utc_ms": int(capture_time_utc_ms),
        "source_time_ms_raw": source_time_ms_raw,
        "source_time_utc_ms": source_time_utc_ms,
        "depth_mode": depth_mode,
        "bids": bids,
        "asks": asks,
        "complete_snapshot": bool(complete_snapshot),
        "quality_flags": list(quality_flags or []),
    }
    return validate_dom_snapshot(msg)


def build_bar_update(
    *,
    feed_id: str,
    stream_epoch: str,
    instrument_id: str,
    provider_id: str,
    broker_symbol: str,
    timeframe: str,
    open_time_utc_ms: int,
    close_time_utc_ms: int,
    chart_mode: str,
    open_price: float,
    high_price: float,
    low_price: float,
    close_price: float,
    tick_volume: int,
    real_volume: float | None,
    revision: int,
    final: bool,
    authoritative: bool,
    through_seq: int | None = None,
    quality_flags: list[str] | None = None,
) -> dict[str, Any]:
    msg = {
        "type": "bar_update",
        "schema_version": SCHEMA_VERSION,
        "feed_id": feed_id,
        "stream_epoch": stream_epoch,
        "instrument_id": instrument_id,
        "provider_id": provider_id,
        "broker_symbol": broker_symbol,
        "timeframe": timeframe,
        "open_time_utc_ms": int(open_time_utc_ms),
        "close_time_utc_ms": int(close_time_utc_ms),
        "chart_mode": chart_mode,
        "open": open_price,
        "high": high_price,
        "low": low_price,
        "close": close_price,
        "tick_volume": int(tick_volume),
        "real_volume": real_volume,
        "revision": int(revision),
        "final": bool(final),
        "authoritative": bool(authoritative),
        "through_seq": through_seq,
        "quality_flags": list(quality_flags or []),
    }
    return validate_bar_update(msg)


def build_heartbeat(
    *,
    feed_id: str,
    stream_epoch: str,
    capture_state: str,
    ipc_state: str,
    catalog_count: int,
    last_successful_ipc_utc_ms: int | None,
    queue_depth: int,
    queue_oldest_age_ms: int,
    latest_acked_seq: int,
    metrics: dict[str, Any] | None = None,
) -> dict[str, Any]:
    msg: dict[str, Any] = {
        "type": "heartbeat",
        "schema_version": SCHEMA_VERSION,
        "feed_id": feed_id,
        "stream_epoch": stream_epoch,
        "capture_state": capture_state,
        "ipc_state": ipc_state,
        "catalog_count": int(catalog_count),
        "last_successful_ipc_utc_ms": last_successful_ipc_utc_ms,
        "queue_depth": int(queue_depth),
        "queue_oldest_age_ms": int(queue_oldest_age_ms),
        "latest_acked_seq": int(latest_acked_seq),
    }
    if metrics is not None:
        msg["metrics"] = metrics
    return validate_heartbeat(msg)


def build_ack(
    *,
    feed_id: str,
    stream_epoch: str,
    instrument_id: str,
    highest_contiguous_durable_seq: int,
    highest_delivered_seq: int | None = None,
    highest_resolved_seq: int | None = None,
) -> dict[str, Any]:
    msg: dict[str, Any] = {
        "type": "ack",
        "schema_version": SCHEMA_VERSION,
        "feed_id": feed_id,
        "stream_epoch": stream_epoch,
        "instrument_id": instrument_id,
        "highest_contiguous_durable_seq": int(highest_contiguous_durable_seq),
    }
    if highest_delivered_seq is not None:
        msg["highest_delivered_seq"] = int(highest_delivered_seq)
    if highest_resolved_seq is not None:
        msg["highest_resolved_seq"] = int(highest_resolved_seq)
    return validate_ack(msg)


def build_resume(
    *,
    feed_id: str,
    stream_epoch: str,
    cursors: list[dict[str, Any]],
) -> dict[str, Any]:
    msg = {
        "type": "resume",
        "schema_version": SCHEMA_VERSION,
        "feed_id": feed_id,
        "stream_epoch": stream_epoch,
        "cursors": cursors,
    }
    return validate_resume(msg)


def build_gap(
    *,
    feed_id: str,
    stream_epoch: str,
    instrument_id: str,
    reason: str,
    recoverable: bool,
    from_seq: int | None = None,
    to_seq: int | None = None,
    from_source_time_ms: int | None = None,
    to_source_time_ms: int | None = None,
    evidence: dict[str, Any] | None = None,
) -> dict[str, Any]:
    msg: dict[str, Any] = {
        "type": "gap",
        "schema_version": SCHEMA_VERSION,
        "feed_id": feed_id,
        "stream_epoch": stream_epoch,
        "instrument_id": instrument_id,
        "from_seq": from_seq,
        "to_seq": to_seq,
        "from_source_time_ms": from_source_time_ms,
        "to_source_time_ms": to_source_time_ms,
        "reason": reason,
        "recoverable": bool(recoverable),
    }
    if evidence is not None:
        msg["evidence"] = evidence
    return validate_gap(msg)


def build_rpc_request(
    *,
    feed_id: str,
    stream_epoch: str,
    req_id: str,
    method: str,
    instrument_id: str | None = None,
    params: dict[str, Any] | None = None,
    deadline_utc_ms: int | None = None,
) -> dict[str, Any]:
    msg = {
        "type": "rpc_request",
        "schema_version": SCHEMA_VERSION,
        "feed_id": feed_id,
        "stream_epoch": stream_epoch,
        "req_id": req_id,
        "method": method,
        "instrument_id": instrument_id,
        "params": dict(params or {}),
        "deadline_utc_ms": deadline_utc_ms,
    }
    return validate_rpc_request(msg)


def build_rpc_response(
    *,
    feed_id: str,
    stream_epoch: str,
    req_id: str,
    method: str,
    status: str,
    data: Any = None,
    error_code: str | None = None,
    instrument_id: str | None = None,
) -> dict[str, Any]:
    msg = {
        "type": "rpc_response",
        "schema_version": SCHEMA_VERSION,
        "feed_id": feed_id,
        "stream_epoch": stream_epoch,
        "req_id": req_id,
        "method": method,
        "instrument_id": instrument_id,
        "status": status,
        "data": data,
        "error_code": error_code,
    }
    return validate_rpc_response(msg)


# ---------------------------------------------------------------------------
# Protocol V2 Strict Validators
# ---------------------------------------------------------------------------


def validate_hello(msg: dict[str, Any]) -> dict[str, Any]:
    _assert_no_nonfinite(msg)
    _validate_envelope_base(msg, "hello")
    caps = _req_list(msg, "capabilities", max_len=64)
    for cap in caps:
        if not isinstance(cap, str) or not cap.strip():
            raise ProtocolValidationError("Each capability must be a non-empty string")
    _req_int(msg, "catalog_revision", minimum=0)
    _req_str(msg, "implementation_version")
    return msg


def validate_tick_event(ev: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(ev, dict):
        raise ProtocolValidationError("Tick event must be an object")
    _assert_no_nonfinite(ev)
    _req_int(ev, "seq", minimum=0)
    _opt_int_field(ev, "source_time_ms_raw", minimum=1)
    _opt_int_field(ev, "source_time_utc_ms", minimum=1)
    _req_int(ev, "capture_time_utc_ms", minimum=1)
    _opt_num_field(ev, "bid")
    _opt_num_field(ev, "ask")
    _opt_num_field(ev, "last")
    if "last_raw" in ev:
        _opt_num_field(ev, "last_raw")
    _opt_int_field(ev, "volume_integer", minimum=0)
    vol_real = _opt_num_field(ev, "volume_real")
    if vol_real is not None and vol_real < 0:
        raise ProtocolValidationError("Field 'volume_real' must be >= 0")
    _opt_int_field(ev, "flags", minimum=0)
    qflags = _req_list(ev, "quality_flags", max_len=32)
    for qf in qflags:
        if not isinstance(qf, str) or not qf:
            raise ProtocolValidationError("quality_flags items must be non-empty strings")
    kind = _req_str(ev, "kind")
    if kind not in ("quote", "trade", "volume_update"):
        raise ProtocolValidationError(f"Invalid tick kind: {kind!r}")
    if "trade_side" in ev and ev["trade_side"] is not None and ev["trade_side"] not in ("buy", "sell"):
        raise ProtocolValidationError(f"Invalid trade_side: {ev['trade_side']!r}")
    if (
        "quote_direction" in ev
        and ev["quote_direction"] is not None
        and ev["quote_direction"] not in ("up", "down", "unchanged")
    ):
        raise ProtocolValidationError(f"Invalid quote_direction: {ev['quote_direction']!r}")
    return ev


def validate_tick_batch(msg: dict[str, Any]) -> dict[str, Any]:
    _assert_no_nonfinite(msg)
    _validate_envelope_base(msg, "tick_batch")
    _req_str(msg, "instrument_id")
    _req_str(msg, "provider_id")
    _req_str(msg, "broker_symbol")
    first_seq = _req_int(msg, "first_seq", minimum=0)
    events = _req_list(msg, "events", max_len=MAX_BATCH_EVENTS)
    if not events:
        raise ProtocolValidationError("tick_batch.events must not be empty")
    prev_seq: int | None = None
    for idx, ev in enumerate(events):
        validate_tick_event(ev)
        seq = ev["seq"]
        if idx == 0 and seq != first_seq:
            raise ProtocolValidationError(f"first_seq ({first_seq}) != events[0].seq ({seq})")
        if prev_seq is not None and seq <= prev_seq:
            raise ProtocolValidationError(f"tick_batch sequences must be strictly ascending ({prev_seq} -> {seq})")
        prev_seq = seq
    return msg


def validate_catalog_snapshot(msg: dict[str, Any]) -> dict[str, Any]:
    _assert_no_nonfinite(msg)
    _validate_envelope_base(msg, "catalog_snapshot")
    _req_int(msg, "catalog_revision", minimum=0)
    entries = _req_list(msg, "entries", max_len=10_000)
    seen_ids: set[str] = set()
    for entry in entries:
        if not isinstance(entry, dict):
            raise ProtocolValidationError("Catalog entry must be an object")
        iid = _req_str(entry, "instrument_id")
        if iid in seen_ids:
            raise ProtocolValidationError(f"Duplicate instrument_id in catalog_snapshot: {iid}")
        seen_ids.add(iid)
        _req_str(entry, "broker_symbol")
        _req_str(entry, "canonical_symbol")
        _req_str(entry, "server_id")
        _req_str(entry, "account_type")
        if entry.get("chart_mode") is not None and entry["chart_mode"] not in ("BID", "LAST"):
            raise ProtocolValidationError(f"Invalid chart_mode: {entry['chart_mode']!r}")
    collisions = _req_list(msg, "collisions", max_len=5_000)
    for col in collisions:
        if not isinstance(col, dict):
            raise ProtocolValidationError("Catalog collision must be an object")
        _req_str(col, "canonical_symbol")
        _req_list(col, "broker_symbols")
        _req_str(col, "chosen_broker_symbol")
    return msg


def _validate_dom_level(level: Any) -> None:
    if not isinstance(level, dict):
        raise ProtocolValidationError("DOM level must be an object")
    price = _req_num_field(level, "price")
    if price <= 0:
        raise ProtocolValidationError("DOM level price must be > 0")
    size = _opt_num_field(level, "size")
    if size is not None and size < 0:
        raise ProtocolValidationError("DOM level size must be >= 0 or null")
    btype = _req_str(level, "book_type")
    if btype not in VALID_BOOK_TYPES:
        raise ProtocolValidationError(f"Invalid DOM book_type: {btype!r}")


def validate_dom_snapshot(msg: dict[str, Any]) -> dict[str, Any]:
    _assert_no_nonfinite(msg)
    _validate_envelope_base(msg, "dom_snapshot")
    _req_str(msg, "instrument_id")
    _req_str(msg, "provider_id")
    _req_str(msg, "broker_symbol")
    _req_int(msg, "seq", minimum=0)
    _req_int(msg, "capture_time_utc_ms", minimum=1)
    _opt_int_field(msg, "source_time_ms_raw", minimum=1)
    _opt_int_field(msg, "source_time_utc_ms", minimum=1)
    depth_mode = _req_str(msg, "depth_mode")
    if depth_mode not in ("L1", "L2"):
        raise ProtocolValidationError(f"Invalid depth_mode: {depth_mode!r}")
    bids = _req_list(msg, "bids", max_len=200)
    asks = _req_list(msg, "asks", max_len=200)
    for lvl in bids:
        _validate_dom_level(lvl)
    for lvl in asks:
        _validate_dom_level(lvl)
    _req_bool(msg, "complete_snapshot")
    _req_list(msg, "quality_flags", max_len=32)
    return msg


def validate_bar_update(msg: dict[str, Any]) -> dict[str, Any]:
    _assert_no_nonfinite(msg)
    _validate_envelope_base(msg, "bar_update")
    _req_str(msg, "instrument_id")
    _req_str(msg, "provider_id")
    _req_str(msg, "broker_symbol")
    _req_str(msg, "timeframe")
    open_ms = _req_int(msg, "open_time_utc_ms", minimum=1)
    close_ms = _req_int(msg, "close_time_utc_ms", minimum=1)
    if close_ms < open_ms:
        raise ProtocolValidationError("bar_update close_time_utc_ms must be >= open_time_utc_ms")
    chart_mode = _req_str(msg, "chart_mode")
    if chart_mode not in ("BID", "LAST"):
        raise ProtocolValidationError(f"Invalid bar chart_mode: {chart_mode!r}")
    o = _req_num_field(msg, "open")
    h = _req_num_field(msg, "high")
    lo = _req_num_field(msg, "low")
    c = _req_num_field(msg, "close")
    qflags = _req_list(msg, "quality_flags", max_len=32)
    if (
        any(p <= 0 for p in (o, h, lo, c)) or h < max(o, c, lo) or lo > min(o, c, h)
    ) and "invalid_ohlc" not in qflags:
        raise ProtocolValidationError("Invalid OHLC invariants without 'invalid_ohlc' quality_flag")
    _req_int(msg, "tick_volume", minimum=0)
    real_vol = _opt_num_field(msg, "real_volume")
    if real_vol is not None and real_vol < 0:
        raise ProtocolValidationError("real_volume must be >= 0 or null")
    _req_int(msg, "revision", minimum=0)
    _req_bool(msg, "final")
    _req_bool(msg, "authoritative")
    _opt_int_field(msg, "through_seq", minimum=0)
    return msg


def validate_heartbeat(msg: dict[str, Any]) -> dict[str, Any]:
    _assert_no_nonfinite(msg)
    _validate_envelope_base(msg, "heartbeat")
    _req_str(msg, "capture_state")
    _req_str(msg, "ipc_state")
    _req_int(msg, "catalog_count", minimum=0)
    _opt_int_field(msg, "last_successful_ipc_utc_ms", minimum=1)
    _req_int(msg, "queue_depth", minimum=0)
    _req_int(msg, "queue_oldest_age_ms", minimum=0)
    _req_int(msg, "latest_acked_seq", minimum=0)
    return msg


def validate_ack(msg: dict[str, Any]) -> dict[str, Any]:
    _assert_no_nonfinite(msg)
    _validate_envelope_base(msg, "ack")
    _req_str(msg, "instrument_id")
    _req_int(msg, "highest_contiguous_durable_seq", minimum=0)
    _opt_int_field(msg, "highest_delivered_seq", minimum=0)
    _opt_int_field(msg, "highest_resolved_seq", minimum=0)
    return msg


def validate_resume(msg: dict[str, Any]) -> dict[str, Any]:
    _assert_no_nonfinite(msg)
    _validate_envelope_base(msg, "resume")
    cursors = _req_list(msg, "cursors", max_len=10_000)
    for cur in cursors:
        if not isinstance(cur, dict):
            raise ProtocolValidationError("Resume cursor must be an object")
        _req_str(cur, "instrument_id")
        _req_int(cur, "after_seq", minimum=0)
    return msg


def validate_gap(msg: dict[str, Any]) -> dict[str, Any]:
    _assert_no_nonfinite(msg)
    _validate_envelope_base(msg, "gap")
    _req_str(msg, "instrument_id")
    _opt_int_field(msg, "from_seq", minimum=0)
    _opt_int_field(msg, "to_seq", minimum=0)
    _opt_int_field(msg, "from_source_time_ms", minimum=1)
    _opt_int_field(msg, "to_source_time_ms", minimum=1)
    _req_str(msg, "reason")
    _req_bool(msg, "recoverable")
    return msg


def validate_rpc_request(msg: dict[str, Any]) -> dict[str, Any]:
    _assert_no_nonfinite(msg)
    _validate_envelope_base(msg, "rpc_request")
    _req_str(msg, "req_id")
    method = _req_str(msg, "method")
    if method not in RPC_METHODS:
        raise ProtocolValidationError(f"Unsupported RPC method: {method!r}")
    if msg.get("instrument_id") is not None and not isinstance(msg["instrument_id"], str):
        raise ProtocolValidationError("Field 'instrument_id' must be string or null")
    params = msg.get("params")
    if not isinstance(params, dict):
        raise ProtocolValidationError("Field 'params' must be an object")
    _opt_int_field(msg, "deadline_utc_ms", minimum=1)

    # Enforce strict RPC bounds (bars <= 2000, ticks <= 1000, quotes <= 100)
    if method == "get_bars" and "limit" in params:
        _req_int(params, "limit", minimum=1, maximum=RPC_MAX_BARS)
    elif method == "get_ticks" and "limit" in params:
        _req_int(params, "limit", minimum=1, maximum=RPC_MAX_TICKS)
    elif method == "get_quotes":
        syms = params.get("instrument_ids", params.get("symbols", []))
        if not isinstance(syms, list) or len(syms) > RPC_MAX_QUOTES:
            raise ProtocolValidationError(
                f"get_quotes supports at most {RPC_MAX_QUOTES} instruments",
                error_code="INVALID_REQUEST",
            )
    return msg


def validate_rpc_response(msg: dict[str, Any]) -> dict[str, Any]:
    _assert_no_nonfinite(msg)
    _validate_envelope_base(msg, "rpc_response")
    _req_str(msg, "req_id")
    method = _req_str(msg, "method")
    if method not in RPC_METHODS:
        raise ProtocolValidationError(f"Unsupported RPC method: {method!r}")
    status = _req_str(msg, "status")
    if status not in ("ok", "error", "incomplete"):
        raise ProtocolValidationError(f"Invalid RPC status: {status!r}")
    err = msg.get("error_code")
    if err is not None and (not isinstance(err, str) or err not in RPC_ERROR_CODES):
        raise ProtocolValidationError(f"Invalid RPC error_code: {err!r}")
    if status == "error" and err is None:
        raise ProtocolValidationError("RPC response with status='error' must specify error_code")
    return msg


_VALIDATORS: dict[str, Any] = {
    "hello": validate_hello,
    "tick_batch": validate_tick_batch,
    "catalog_snapshot": validate_catalog_snapshot,
    "dom_snapshot": validate_dom_snapshot,
    "bar_update": validate_bar_update,
    "heartbeat": validate_heartbeat,
    "ack": validate_ack,
    "resume": validate_resume,
    "gap": validate_gap,
    "rpc_request": validate_rpc_request,
    "rpc_response": validate_rpc_response,
}


def validate_message(msg: dict[str, Any]) -> dict[str, Any]:
    """Dispatch validation for any Protocol V2 message by `type`."""
    if not isinstance(msg, dict):
        raise ProtocolValidationError("Message must be a dict")
    msg_type = msg.get("type")
    validator = _VALIDATORS.get(str(msg_type or ""))
    if validator is None:
        raise ProtocolValidationError(f"Unknown Protocol V2 message type: {msg_type!r}")
    return validator(msg)
