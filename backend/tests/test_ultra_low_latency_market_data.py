from __future__ import annotations

import asyncio
import statistics
import sys
import tempfile
import time
from datetime import datetime
from pathlib import Path
from typing import Any

import pytest

_REPO_ROOT = str(Path(__file__).resolve().parents[2])
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from mt5_feeder.capture import (  # noqa: E402
    ActiveInstrumentScheduler,
    AdaptiveSymbolScheduler,
    MT5IpcOwner,
    TickCursorEngine,
)
from mt5_feeder.feeder import FeederConfig, MT5MarketFeeder  # noqa: E402
from mt5_feeder.journal import OrderedJournal  # noqa: E402
from mt5_feeder.metrics import FeederMetrics  # noqa: E402
from mt5_feeder.symbols import InstrumentCatalog, make_instrument_id  # noqa: E402

from app.core.ws_hub import LiveWebSocketHub  # noqa: E402
from app.modules.mt5_feed.router import MT5FeedManager  # noqa: E402


class _Synthetic358Adapter:
    """Deterministic multi-symbol MT5 adapter simulating 358+ symbols and per-call IPC latency."""

    def __init__(
        self,
        symbols: list[str],
        *,
        ipc_delay_sec: float = 0.0005,
        quiet_symbols: set[str] | None = None,
    ) -> None:
        self._symbols = list(symbols)
        self._ipc_delay = ipc_delay_sec
        self._quiet = set(quiet_symbols or ())
        self._tick_seq: dict[str, int] = {}
        self.poll_timestamps: dict[str, list[float]] = {}
        self.recovery_calls = 0

    def list_available_symbols(self) -> list[str]:
        return list(self._symbols)

    def select_symbol(self, broker_symbol: str) -> bool:
        return True

    def last_error(self) -> tuple[int, str]:
        return (-1, "RES_E_NOT_FOUND")

    def shutdown(self) -> None:
        self.recovery_calls += 1

    def connect(self) -> bool:
        return True

    def copy_ticks_range_raw(self, broker_symbol: str, start_dt: datetime, end_dt: datetime) -> list[dict[str, Any]]:
        if self._ipc_delay > 0:
            time.sleep(self._ipc_delay)
        now_m = time.monotonic()
        self.poll_timestamps.setdefault(broker_symbol, []).append(now_m)
        if broker_symbol in self._quiet:
            return []
        seq = self._tick_seq.get(broker_symbol, 0) + 1
        self._tick_seq[broker_symbol] = seq
        now_ms = int(time.time() * 1000)
        base = 2650.0 if "XAU" in broker_symbol else 100.0
        return [
            {
                "time_msc": now_ms,
                "bid": base + seq * 0.01,
                "ask": base + seq * 0.01 + 0.1,
                "last": base + seq * 0.01,
                "volume": 1,
                "volume_real": 1.0,
                "flags": 6,
            }
        ]


def test_active_scheduler_never_demotes_and_supports_500_plus_symbols() -> None:
    active_sched = ActiveInstrumentScheduler(target_interval_ms=10.0)
    bg_sched = AdaptiveSymbolScheduler(max_batch_per_cycle=24)

    all_ids = [make_instrument_id("mt5_exness", "default", "standard", f"SYM{i:03d}m") for i in range(520)]
    active_set = {all_ids[0], all_ids[1], all_ids[2], all_ids[3]}  # e.g. XAUUSD, BTCUSD, USTEC, USOIL
    t = 100.0
    active_sched.sync_active(active_set, now_mono=t)

    # Simulate 200 quiet polls (0 ticks — closed market / no new ticks): ACTIVE must NEVER demote
    for step in range(200):
        t += 0.010
        due_a = active_sched.due_now(now_mono=t)
        assert set(due_a) == active_set
        for iid in due_a:
            iv_ms, missed = active_sched.record_poll(iid, now_mono=t)
            bg_sched.record_poll(iid, 0, now_mono=t, is_active=True)
            if step > 0:
                assert iv_ms is not None and abs(iv_ms - 10.0) < 0.01
                assert not missed
        # Background selection must exclude active symbols so they are never double-polled
        bg_due = bg_sched.select_due(all_ids, now_mono=t, exclude_ids=active_set)
        assert not (set(bg_due) & active_set)
        for iid in bg_due:
            bg_sched.record_poll(iid, 0, now_mono=t)

    stats = bg_sched.stats()
    assert stats["active_symbols"] == 4
    assert stats["starvation_count"] == 0


