"""Regression test suite for the 4 Market Data Engine V2 production fixes:
1. Authoritative Bars V2 (CopyRates -> bar_update -> market_bar_v2 + WSS + reconnect recovery)
2. Canonical Instrument Collisions (USD vs USDT vs USDC separation + stable instrument_id)
3. Python Feeder Launcher (/tmp/mt5-market-feeder-v2.lock, close_fds=True, SIGTERM forwarding)
4. Market Replay V2 & WSS Resume (epoch isolation, internal gaps, pagination, Redis fallback, bounded memory)
"""

from __future__ import annotations

import contextlib
import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import pytest
from sqlalchemy import select

_REPO_ROOT = Path(__file__).resolve().parents[2]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from mt5_feeder.bars import ALL_TIMEFRAMES, TIMEFRAME_MS  # noqa: E402
from mt5_feeder.feeder import FeederConfig, MT5MarketFeeder  # noqa: E402
from mt5_feeder.launcher import DEFAULT_LOCK_PATH  # noqa: E402
from mt5_feeder.symbols import (  # noqa: E402
    InstrumentCatalog,
    make_instrument_id,
    normalize_broker_symbol,
)

from app.core.config import get_settings  # noqa: E402
from app.core.database import get_session_factory  # noqa: E402
from app.core.market_replay import BoundedReplayStore  # noqa: E402
from app.core.symbols import canonical_asset_code, expand_symbol_variants  # noqa: E402
from app.core.ws_hub import LiveWebSocketHub  # noqa: E402
from app.db.models import MarketBarV2, MarketInstrumentV2  # noqa: E402
from app.modules.mt5_feed.router import (  # noqa: E402
    _persist_bar_v2,
    _persist_instrument_v2,
    mt5_feed_manager,
)

# ---------------------------------------------------------------------------
# 1. Authoritative Bars V2 (CopyRates -> bar_update -> market_bar_v2)
# ---------------------------------------------------------------------------


class _FakeBarsAdapter:
    """Deterministic stub adapter returning CopyRates V2 bars with honest tick_volume & real_volume."""

    def __init__(self, symbols: list[str]) -> None:
        self.symbols = list(symbols)
        self.rates_by_key: dict[tuple[str, str], list[dict[str, Any]]] = {}
        self.copy_rates_calls: list[tuple[str, str, int]] = []
        self.dom_added: set[str] = set()

    def list_available_symbols(self) -> list[str]:
        return list(self.symbols)

    def select_symbol(self, broker_symbol: str) -> bool:
        return True

    def market_book_add(self, broker_symbol: str) -> bool:
        self.dom_added.add(broker_symbol)
        return True

    def market_book_release(self, broker_symbol: str) -> bool:
        self.dom_added.discard(broker_symbol)
        return True

    def get_tick_raw(self, broker_symbol: str) -> dict[str, Any] | None:
        return None

    def get_dom_snapshot_raw(self, broker_symbol: str) -> dict[str, Any] | None:
        return None

    def copy_rates_v2(
        self,
        broker_symbol: str,
        timeframe: str,
        limit: int = 2,
        before_ts: int | None = None,
    ) -> list[dict[str, Any]]:
        self.copy_rates_calls.append((broker_symbol, timeframe, limit))
        rows = self.rates_by_key.get((broker_symbol, timeframe), [])
        return rows[-limit:]


