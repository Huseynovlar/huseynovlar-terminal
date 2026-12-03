"""Read-Only MT5 Market Data Feeder WebSocket ingest & RPC bridge module."""

from .router import (
    INSTRUMENT_TYPE,
    PROVIDER_ID,
    MT5FeedManager,
    mt5_feed_manager,
    request_mt5_bars,
    request_mt5_ticks,
    router,
)

__all__ = [
    "INSTRUMENT_TYPE",
    "PROVIDER_ID",
    "MT5FeedManager",
    "mt5_feed_manager",
    "request_mt5_bars",
    "request_mt5_ticks",
    "router",
]