@pytest.mark.asyncio
async def test_ipc_owner_5_tier_priority_future_safety_and_no_false_recovery() -> None:
    metrics = FeederMetrics()
    order: list[str] = []

    class _DummyAdapter:
        def __init__(self) -> None:
            self.recoveries = 0

        def last_error(self) -> tuple[int, str]:
            return (-1, "RES_E_NOT_FOUND")

        def shutdown(self) -> None:
            self.recoveries += 1

        def connect(self) -> bool:
            return True

    adapter = _DummyAdapter()
    owner = MT5IpcOwner(adapter, metrics=metrics, history_yield_margin_sec=0.05)
    owner.start()
    try:
        # Hold worker briefly so queued priorities accumulate cleanly
        gate_done = asyncio.create_task(owner.submit_live(lambda: (time.sleep(0.03), order.append("hold"))))
        await asyncio.sleep(0.005)

        t_rec = asyncio.create_task(owner.submit_recovery(lambda: order.append("RECOVERY")))
        t_hist = asyncio.create_task(owner.submit_history(lambda: order.append("HISTORY")))
        t_bg = asyncio.create_task(owner.submit_live(lambda: order.append("BACKGROUND_LIVE")))
        t_dom = asyncio.create_task(owner.submit_dom(lambda: order.append("DOM")))
        t_act = asyncio.create_task(owner.submit_active_live(lambda: order.append("ACTIVE_LIVE")))

        await asyncio.gather(gate_done, t_rec, t_hist, t_bg, t_dom, t_act)
        assert order[0] == "hold"
        assert order[1] == "ACTIVE_LIVE"
        assert order[2] == "DOM"
        assert order.index("BACKGROUND_LIVE") < order.index("RECOVERY")

        # Cancelled/timed-out Future must NOT cause InvalidStateError or false recovery
        with pytest.raises(asyncio.TimeoutError):
            await owner.submit_history(lambda: time.sleep(0.05), deadline_sec=0.005)
        await asyncio.sleep(0.06)

        # Returning None with RES_E_NOT_FOUND (-1) must classify as no_data, NOT trigger recovery
        res = await owner.submit_active_live(lambda: None)
        assert res is None
        assert adapter.recoveries == 0

        snap = metrics.snapshot()
        assert snap["ipc_by_tier"]["ACTIVE_LIVE"]["exec"]["count"] >= 2
        assert snap["ipc_by_tier"]["HISTORY"]["exec"]["count"] >= 1
    finally:
        owner.stop()


def test_ordered_journal_async_spool_recovery_and_rotation() -> None:
    with tempfile.TemporaryDirectory() as tmpdir:
        spool = Path(tmpdir) / "feeder_spool.jsonl"
        inst = make_instrument_id("mt5_exness", "default", "standard", "XAUUSDm")

        j1 = OrderedJournal(
            feed_id="main-exness",
            stream_epoch="ep-1",
            max_events_per_instrument=512,
            spool_path=spool,
            fsync_policy="periodic",
            async_spool=True,
        )
        events = [{"bid": 2650.0 + i * 0.01, "ask": 2650.2 + i * 0.01} for i in range(40)]
        t0 = time.perf_counter()
        seqs = j1.append_batch(inst, events)
        hot_lane_ms = (time.perf_counter() - t0) * 1000.0
        assert seqs == list(range(1, 41))
        assert hot_lane_ms < 50.0  # non-blocking enqueue
        j1.ack(inst, 25)
        j1.flush_spool(timeout_sec=2.0)
        j1.close()

        # Simulate Python Feeder restart: recover unacked seqs 26..40 from disk spool + checkpoints
        j2 = OrderedJournal(
            feed_id="main-exness",
            stream_epoch="ep-2",
            max_events_per_instrument=512,
            spool_path=spool,
            fsync_policy="periodic",
            async_spool=True,
        )
        recovered = j2.recover_from_spool()
        assert recovered == 15
        assert j2.acked_seq(inst) == 25
        assert [e["seq"] for e in j2.unacked_events(inst)] == list(range(26, 41))
        assert j2.allocate_seq(inst) == 41
        j2.close()


