"""Fast ORJSON response & serialization helpers with Decimal/UUID/datetime parity."""

from __future__ import annotations

from datetime import date, datetime
from decimal import Decimal
from typing import Any
from uuid import UUID

import orjson
from fastapi.responses import JSONResponse
from pydantic import BaseModel

_ORJSON_OPTIONS = orjson.OPT_NON_STR_KEYS | orjson.OPT_SERIALIZE_NUMPY


def _orjson_default(obj: Any) -> Any:
    """Serialize types not handled natively by orjson while matching FastAPI's jsonable_encoder."""
    if isinstance(obj, Decimal):
        tup = obj.as_tuple()
        if isinstance(tup.exponent, int) and tup.exponent >= 0:
            return int(obj)
        return float(obj)
    if isinstance(obj, UUID):
        return str(obj)
    if isinstance(obj, (datetime, date)):
        return obj.isoformat()
    if isinstance(obj, (set, frozenset)):
        return list(obj)
    if isinstance(obj, bytes):
        return obj.decode("utf-8", errors="replace")
    if isinstance(obj, BaseModel):
        return obj.model_dump(mode="json")
    raise TypeError(f"Type is not JSON serializable: {type(obj).__name__}")


def orjson_dumps_bytes(payload: Any) -> bytes:
    """Serialize payload to compact UTF-8 JSON bytes using orjson."""
    return orjson.dumps(payload, default=_orjson_default, option=_ORJSON_OPTIONS)


def orjson_dumps_str(payload: Any) -> str:
    """Serialize payload once to a compact UTF-8 JSON string (ideal for WS fan-out)."""
    return orjson_dumps_bytes(payload).decode("utf-8")


class TerminalORJSONResponse(JSONResponse):
    """Default FastAPI response class powered by orjson with Decimal/UUID/datetime parity."""

    def render(self, content: Any) -> bytes:
        return orjson_dumps_bytes(content)