@pytest.mark.asyncio
async def test_authoritative_bars_v2_bounded_budget_lifecycle_and_reconnect() -> None:
    """Verify bounded IPC budget across 358 symbols, forming->final lifecycle, honest volumes, and reconnect."""
    symbols = [f"SYM{i:03d}m" for i in range(356)] + ["XAUUSDm", "BTCUSDm"]
    adapter = _FakeBarsAdapter(symbols)
    cfg = FeederConfig(
        market_data_v2_enabled=True,
        capture_mode="python_v2",
        bar_ipc_budget_per_cycle=3,
        max_auto_symbols=500,
    )
    feeder = MT5MarketFeeder(cfg, adapter)
    feeder.init_symbols()
    assert feeder.catalog.raw_count == 358

    xau_rec = feeder.catalog.get_by_broker_symbol("XAUUSDm")
    assert xau_rec is not None

    # Mark XAUUSDm active (subscribed chart/DOM); the other 357 symbols must NOT be constantly polled
    feeder.bar_tracker.mark_active(xau_rec.instrument_id)

    t0_ms = 1_760_000_040_000  # aligned to M1 (60_000 ms)
    assert t0_ms % TIMEFRAME_MS["M1"] == 0
    t1_ms = t0_ms + TIMEFRAME_MS["M1"]
    t2_ms = t1_ms + TIMEFRAME_MS["M1"]

    adapter.rates_by_key[("XAUUSDm", "M1")] = [
        {
            "open_time_utc_ms": t0_ms,
            "open": 2650.0,
            "high": 2652.0,
            "low": 2649.5,
            "close": 2651.2,
            "tick_volume": 42,
            "real_volume": None,
        },
        {
            "open_time_utc_ms": t1_ms,
            "open": 2651.2,
            "high": 2653.0,
            "low": 2651.0,
            "close": 2652.8,
            "tick_volume": 15,
            "real_volume": 12.5,
        },
    ]

    sent: list[dict[str, Any]] = []

    async def _send(msg: dict[str, Any]) -> None:
        sent.append(msg)

    # Single cycle must obey strict IPC budget (<= 3 CopyRates calls, NOT 358 x 7)
    await feeder.poll_authoritative_bars_v2(_send, now_utc_ms=t1_ms + 10_000, now_mono=100.0)
    assert len(adapter.copy_rates_calls) <= 3
    assert all(sym == "XAUUSDm" for sym, _, _ in adapter.copy_rates_calls)

    m1_updates = [m for m in sent if m["type"] == "bar_update" and m["timeframe"] == "M1"]
    assert len(m1_updates) == 2
    closed_bar, forming_bar = m1_updates[0], m1_updates[1]
    assert closed_bar["open_time_utc_ms"] == t0_ms
    assert closed_bar["final"] is True
    assert closed_bar["authoritative"] is True
    assert closed_bar["tick_volume"] == 42
    assert closed_bar["real_volume"] is None  # honest null, never fabricated

    assert forming_bar["open_time_utc_ms"] == t1_ms
    assert forming_bar["final"] is False
    assert forming_bar["authoritative"] is True
    assert forming_bar["tick_volume"] == 15
    assert forming_bar["real_volume"] == 12.5

    # Simulate bar close + reconnect missing a bar (t2_ms closed, t3_ms forming)
    t3_ms = t2_ms + TIMEFRAME_MS["M1"]
    adapter.rates_by_key[("XAUUSDm", "M1")] = [
        {
            "open_time_utc_ms": t1_ms,
            "open": 2651.2,
            "high": 2654.0,
            "low": 2651.0,
            "close": 2653.5,
            "tick_volume": 88,
            "real_volume": 35.0,
        },
        {
            "open_time_utc_ms": t2_ms,
            "open": 2653.5,
            "high": 2655.0,
            "low": 2653.0,
            "close": 2654.8,
            "tick_volume": 64,
            "real_volume": 20.0,
        },
        {
            "open_time_utc_ms": t3_ms,
            "open": 2654.8,
            "high": 2655.2,
            "low": 2654.5,
            "close": 2655.0,
            "tick_volume": 5,
            "real_volume": None,
        },
    ]

    sent.clear()
    feeder.bar_tracker.mark_reconnect()
    await feeder.poll_authoritative_bars_v2(
        _send,
        now_utc_ms=t3_ms + 5_000,
        now_mono=220.0,
        budget=len(ALL_TIMEFRAMES),
    )
    m1_after = [m for m in sent if m["type"] == "bar_update" and m["timeframe"] == "M1"]
    assert [m["open_time_utc_ms"] for m in m1_after] == [t1_ms, t2_ms, t3_ms]
    assert m1_after[0]["final"] is True and m1_after[0]["revision"] == 2
    assert m1_after[1]["final"] is True and m1_after[1]["authoritative"] is True
    assert m1_after[2]["final"] is False and m1_after[2]["authoritative"] is True