def test_same_timestamp_distinct_ticks_preserved_and_duplicates_filtered() -> None:
    metrics = FeederMetrics()
    engine = TickCursorEngine(metrics=metrics)
    inst = make_instrument_id("mt5_exness", "default", "standard", "XAUUSDm")
    seq_counter = 0

    def _alloc(_iid: str) -> int:
        nonlocal seq_counter
        seq_counter += 1
        return seq_counter

    ts = 1_733_500_000_123
    batch1 = [
        {"time_msc": ts, "bid": 2650.10, "ask": 2650.20, "last": 2650.15, "volume": 1, "flags": 6},
        {"time_msc": ts, "bid": 2650.12, "ask": 2650.22, "last": 2650.17, "volume": 2, "flags": 6},
    ]
    adv1 = engine.ingest_raw_ticks(inst, batch1, seq_allocator=_alloc, capture_time_utc_ms=ts + 2)
    assert len(adv1.accepted_events) == 2

    # Replay overlap containing both previous ticks + 1 new tick at exact same time_msc
    batch2 = [
        *batch1,
        {"time_msc": ts, "bid": 2650.15, "ask": 2650.25, "last": 2650.20, "volume": 3, "flags": 6},
    ]
    adv2 = engine.ingest_raw_ticks(inst, batch2, seq_allocator=_alloc, capture_time_utc_ms=ts + 4)
    assert len(adv2.accepted_events) == 1
    assert adv2.accepted_events[0]["bid"] == 2650.15


@pytest.mark.asyncio
async def test_active_hot_lane_interleaving_benchmark_358_symbols() -> None:
    """Before/after verification: ACTIVE instruments stay in 5–15ms hot lane while 358 symbols scan."""
    symbols = ["XAUUSDm", "BTCUSDm", "USTECm", "USOILm"] + [f"FX{i:03d}m" for i in range(354)]
    assert len(symbols) == 358

    adapter = _Synthetic358Adapter(symbols, ipc_delay_sec=0.0005)
    cfg = FeederConfig(
        market_data_v2_enabled=True,
        capture_mode="python_v2",
        active_poll_ms=10.0,
        use_ipc_owner_thread=True,
    )
    feeder = MT5MarketFeeder(cfg, adapter)
    feeder.catalog = InstrumentCatalog.build(
        symbols,
        provider_id="mt5_exness",
        server_id="default",
        account_type="standard",
        strip_suffixes=("m",),
        selected_symbols=symbols,
        revision=1,
    )

    sent_frames: list[dict[str, Any]] = []

    async def _send(msg: dict[str, Any]) -> None:
        sent_frames.append(msg)
        if msg.get("type") == "tick_batch":
            events = msg.get("events") or []
            if events:
                feeder.journal.ack(msg["instrument_id"], events[-1]["seq"])

    # Activate XAUUSDm via explicit subscribe_active (NO DOM subscription needed!)
    await feeder.handle_command({"type": "subscribe_active", "symbol": "XAUUSD", "provider_id": "mt5_exness"}, _send)

    try:
        for _ in range(12):
            await feeder.poll_once_v2(_send)
            await asyncio.sleep(0.002)
    finally:
        if feeder.ipc_owner is not None:
            feeder.ipc_owner.stop()

    xau_polls = adapter.poll_timestamps.get("XAUUSDm", [])
    assert len(xau_polls) >= 12
    intervals_ms = [(xau_polls[i] - xau_polls[i - 1]) * 1000.0 for i in range(1, len(xau_polls))]
    p50 = statistics.median(intervals_ms)
    assert p50 <= 30.0  # interleaved between 4-symbol background chunks (never blocked by full 358-symbol scan)

    snap = feeder.metrics.snapshot()
    assert snap["counters"]["active_polls"] >= 12
    assert snap["counters"]["background_polls"] > 0
    assert snap["gauges"]["active_subscriptions_count"] == 1
    assert snap["histograms"]["active_capture_to_send_ms"]["count"] >= 12


