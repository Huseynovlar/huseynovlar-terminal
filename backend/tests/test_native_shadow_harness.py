"""Tests for WP5 experimental Native MQL5 source-only adapter & shadow comparison harness."""

from __future__ import annotations

from pathlib import Path

from mt5_feeder.native.shadow_harness import (
    NATIVE_SHADOW_ENABLED_BY_DEFAULT,
    compare_shadow_streams,
    summarize_latencies,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
MQL5_SOURCE = REPO_ROOT / "mt5_feeder" / "native" / "HuseynovlarFeedAdapter.mq5"


def test_native_shadow_disabled_by_default_and_read_only_source():
    """Verify WP5 native adapter is disabled by default and strictly read-only."""
    assert NATIVE_SHADOW_ENABLED_BY_DEFAULT is False
    assert MQL5_SOURCE.is_file()
    src = MQL5_SOURCE.read_text(encoding="utf-8")
    assert "EXPERIMENTAL" in src
    assert "UNCOMPILED" in src
    assert "CopyTicksRange" in src
    assert "OnBookEvent" in src
    assert "MarketBookAdd" in src
    assert "MarketBookRelease" in src
    # Strictly read-only: zero order/position mutation APIs
    for forbidden in ("OrderSend(", "OrderSendAsync(", "PositionModify(", "Trade.mqh"):
        assert forbidden not in src


def test_shadow_harness_same_ms_multiplicity_and_parity():
    """Shadow comparison preserves same-ms identical tick multiplicity and detects mismatches."""
    py_frames = [
        {
            "type": "tick_batch",
            "broker_symbol": "XAUUSDm",
            "events": [
                {
                    "source_time_ms_raw": 1700000000100,
                    "source_time_utc_ms": 1700000000100,
                    "capture_time_utc_ms": 1700000000103,
                    "bid": 2650.10,
                    "ask": 2650.25,
                    "last": None,
                    "volume_integer": 0,
                    "volume_real": 0.0,
                    "flags": 6,
                },
                {
                    "source_time_ms_raw": 1700000000100,
                    "source_time_utc_ms": 1700000000100,
                    "capture_time_utc_ms": 1700000000104,
                    "bid": 2650.10,
                    "ask": 2650.25,
                    "last": None,
                    "volume_integer": 0,
                    "volume_real": 0.0,
                    "flags": 6,
                },
            ],
        }
    ]
    # Native stream has only 1 of the 2 identical same-ms ticks -> must report missing_in_native=1
    nat_frames = [
        {
            "type": "tick_batch",
            "broker_symbol": "XAUUSDm",
            "events": [
                {
                    "source_time_ms_raw": 1700000000100,
                    "source_time_utc_ms": 1700000000100,
                    "capture_time_utc_ms": 1700000000101,
                    "bid": 2650.10,
                    "ask": 2650.25,
                    "last": None,
                    "volume_integer": 0,
                    "volume_real": 0.0,
                    "flags": 6,
                }
            ],
        }
    ]

    rep = compare_shadow_streams(py_frames, nat_frames)
    assert rep.python_total_events == 2
    assert rep.native_total_events == 1
    assert rep.matched_events == 1
    assert rep.missing_in_native == 1
    assert rep.extra_in_native == 0
    sym = rep.per_symbol["XAUUSDm"]
    assert sym.same_ms_max_multiplicity_python == 2
    assert sym.same_ms_max_multiplicity_native == 1
    assert rep.python_capture_lag.p50_ms == 3.5
    assert rep.native_capture_lag.p50_ms == 1.0


def test_shadow_harness_latency_does_not_clamp_negative_clock_offset():
    """Cross-clock negative deltas are reported honestly without clamping to 0."""
    summary = summarize_latencies([-2.5, 0.5, 1.5, 4.0, 12.0])
    assert summary.sample_count == 5
    assert summary.min_ms == -2.5
    assert summary.max_ms == 12.0
    assert summary.p50_ms == 1.5