@pytest.mark.asyncio
async def test_persist_bar_v2_idempotent_upsert_and_no_final_downgrade(
    client: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Verify _persist_bar_v2 upserts forming -> final cleanly, never duplicates, and never downgrades final=True."""
    _ = client
    monkeypatch.setenv("MARKET_PROVIDER_STORAGE_V2", "true")
    get_settings.cache_clear()
    mt5_feed_manager.reset_for_tests()

    iid = make_instrument_id("mt5_exness", "Exness-MT5Real", "standard", "BTCUSDm")
    open_ms = 1_760_000_100_000

    try:
        # 1. Forming bar (final=False, rev=3)
        await _persist_bar_v2(
            {
                "instrument_id": iid,
                "provider_id": "mt5_exness",
                "broker_symbol": "BTCUSDm",
                "timeframe": "M1",
                "open_time_utc_ms": open_ms,
                "chart_mode": "BID",
                "open": 95000.0,
                "high": 95100.0,
                "low": 94950.0,
                "close": 95050.0,
                "tick_volume": 25,
                "real_volume": None,
                "revision": 3,
                "final": False,
                "authoritative": True,
            }
        )

        # 2. Final bar after feeder restart (revision resets to 1, final=True -> MUST still finalize!)
        await _persist_bar_v2(
            {
                "instrument_id": iid,
                "provider_id": "mt5_exness",
                "broker_symbol": "BTCUSDm",
                "timeframe": "M1",
                "open_time_utc_ms": open_ms,
                "chart_mode": "BID",
                "open": 95000.0,
                "high": 95200.0,
                "low": 94900.0,
                "close": 95150.0,
                "tick_volume": 77,
                "real_volume": 4.25,
                "revision": 1,
                "final": True,
                "authoritative": True,
            }
        )

        # 3. Attempted downgrade back to final=False with higher revision -> MUST be ignored!
        await _persist_bar_v2(
            {
                "instrument_id": iid,
                "provider_id": "mt5_exness",
                "broker_symbol": "BTCUSDm",
                "timeframe": "M1",
                "open_time_utc_ms": open_ms,
                "chart_mode": "BID",
                "open": 95000.0,
                "high": 95010.0,
                "low": 94990.0,
                "close": 95005.0,
                "tick_volume": 1,
                "real_volume": None,
                "revision": 99,
                "final": False,
                "authoritative": True,
            }
        )

        factory = get_session_factory()
        async with factory() as db:
            rows = (
                (
                    await db.execute(
                        select(MarketBarV2).where(
                            MarketBarV2.instrument_id == iid,
                            MarketBarV2.timeframe == "M1",
                            MarketBarV2.bar_open_ms == open_ms,
                        )
                    )
                )
                .scalars()
                .all()
            )
            assert len(rows) == 1
            row = rows[0]
            assert row.final is True
            assert row.authoritative is True
            assert float(row.close) == 95150.0
            assert row.tick_volume == 77
            assert float(row.real_volume or 0) == 4.25
            assert row.revision == 3
    finally:
        get_settings.cache_clear()


# ---------------------------------------------------------------------------
# 2. Canonical Instrument Collisions (USD vs USDT vs USDC)
# ---------------------------------------------------------------------------


def test_usd_usdt_usdc_zero_collisions_and_valid_synonyms() -> None:
    """USD, USDT, and USDC pairs must normalize to distinct canonical symbols while preserving XBTUSD -> BTCUSD."""
    bases = ("BTC", "ETH", "SOL", "BNB", "XRP", "ADA", "DOGE", "LTC", "TON", "AVAX", "LINK", "DOT", "SUI")
    raw_broker_symbols: list[str] = []
    for base in bases:
        for quote in ("USD", "USDT", "USDC"):
            raw = f"{base}{quote}m"
            expected = f"{base}{quote}"
            raw_broker_symbols.append(raw)
            assert normalize_broker_symbol(raw) == expected
            assert normalize_broker_symbol(expected) == expected
            assert canonical_asset_code(raw) == expected
            assert canonical_asset_code(expected) == expected

    # Same-quote synonyms must still map accurately
    assert normalize_broker_symbol("XBTUSDm") == "BTCUSD"
    assert canonical_asset_code("XBTUSDm") == "BTCUSD"
    assert canonical_asset_code("BTC-USD") == "BTCUSD"
    assert canonical_asset_code("BTC-USDT") == "BTCUSDT"
    assert canonical_asset_code("BTC-USDC") == "BTCUSDC"
    # Broker suffix 'c' on USD must still strip, while 'USDC' must NOT strip 'C'
    assert normalize_broker_symbol("BTCUSDc") == "BTCUSD"
    assert canonical_asset_code("BTCUSDc") == "BTCUSD"
    assert normalize_broker_symbol("BTCUSDCc") == "BTCUSDC"
    assert canonical_asset_code("BTCUSDCc") == "BTCUSDC"

    # Catalog built from all 39 crypto USD/USDT/USDC symbols must have 0 collisions and stable instrument_ids
    catalog = InstrumentCatalog.build(
        raw_broker_symbols,
        provider_id="mt5_exness",
        server_id="Exness-MT5Real",
        account_type="standard",
    )
    assert catalog.raw_count == len(raw_broker_symbols)
    assert catalog.collision_count == 0
    assert len(catalog.alias_map) == len(raw_broker_symbols)
    assert catalog.get_by_canonical("BTCUSD").instrument_id == "mt5_exness:Exness-MT5Real:standard:BTCUSDm"
    assert catalog.get_by_canonical("BTCUSDT").instrument_id == "mt5_exness:Exness-MT5Real:standard:BTCUSDTm"
    assert catalog.get_by_canonical("BTCUSDC").instrument_id == "mt5_exness:Exness-MT5Real:standard:BTCUSDCm"

    # expand_symbol_variants must NOT cross-contaminate USD and USDT/USDC
    usd_variants = set(expand_symbol_variants("BTCUSD"))
    assert "BTCUSDT" not in usd_variants
    assert "BTCUSDC" not in usd_variants
    assert "XBTUSD" in usd_variants


@pytest.mark.asyncio
async def test_persist_instrument_v2_updates_canonical_without_duplicates(
    client: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Updating BTCUSDTm canonical_symbol from legacy BTCUSD -> BTCUSDT keeps instrument_id stable with 0 duplicates."""
    _ = client
    monkeypatch.setenv("MARKET_PROVIDER_STORAGE_V2", "true")
    get_settings.cache_clear()
    iid_usdt = make_instrument_id("mt5_exness", "Exness-MT5Real", "standard", "BTCUSDTm")
    iid_usd = make_instrument_id("mt5_exness", "Exness-MT5Real", "standard", "BTCUSDm")

    try:
        # Simulate pre-fix state where both had canonical_symbol='BTCUSD'
        await _persist_instrument_v2(
            {
                "instrument_id": iid_usd,
                "provider_id": "mt5_exness",
                "server_id": "Exness-MT5Real",
                "account_type": "standard",
                "broker_symbol": "BTCUSDm",
                "canonical_symbol": "BTCUSD",
            }
        )
        await _persist_instrument_v2(
            {
                "instrument_id": iid_usdt,
                "provider_id": "mt5_exness",
                "server_id": "Exness-MT5Real",
                "account_type": "standard",
                "broker_symbol": "BTCUSDTm",
                "canonical_symbol": "BTCUSD",
            }
        )
        # Apply fixed catalog snapshot
        await _persist_instrument_v2(
            {
                "instrument_id": iid_usdt,
                "provider_id": "mt5_exness",
                "server_id": "Exness-MT5Real",
                "account_type": "standard",
                "broker_symbol": "BTCUSDTm",
                "canonical_symbol": "BTCUSDT",
            }
        )

        factory = get_session_factory()
        async with factory() as db:
            rows = (
                (
                    await db.execute(
                        select(MarketInstrumentV2).where(
                            MarketInstrumentV2.instrument_id.in_([iid_usd, iid_usdt])
                        )
                    )
                )
                .scalars()
                .all()
            )
            assert len(rows) == 2
            by_id = {r.instrument_id: r for r in rows}
            assert by_id[iid_usd].canonical_symbol == "BTCUSD"
            assert by_id[iid_usdt].canonical_symbol == "BTCUSDT"
    finally:
        get_settings.cache_clear()


# ---------------------------------------------------------------------------
# 3. Python Feeder Launcher (close_fds=True, v2 lock, SIGTERM forwarding)
# ---------------------------------------------------------------------------


def test_launcher_static_invariants() -> None:
    """Launcher uses /tmp/mt5-market-feeder-v2.lock, close_fds=True, and never calls execve/set_inheritable(True)."""
    import ast

    assert DEFAULT_LOCK_PATH == "/tmp/mt5-market-feeder-v2.lock"
    src = (_REPO_ROOT / "mt5_feeder" / "launcher.py").read_text(encoding="utf-8")
    tree = ast.parse(src)
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
            assert node.func.attr != "execve", "launcher must NEVER call os.execve()"
            if node.func.attr == "set_inheritable" and len(node.args) >= 2:
                arg2 = node.args[1]
                assert not (isinstance(arg2, ast.Constant) and arg2.value is True), (
                    "launcher must NEVER call os.set_inheritable(..., True)"
                )
    assert "close_fds=True" in src
    assert "wineserver -k" not in src


def test_launcher_lock_not_inherited_second_instance_blocked_and_sigterm_restart(tmp_path: Path) -> None:
    """Verify:
    1. Lock FD is NOT inherited by child or detached grandchild (simulating wineserver).
    2. Second launcher instance exits non-zero with 'Feeder launcher already running'.
    3. SIGTERM to parent launcher cleanly stops child, releases lock, and allows immediate restart
       even while detached grandchild stays alive!
    """
    lock_file = tmp_path / "mt5-market-feeder-v2.lock"
    child_ready = tmp_path / "child_ready"
    grandchild_pid_file = tmp_path / "grandchild_pid"

    # Child script spawns a detached long-lived grandchild (simulating wineserver), then waits for SIGTERM
    child_script = tmp_path / "fake_feeder.py"
    child_script.write_text(
        f"""
import os, signal, subprocess, sys, time

# Spawn detached grandchild (simulating wineserver staying alive after feeder exits)
gc = subprocess.Popen(
    [sys.executable, "-c", "import time; time.sleep(30)"],
    start_new_session=True,
)
with open({str(grandchild_pid_file)!r}, "w") as f:
    f.write(str(gc.pid))

stop = False
def _on_term(signum, frame):
    global stop
    stop = True

signal.signal(signal.SIGTERM, _on_term)
signal.signal(signal.SIGINT, _on_term)

with open({str(child_ready)!r}, "w") as f:
    f.write("ready")

while not stop:
    time.sleep(0.05)
sys.exit(0)
""",
        encoding="utf-8",
    )

    launcher_cmd = [
        sys.executable,
        "-m",
        "mt5_feeder.launcher",
        "--lock-file",
        str(lock_file),
        "--stop-timeout",
        "5",
        "--",
        sys.executable,
        str(child_script),
    ]
    env = os.environ.copy()
    env["PYTHONPATH"] = str(_REPO_ROOT)

    proc1 = subprocess.Popen(launcher_cmd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    gc_pid: int | None = None
    try:
        # Wait for child to start
        deadline = time.monotonic() + 5.0
        while not child_ready.exists() and time.monotonic() < deadline:
            time.sleep(0.05)
        assert child_ready.exists(), "Child feeder did not start in time"
        gc_pid = int(grandchild_pid_file.read_text(encoding="utf-8").strip())

        # Second launcher instance MUST be rejected while first launcher is running
        proc2 = subprocess.run(
            launcher_cmd,
            env=env,
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        assert proc2.returncode != 0
        assert "Feeder launcher already running" in (proc2.stderr + proc2.stdout)

        # Send SIGTERM to first launcher (simulating supervisorctl restart market-feeder)
        proc1.send_signal(signal.SIGTERM)
        rc1 = proc1.wait(timeout=5)
        assert rc1 == 0

        # Detached grandchild (simulating wineserver/MT5) MUST still be alive!
        os.kill(gc_pid, 0)

        # Immediately start a new launcher instance while grandchild is STILL alive -> MUST succeed (lock NOT leaked!)
        child_ready.unlink()
        proc3 = subprocess.Popen(launcher_cmd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            deadline2 = time.monotonic() + 5.0
            while not child_ready.exists() and time.monotonic() < deadline2:
                time.sleep(0.05)
            assert child_ready.exists(), "Restarted launcher failed to acquire lock while grandchild lived!"
            gc_pid2 = int(grandchild_pid_file.read_text(encoding="utf-8").strip())
            proc3.send_signal(signal.SIGTERM)
            assert proc3.wait(timeout=5) == 0
            os.kill(gc_pid2, signal.SIGKILL)
        finally:
            if proc3.poll() is None:
                proc3.kill()
                proc3.wait(timeout=2)
    finally:
        if proc1.poll() is None:
            proc1.kill()
            proc1.wait(timeout=2)
        if gc_pid is not None:
            with contextlib.suppress(ProcessLookupError):
                os.kill(gc_pid, signal.SIGKILL)


# ---------------------------------------------------------------------------
# 4. Market Replay V2 & WSS Resume Regression Tests
# ---------------------------------------------------------------------------


class _FakeRedisStream:
    """In-memory stub simulating Redis Streams (xadd / xrange / expire) for Replay fallback tests."""

    def __init__(self) -> None:
        self.streams: dict[str, list[tuple[str, dict[str, str]]]] = {}
        self.counter = 0

    async def xadd(self, key: str, fields: dict[str, str], *, maxlen: int = 5000, approximate: bool = True) -> str:
        self.counter += 1
        entry_id = f"{self.counter}-0"
        bucket = self.streams.setdefault(key, [])
        bucket.append((entry_id, dict(fields)))
        if len(bucket) > maxlen:
            del bucket[: len(bucket) - maxlen]
        return entry_id

    async def expire(self, key: str, ttl: int) -> bool:
        return True

    async def xrange(
        self,
        key: str,
        min: str = "-",
        max: str = "+",
        count: int = 5000,
    ) -> list[tuple[str, dict[str, str]]]:
        return list(self.streams.get(key, []))[:count]


@pytest.mark.asyncio
async def test_market_replay_gaps_pagination_epoch_isolation_redis_fallback_and_bounded_watermarks() -> None:
    """Comprehensive regression test for BoundedReplayStore invariants."""
    store = BoundedReplayStore(max_events_per_stream=100, max_streams=16, retention_sec=1800, max_watermarks=64)
    fake_redis = _FakeRedisStream()
    store.attach_redis(fake_redis)

    iid = "mt5_exness:default:standard:XAUUSDm"
    # 1. Append seqs 1..10, skipping 6 and 7 to simulate an internal gap
    for seq in (1, 2, 3, 4, 5, 8, 9, 10):
        ok = await store.append_event(
            provider_id="mt5_exness",
            instrument_id=iid,
            feed_id="main-exness",
            stream_epoch="epoch-A",
            seq=seq,
            event_type="tick",
            payload={"symbol": "XAUUSD", "bid": 2650.0 + seq, "ask": 2650.2 + seq, "seq": seq},
        )
        assert ok is True

    # Duplicate seq must be ignored
    assert (
        await store.append_event(
            provider_id="mt5_exness",
            instrument_id=iid,
            feed_id="main-exness",
            stream_epoch="epoch-A",
            seq=10,
            event_type="tick",
            payload={"symbol": "XAUUSD", "bid": 2660.0, "ask": 2660.2, "seq": 10},
        )
        is False
    )

    # 2. Pagination (limit=3) + internal gap detection
    p1 = await store.read_since(
        provider_id="mt5_exness", instrument_id=iid, after_seq=2, stream_epoch="epoch-A", limit=3
    )
    assert [e["seq"] for e in p1.events] == [3, 4, 5]
    assert p1.has_more is True
    assert p1.has_gap is False
    assert p1.expired is False

    p2 = await store.read_since(
        provider_id="mt5_exness", instrument_id=iid, after_seq=5, stream_epoch="epoch-A", limit=5
    )
    assert [e["seq"] for e in p2.events] == [8, 9, 10]
    assert p2.has_more is False
    assert p2.has_gap is True
    assert p2.gap_ranges == [(6, 7)]

    # 3. Epoch isolation: querying epoch-B returns REPLAY_EXPIRED when after_seq > 0
    ep_b = await store.read_since(provider_id="mt5_exness", instrument_id=iid, after_seq=2, stream_epoch="epoch-B")
    assert ep_b.events == []
    assert ep_b.expired is True
    assert ep_b.error_code == "REPLAY_EXPIRED"

    # 4. Redis fallback even when in-memory ring exists with only newer events (simulating worker restart)
    store2 = BoundedReplayStore(max_events_per_stream=100, max_streams=16, retention_sec=1800, max_watermarks=64)
    store2.attach_redis(fake_redis)
    await store2.append_event(
        provider_id="mt5_exness",
        instrument_id=iid,
        feed_id="main-exness",
        stream_epoch="epoch-A",
        seq=11,
        event_type="tick",
        payload={"symbol": "XAUUSD", "bid": 2661.0, "ask": 2661.2, "seq": 11},
    )
    # Local ring only has seq=11, but Redis has 1..11 -> fallback MUST recover 3..11!
    recovered = await store2.read_since(
        provider_id="mt5_exness", instrument_id=iid, after_seq=2, stream_epoch="epoch-A", limit=20
    )
    assert recovered.expired is False
    assert [e["seq"] for e in recovered.events] == [3, 4, 5, 8, 9, 10, 11]

    # 5. Bounded _seen_watermark memory (LRU eviction <= max_watermarks)
    for idx in range(150):
        await store2.append_event(
            provider_id="mt5_exness",
            instrument_id=f"mt5_exness:default:standard:INST{idx}",
            feed_id="main-exness",
            stream_epoch=f"ep-{idx}",
            seq=1,
            event_type="tick",
            payload={"symbol": f"INST{idx}", "bid": 1.0, "ask": 1.1, "seq": 1},
        )
    metrics = store2.get_metrics()
    assert metrics["watermarks_count"] <= 64
    assert metrics["streams_count"] <= 16


@pytest.mark.asyncio
async def test_ws_hub_resume_returns_pagination_and_gap_metadata(monkeypatch: pytest.MonkeyPatch) -> None:
    """Verify LiveWebSocketHub.handle_client_message('resume') emits has_more, has_gap, gap_ranges, stream_epoch."""
    monkeypatch.setenv("MARKET_REPLAY_ENABLED", "true")
    get_settings.cache_clear()

    hub = LiveWebSocketHub()
    iid = "mt5_exness:default:standard:BTCUSDTm"
    for seq in (1, 2, 3, 4, 5):
        await hub.replay_store.append_event(
            provider_id="mt5_exness",
            instrument_id=iid,
            feed_id="main-exness",
            stream_epoch="ep-1",
            seq=seq,
            event_type="tick",
            payload={"symbol": "BTCUSDT", "bid": 95000.0 + seq, "ask": 95001.0 + seq, "seq": seq},
        )

    sent_frames: list[dict[str, Any]] = []

    class _FakeWS:
        async def send_json(self, payload: dict[str, Any]) -> None:
            sent_frames.append(payload)

    try:
        ws = _FakeWS()
        await hub.handle_client_message(
            ws,  # type: ignore[arg-type]
            json.dumps(
                {
                    "type": "resume",
                    "provider": "mt5_exness",
                    "symbol": "BTCUSDT",
                    "instrument_id": iid,
                    "after_seq": 1,
                    "stream_epoch": "ep-1",
                    "limit": 2,
                }
            ),
        )
        assert len(sent_frames) == 1
        resp = sent_frames[0]
        assert resp["type"] == "resume_response"
        assert resp["status"] == "ok"
        assert resp["has_more"] is True
        assert resp["has_gap"] is False
        assert resp["stream_epoch"] == "ep-1"
        assert resp["symbol"] == "BTCUSDT"
        assert [e["seq"] for e in resp["events"]] == [2, 3]
    finally:
        get_settings.cache_clear()