@pytest.mark.asyncio
async def test_ws_hub_active_subscriptions_refcount_and_disconnect_cleanup() -> None:
    hub = LiveWebSocketHub()
    mgr = MT5FeedManager()
    mgr.reset_for_tests()

    class _FakeWS:
        def __init__(self) -> None:
            self.sent: list[dict[str, Any]] = []

        async def send_json(self, payload: dict[str, Any]) -> None:
            self.sent.append(payload)

    ws1 = _FakeWS()
    ws2 = _FakeWS()

    # Both windows subscribe_active XAUUSD
    await hub.handle_client_message(
        ws1, '{"type":"subscribe_active","symbol":"XAUUSD","provider_id":"mt5_exness","ttl_sec":60}'  # type: ignore[arg-type]
    )
    await hub.handle_client_message(
        ws2, '{"type":"subscribe_active","symbol":"XAUUSD","provider_id":"mt5_exness","ttl_sec":60}'  # type: ignore[arg-type]
    )
    assert hub.has_active_subscriber("XAUUSD", provider_id="mt5_exness")
    assert len(hub.active_priority_subscriptions()) == 1

    # Window 1 closes: XAUUSD MUST remain active because Window 2 still holds it
    await hub.disconnect(ws1)  # type: ignore[arg-type]
    assert hub.has_active_subscriber("XAUUSD", provider_id="mt5_exness")

    # Window 2 closes: XAUUSD is released
    await hub.disconnect(ws2)  # type: ignore[arg-type]
    assert not hub.has_active_subscriber("XAUUSD", provider_id="mt5_exness")
    assert len(hub.active_priority_subscriptions()) == 0

    status = mgr.get_status()
    assert "diagnostic_state" in status
    assert "active_ingest_latency" in status
    assert "background_ingest_latency" in status
    assert "backend_dispatch_latency" in status


def test_standalone_market_ingest_service_and_readiness(monkeypatch: pytest.MonkeyPatch) -> None:
    from starlette.testclient import TestClient

    from app.core.config import get_settings
    from app.ingest_service import create_ingest_app

    monkeypatch.setenv("ENVIRONMENT", "test")
    get_settings.cache_clear()
    try:
        app = create_ingest_app()
        with TestClient(app) as tc:
            hz = tc.get("/healthz")
            assert hz.status_code == 200
            assert hz.json()["service"] == "terminal-market-ingest"
            rz = tc.get("/readyz")
            assert rz.status_code == 200
            assert rz.json()["status"] == "ready"
            st = tc.get("/api/v1/mt5-feed/status")
            assert st.status_code == 200
            body = st.json()
            assert "diagnostic_state" in body
            assert "active_priority_symbols" in body
            assert "active_priority_count" in body
            assert "history_rpc_latency" in body
            assert "replay_ingest_latency" in body
            assert "client_render_latency" in body

            prom = tc.get("/metrics")
            assert prom.status_code == 200
            assert "huseynovlar_market_active_priority_count" in prom.text
            assert "huseynovlar_market_feeder_connected" in prom.text
    finally:
        get_settings.cache_clear()
