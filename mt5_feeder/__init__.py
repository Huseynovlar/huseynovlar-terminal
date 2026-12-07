"""Read-Only MT5 Market Data Feeder over persistent WebSocket (zero trading operations)."""

from .symbols import (
    DEFAULT_TARGET_SYMBOLS,
    CatalogCollision,
    InstrumentCatalog,
    InstrumentRecord,
    make_instrument_id,
    normalize_broker_symbol,
    resolve_broker_symbols,
    sanitize_ohlcv_bars,
)

__all__ = [
    "CatalogCollision",
    "DEFAULT_TARGET_SYMBOLS",
    "InstrumentCatalog",
    "InstrumentRecord",
    "make_instrument_id",
    "normalize_broker_symbol",
    "resolve_broker_symbols",
    "sanitize_ohlcv_bars",
]
