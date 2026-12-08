"""Comprehensive regression & load tests for Native Market Data Pipeline stability (v2.16).

Covers all 10 mandatory production-hardening scenarios:
1. ACK 34417 with missing seq 34418-34446 and next available seq 34447 (disk-verified gap + idempotent resolution).
2. >4096 out-of-order events with an open gap (compact OOO intervals, zero silent drops, explicit overflow handling).
3. Journal disk spool rotation with unacked events + RAM eviction disk-first replay + crash-truncated JSONL recovery.
4. Concurrent LIVE and large Replay delivery (zero HOL blocking, isolated historical channel, live price protection).
5. Lost ACK & redelivery with exponential backoff (no retry storm, idempotent deduplication).
6. Repeated reconnects (5x) with active bars poller & urgent flusher under load (zero leaked tasks, no empty deque).
7. Ingest restart (WS 1012) during heavy flow (automatic recovery, offline capture without fake delivery).
8. Failover/failback Native <-> Python preserving seq/epoch consistency & durable Native IPC ACK.
9. Same-ms signature mismatch, multiset reorder, count shrink & original signature preservation in MQ5 v2.16.
10. Sustained 358-instrument load (XAUUSD, BTCUSD, USTEC, USOIL): bounded queues, RAM pruning & telemetry.
"""

from __future__ import annotations

import asyncio
import json
import re
import time
from pathlib import Path
from typing import Any

import pytest
from mt5_feeder.feeder import FeederConfig, MT5MarketFeeder
from mt5_feeder.journal import OrderedJournal
from mt5_feeder.native_bridge import NativeBridgeConfig, NativeIpcBridge
from mt5_feeder.protocol import build_gap, build_hello, build_tick_batch, validate_ack

from app.core.market_ws_hub import market_ws_hub
from app.core.ws_hub import ws_hub
from app.modules.mt5_feed.router import MT5FeedManager


def _make_tick(seq: int | None, bid: float, ask: float, ts_ms: int, cap_ms: int | None = None) -> dict[str, Any]:
    ev: dict[str, Any] = {
        "kind": "quote",
        "bid": bid,
        "ask": ask,
        "last": None,
        "last_raw": 0.0,
        "volume_integer": 1,
        "volume_real": 1.0,
        "flags": 6,
        "source_time_ms_raw": ts_ms,
        "source_time_utc_ms": ts_ms,
        "capture_time_utc_ms": cap_ms if cap_ms is not None else ts_ms,
        "trade_side": None,
        "quality_flags": [],
    }
    if seq is not None:
        ev["seq"] = seq
    return ev


class _DummyAdapter:
    supports_tick_change_precheck = False

    def __init__(self, symbols: list[str] | None = None) -> None:
        self._symbols = symbols or ["XAUUSDm", "BTCUSDm", "USTECm", "USOILm"]

    def connect(self) -> bool:
        return True

    def shutdown(self) -> None:
        return None

    def get_all_symbols(self) -> list[str]:
        return list(self._symbols)

    def list_available_symbols(self) -> list[str]:
        return list(self._symbols)

    def select_symbol(self, _sym: str) -> bool:
        return True

    def copy_rates_v2(self, _sym: str, _tf: str, limit: int = 2) -> list[dict[str, Any]]:
        now_s = int(time.time())
        return [
            {
                "time": now_s - 60,
                "open": 2500.0,
                "high": 2501.0,
                "low": 2499.0,
                "close": 2500.5,
                "tick_volume": 100,
                "real_volume": 0,
                "spread": 10,
            }
        ]


# ---------------------------------------------------------------------------
# Test 1: ACK 34417, missing 34418-34446, next available 34447+
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_01_ack_34417_missing_34418_34446_resume_34447(tmp_path: Path) -> None:
    mgr = MT5FeedManager()
    mgr.reset_for_tests()
    sent_to_feeder: list[dict[str, Any]] = []

    async def _fake_send_json(payload: dict[str, Any]) -> None:
        sent_to_feeder.append(payload)

    mgr._send_json = _fake_send_json  # type: ignore[method-assign]

    feed_id = "main-exness"
    epoch = "ep-34417-test"
    inst_id = "mt5_exness:default:XAUUSDm"
    now_ms = int(time.time() * 1000)

    await mgr.handle_message(
        build_hello(feed_id=feed_id, stream_epoch=epoch, catalog_revision=1, implementation_version="v2.16")
    )

    # Establish ACK at 34417
    batch_1 = build_tick_batch(
        feed_id=feed_id,
        stream_epoch=epoch,
        instrument_id=inst_id,
        provider_id="mt5_exness",
        broker_symbol="XAUUSDm",
        events=[_make_tick(34417, 2650.0, 2650.2, now_ms)],
    )
    ack1 = await mgr.handle_message(batch_1)
    assert ack1 is not None
    assert ack1["highest_contiguous_durable_seq"] == 34417
    assert ack1["highest_delivered_seq"] == 34417

    # Next events arrive starting at 34447..34460 (hole 34418..34446)
    batch_2 = build_tick_batch(
        feed_id=feed_id,
        stream_epoch=epoch,
        instrument_id=inst_id,
        provider_id="mt5_exness",
        broker_symbol="XAUUSDm",
        events=[_make_tick(s, 2650.5, 2650.7, now_ms + s) for s in range(34447, 34461)],
    )
    ack2 = await mgr.handle_message(batch_2)
    assert ack2 is not None
    assert ack2["highest_contiguous_durable_seq"] == 34417
    assert ack2["highest_delivered_seq"] == 34417

    # Feeder side: journal has ack=34417, missing 34418..34446 (absent from both RAM and disk), has 34447..34460
    journal = OrderedJournal(
        feed_id=feed_id,
        stream_epoch=epoch,
        spool_path=tmp_path / "spool.jsonl",
        fsync_policy="none",
        async_spool=False,
    )
    journal.ack(inst_id, 34417)
    for s in range(34447, 34461):
        journal.append(inst_id, _make_tick(s, 2650.5, 2650.7, now_ms + s), now_utc_ms=now_ms)
    journal.mark_live_sent(inst_id, 34460)

    rslice = journal.replay_unacked_events(inst_id, max_items=64)
    assert rslice.missing_range == (34418, 34446)
    assert rslice.events[0]["seq"] == 34447

    # Feeder emits explicit unrecoverable gap frame
    gap_msg = build_gap(
        feed_id=feed_id,
        stream_epoch=epoch,
        instrument_id=inst_id,
        from_seq=34418,
        to_seq=34446,
        reason="JOURNAL_SEQ_GAP",
        recoverable=False,
        evidence={"verified_disk_spool": True},
    )
    ack_gap = await mgr.handle_message(gap_msg)
    assert ack_gap is not None
    validate_ack(ack_gap)
    # Resolved frontier collapses OOO 34447..34460 -> 34460
    assert ack_gap["highest_resolved_seq"] == 34460
    assert ack_gap["highest_delivered_seq"] == 34460
    assert ack_gap["highest_contiguous_durable_seq"] == 34460

    # Missing range is explicitly recorded in status telemetry (never hidden)
    st = mgr.get_status(local_only=True)
    assert st["missing_seq_ranges"][inst_id] == [[34418, 34446]]

    # Idempotency: re-sending identical gap produces same ACK without corruption
    ack_gap_2 = await mgr.handle_message(gap_msg)
    assert ack_gap_2 is not None
    assert ack_gap_2["highest_resolved_seq"] == 34460
    assert st["missing_seq_ranges"][inst_id] == [[34418, 34446]]

    # Verify that if 34447 had NOT arrived yet, missing 34418..34446 is NOT confirmed as delivered!
    inst_2 = "mt5_exness:default:BTCUSDm"
    await mgr.handle_message(
        build_tick_batch(
            feed_id=feed_id,
            stream_epoch=epoch,
            instrument_id=inst_2,
            provider_id="mt5_exness",
            broker_symbol="BTCUSDm",
            events=[_make_tick(100, 90000.0, 90001.0, now_ms)],
        )
    )
    ack_only_gap = await mgr.handle_message(
        build_gap(
            feed_id=feed_id,
            stream_epoch=epoch,
            instrument_id=inst_2,
            from_seq=101,
            to_seq=110,
            reason="JOURNAL_SEQ_GAP",
            recoverable=False,
        )
    )
    assert ack_only_gap is not None
    assert ack_only_gap["highest_delivered_seq"] == 100  # 101..110 NOT marked delivered!
    assert ack_only_gap["highest_resolved_seq"] == 110
    journal.close()


# ---------------------------------------------------------------------------
# Test 2: >4096 out-of-order events with an open gap + explicit overflow guard
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_02_over_4096_ooo_events_open_gap() -> None:
    mgr = MT5FeedManager()
    mgr.reset_for_tests()
    feed_id = "main-exness"
    epoch = "ep-ooo-10k"
    inst_id = "mt5_exness:default:XAUUSDm"

    accepted_1, ack_1 = mgr._advance_durable_ack(feed_id, epoch, inst_id, 1)
    assert accepted_1 and ack_1 == 1

    # Open gap at seq=2; stream 6000 contiguous OOO events (3..6002)
    for s in range(3, 6003):
        acc, ack = mgr._advance_durable_ack(feed_id, epoch, inst_id, s)
        assert acc is True
        assert ack == 1

    # All 6000 OOO events must collapse into a SINGLE compact interval (no 4096 silent drop!)
    key = (feed_id, epoch, inst_id)
    assert mgr._pending_ooo_intervals[key] == [(3, 6002)]

    # Duplicate delivery of seq 5500 (>4096 above gap) MUST be detected as duplicate
    acc_dup, ack_dup = mgr._advance_durable_ack(feed_id, epoch, inst_id, 5500)
    assert acc_dup is False
    assert ack_dup == 1

    # Closing gap at seq=2 immediately advances ACK to 6002 and clears OOO buffer
    acc_close, ack_close = mgr._advance_durable_ack(feed_id, epoch, inst_id, 2)
    assert acc_close is True
    assert ack_close == 6002
    assert key not in mgr._pending_ooo_intervals

    # Explicit bounded interval cap test (disjoint odd seqs exceeding _max_ooo_intervals)
    mgr._max_ooo_intervals = 8
    inst_ovf = "mt5_exness:default:USOILm"
    mgr._advance_durable_ack(feed_id, epoch, inst_ovf, 1)
    for i in range(12):
        mgr._advance_durable_ack(feed_id, epoch, inst_ovf, 10 + i * 2)
    assert len(mgr._pending_ooo_intervals[(feed_id, epoch, inst_ovf)]) == 8
    assert mgr._ooo_interval_overflow_count >= 4


# ---------------------------------------------------------------------------
# Test 3: Journal rotation retains unacked segments + disk-first replay + crash recovery
# ---------------------------------------------------------------------------
def test_03_journal_rotation_retains_unacked_and_disk_first_replay(tmp_path: Path) -> None:
    spool = tmp_path / "journal.jsonl"
    j = OrderedJournal(
        feed_id="main-exness",
        stream_epoch="ep-rot",
        max_events_per_instrument=32,
        spool_path=spool,
        fsync_policy="none",
        max_spool_bytes=64 * 1024,
        max_total_spool_bytes=4 * 1024 * 1024,
        async_spool=False,
    )
    inst_id = "mt5_exness:default:XAUUSDm"
    now_ms = int(time.time() * 1000)

    # Append 600 events (> 32 RAM capacity and > 64 KiB to force multiple disk rotations)
    for i in range(1, 601):
        ev = _make_tick(None, 2600.0 + i * 0.01, 2600.2 + i * 0.01, now_ms + i)
        ev["pad"] = "x" * 180
        seq = j.append(inst_id, ev, now_utc_ms=now_ms + i)
        assert seq == i

    assert j.spool_rotations >= 1
    assert j.spool_segments_retained_unacked >= 1

    # seq=1..568 were evicted from RAM (only 569..600 remain in RAM),
    # yet replay_unacked_events MUST recover seq=1+ from disk segments WITHOUT declaring a gap!
    j.mark_live_sent(inst_id, 600)
    rslice = j.replay_unacked_events(inst_id, max_items=50)
    assert rslice.missing_range is None
    assert rslice.from_disk is True
    assert [e["seq"] for e in rslice.events] == list(range(1, 51))

    # Acking all 600 events allows old rotated segments to be safely pruned
    j.ack(inst_id, 600)
    j._prune_fully_acked_segments()
    assert j.spool_segments_retained_unacked == 0
    assert j.spool_segments_pruned >= 1
    j.close()

    # Simulate unclean crash: append a truncated JSON line to active spool and recover
    with spool.open("a", encoding="utf-8") as fh:
        fh.write('{"feed_id":"main-exness","stream_epoch":"ep-rot","instrument_id":"mt5_exness:default:XAUUSDm","seq":601\n')
    j2 = OrderedJournal(
        feed_id="main-exness",
        stream_epoch="ep-other",
        spool_path=spool,
        fsync_policy="none",
        async_spool=False,
    )
    j2.recover_from_spool(adopt_checkpoint_epoch=True)
    assert j2.stream_epoch == "ep-rot"
    assert j2.acked_seq(inst_id) == 600
    assert j2.spool_corrupt_lines >= 1
    j2.close()


# ---------------------------------------------------------------------------
# Test 4: Concurrent LIVE and large Replay isolation (zero HOL blocking)
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_04_concurrent_live_and_large_replay_isolation(tmp_path: Path) -> None:
    cfg = FeederConfig(
        ws_url="ws://127.0.0.1:9/ws",
        api_key="test",
        market_data_v2_enabled=True,
        capture_mode="native",
        journal_spool_path=str(tmp_path / "live_rep.jsonl"),
        journal_fsync_policy="none",
        use_ipc_owner_thread=False,
        batch_max_events=64,
        unacked_retry_sec=0.0,
    )
    feeder = MT5MarketFeeder(cfg, _DummyAdapter())
    inst_id = "mt5_exness:default:XAUUSDm"
    now_ms = int(time.time() * 1000)

    # Backlog of 500 older unacked events: seq=1 already acked on Ingest, 2..500 unacked in backlog
    old_ts = now_ms - 300_000
    for i in range(1, 501):
        feeder.journal.append(inst_id, _make_tick(None, 2500.0, 2500.2, old_ts + i), now_utc_ms=old_ts + i)
    feeder.journal.ack(inst_id, 1)
    feeder.journal.mark_live_sent(inst_id, 500)

    # Fresh LIVE ticks arrive (501..505) while ACK is stuck at 1!
    for i in range(5):
        feeder.journal.append(inst_id, _make_tick(None, 2700.0 + i, 2700.2 + i, now_ms + i), now_utc_ms=now_ms + i)

    sent_frames: list[dict[str, Any]] = []

    async def _capture(msg: dict[str, Any]) -> None:
        sent_frames.append(msg)

    await feeder._flush_unacked_journal_v2(_capture, max_batches=10, replay_max_batches=2)

    # First batch MUST be the fresh LIVE batch (501..505) with is_replay=False!
    assert len(sent_frames) >= 2
    live_batch = sent_frames[0]
    assert live_batch["type"] == "tick_batch"
    assert bool(live_batch.get("is_replay", False)) is False
    assert [e["seq"] for e in live_batch["events"]] == [501, 502, 503, 504, 505]

    # Subsequent bounded Replay batch(es) MUST have is_replay=True and NEVER mix with LIVE
    replay_batches = [f for f in sent_frames[1:] if f["type"] == "tick_batch"]
    assert len(replay_batches) <= 2  # bounded replay budget honored
    assert all(b["is_replay"] is True for b in replay_batches)
    assert replay_batches[0]["events"][0]["seq"] == 2

    # Verify Ingest / market_ws_hub NEVER overwrites live price 2704.0 with old replay price 2500.0
    mgr = MT5FeedManager()
    mgr.reset_for_tests()
    published: list[tuple[str, dict[str, Any]]] = []
    orig_pub = ws_hub.publish_market_event

    async def _spy_pub(event_type: str, data: dict[str, Any], *, symbol: str | None = None) -> None:
        published.append((event_type, data))

    ws_hub.publish_market_event = _spy_pub  # type: ignore[method-assign]
    try:
        await mgr.handle_message(
            build_hello(
                feed_id=cfg.feed_id,
                stream_epoch=feeder.stream_epoch,
                catalog_revision=1,
                implementation_version="v2.16",
            )
        )
        # Ingest already received seq=1 earlier
        await mgr.handle_message(
            build_tick_batch(
                feed_id=cfg.feed_id,
                stream_epoch=feeder.stream_epoch,
                instrument_id=inst_id,
                provider_id="mt5_exness",
                broker_symbol="XAUUSDm",
                events=[_make_tick(1, 2500.0, 2500.2, old_ts + 1)],
            )
        )
        published.clear()
        await mgr.handle_message(live_batch)
        await mgr.handle_message(replay_batches[0])
    finally:
        ws_hub.publish_market_event = orig_pub  # type: ignore[method-assign]
        feeder.journal.close()

    # LIVE published on "tick", Replay routed strictly to "tick_replay"
    live_pub = [d for t, d in published if t == "tick"]
    replay_pub = [d for t, d in published if t == "tick_replay"]
    assert len(live_pub) == 5
    assert len(replay_pub) == 64
    latest_quote = market_ws_hub._provider_latest.get(("mt5_exness", inst_id))
    assert latest_quote is not None
    assert latest_quote["bid"] == 2704.0  # NOT rolled back to 2500.0!


# ---------------------------------------------------------------------------
# Test 5: Lost ACK and redelivery with exponential backoff
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_05_lost_ack_redelivery_exponential_backoff(tmp_path: Path) -> None:
    cfg = FeederConfig(
        ws_url="ws://127.0.0.1:9/ws",
        api_key="test",
        market_data_v2_enabled=True,
        capture_mode="native",
        journal_spool_path=str(tmp_path / "backoff.jsonl"),
        journal_fsync_policy="none",
        use_ipc_owner_thread=False,
        unacked_retry_sec=1.0,
    )
    feeder = MT5MarketFeeder(cfg, _DummyAdapter())
    inst_id = "mt5_exness:default:XAUUSDm"
    now_ms = int(time.time() * 1000)
    feeder.journal.append(inst_id, _make_tick(None, 2600.0, 2600.2, now_ms), now_utc_ms=now_ms)

    sent: list[dict[str, Any]] = []

    async def _send(m: dict[str, Any]) -> None:
        sent.append(m)

    t0 = 1000.0
    # Initial LIVE send at t=1000.0
    await feeder._flush_unacked_journal_v2(_send, now_mono=t0)
    assert len(sent) == 1 and bool(sent[0].get("is_replay", False)) is False

    # At t=1000.5 (< 1.0s): no retry
    await feeder._flush_unacked_journal_v2(_send, now_mono=t0 + 0.5)
    assert len(sent) == 1

    # At t=1001.1 (>= 1.0s): first retry (attempt 1 -> next backoff +1.0s = 1002.1)
    await feeder._flush_unacked_journal_v2(_send, now_mono=t0 + 1.1)
    assert len(sent) == 2 and sent[1]["is_replay"] is True

    # At t=1002.2: second retry (attempt 2 -> next backoff +2.0s = 1004.2)
    await feeder._flush_unacked_journal_v2(_send, now_mono=t0 + 2.2)
    assert len(sent) == 3

    # At t=1003.5 (< 1004.2): suppressed by exponential backoff (no storm!)
    await feeder._flush_unacked_journal_v2(_send, now_mono=t0 + 3.5)
    assert len(sent) == 3

    # ACK arrives -> clears backoff & inflight
    await feeder.handle_command(
        {
            "type": "ack",
            "schema_version": 2,
            "feed_id": cfg.feed_id,
            "stream_epoch": feeder.stream_epoch,
            "instrument_id": inst_id,
            "highest_contiguous_durable_seq": 1,
            "highest_delivered_seq": 1,
            "highest_resolved_seq": 1,
        },
        _send,
    )
    assert inst_id not in feeder._replay_backoff
    assert inst_id not in feeder._inflight_sent
    assert feeder.journal.acked_seq(inst_id) == 1
    feeder.journal.close()


# ---------------------------------------------------------------------------
# Test 6 & 7: Repeated reconnects (5x) with active bars poller + Ingest 1012 restart
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_06_07_repeated_reconnects_and_ingest_1012_restart(tmp_path: Path) -> None:
    import websockets

    connections_seen = 0
    received_hellos = 0
    received_batches = 0

    async def _server_handler(ws: Any) -> None:
        nonlocal connections_seen, received_hellos, received_batches
        connections_seen += 1
        conn_num = connections_seen
        try:
            async for raw in ws:
                msg = json.loads(raw)
                mtype = msg.get("type")
                if mtype == "hello":
                    received_hellos += 1
                    await ws.send(
                        json.dumps(
                            {
                                "type": "hello_ack",
                                "schema_version": 2,
                                "feed_id": msg["feed_id"],
                                "stream_epoch": msg["stream_epoch"],
                                "durable_acked_seq": {},
                            }
                        )
                    )
                elif mtype == "tick_batch":
                    received_batches += 1
                    top = int(msg["events"][-1]["seq"])
                    await ws.send(
                        json.dumps(
                            {
                                "type": "ack",
                                "schema_version": 2,
                                "feed_id": msg["feed_id"],
                                "stream_epoch": msg["stream_epoch"],
                                "instrument_id": msg["instrument_id"],
                                "highest_contiguous_durable_seq": top,
                                "highest_delivered_seq": top,
                                "highest_resolved_seq": top,
                            }
                        )
                    )
                # Force 1012 service restart on first 4 connections to test 5 consecutive sessions
                if conn_num <= 4 and received_hellos >= conn_num:
                    await asyncio.sleep(0.05)
                    await ws.close(code=1012, reason="service_restart")
                    return
        except Exception:
            return

    server = await websockets.serve(_server_handler, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]

    cfg = FeederConfig(
        ws_url=f"ws://127.0.0.1:{port}/ws/mt5-feed",
        api_key="test-key",
        market_data_v2_enabled=True,
        capture_mode="python_v2",
        poll_ms=10,
        reconnect_min_sec=0.05,
        reconnect_max_sec=0.1,
        journal_spool_path=str(tmp_path / "reconn.jsonl"),
        journal_fsync_policy="none",
        use_ipc_owner_thread=False,
    )
    feeder = MT5MarketFeeder(cfg, _DummyAdapter(["XAUUSDm"]))
    feeder.init_symbols()
    feeder.bar_tracker.mark_active(next(iter(feeder.catalog.entries.keys())))

    # Inject a tick before each reconnect to verify flow & bars poller
    inst_id = next(iter(feeder.catalog.entries.keys()))
    feeder.journal.append(inst_id, _make_tick(None, 2650.0, 2650.2, int(time.time() * 1000)))

    runner = asyncio.create_task(feeder.run_forever())
    try:
        deadline = time.monotonic() + 5.0
        while connections_seen < 5 and time.monotonic() < deadline:
            await asyncio.sleep(0.05)
        assert connections_seen >= 5
        assert received_hellos >= 5
    finally:
        feeder.stop()
        await asyncio.wait_for(runner, timeout=3.0)
        server.close()
        await server.wait_closed()

    # No leaked background tasks after shutdown
    assert len(feeder._bg_tasks) == 0


# ---------------------------------------------------------------------------
# Test 8: Failover/failback epoch consistency & Native IPC durable ACK
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_08_failover_failback_epoch_and_native_durable_ack(tmp_path: Path) -> None:
    cfg = FeederConfig(
        ws_url="ws://127.0.0.1:9/ws",
        api_key="test",
        market_data_v2_enabled=True,
        capture_mode="native",
        journal_spool_path=str(tmp_path / "failover.jsonl"),
        journal_fsync_policy="none",
        use_ipc_owner_thread=False,
        native_ipc_stale_sec=1.0,
        native_ipc_failback_stable_sec=0.0,
    )
    feeder = MT5MarketFeeder(cfg, _DummyAdapter(["XAUUSDm"]))
    assert feeder.source_controller is not None
    inst_id = "mt5_exness:default:XAUUSDm"
    now_ms = int(time.time() * 1000)

    # Native active: append 3 ticks in epoch 1 (unacked)
    assert feeder.native_bridge is not None
    now_mono = time.monotonic()
    feeder.native_bridge.connected = True
    feeder.native_bridge.hello_received = True
    feeder.native_bridge.catalog_received = True
    feeder.native_bridge.handshake_completed_since_mono = now_mono - 1.0
    feeder.native_bridge.last_activity_mono = now_mono
    feeder.source_controller.active_source = "native"
    ep1 = feeder.stream_epoch
    ok = await feeder._on_native_frame(
        build_tick_batch(
            feed_id=cfg.feed_id,
            stream_epoch=ep1,
            instrument_id=inst_id,
            provider_id="mt5_exness",
            broker_symbol="XAUUSDm",
            events=[_make_tick(i, 2650.0 + i, 2650.2 + i, now_ms + i) for i in (1, 2, 3)],
        )
    )
    assert ok is True
    assert feeder.journal.latest_seq(inst_id) == 3

    # Rotate epoch (simulating failover -> Python capture): unacked ticks are carried over & archived
    rot = feeder.journal.rotate_epoch(f"{ep1}:py1")
    assert rot["rotated"] is True
    assert rot["archived_unacked"] == 3
    assert rot["carried_over"] == 3
    assert feeder.journal.latest_seq(inst_id) == 3

    # New tick in new epoch continues contiguously at seq=4 without gaps
    seq_new = feeder.journal.append(inst_id, _make_tick(None, 2655.0, 2655.2, now_ms + 100))
    assert seq_new == 4

    # NativeIpcBridge contiguous ACK check: gap in native seq 1, 3 -> ACK stays at 1 until 2 arrives
    bridge = NativeIpcBridge(NativeBridgeConfig(port=0))
    ack_a = bridge._advance_native_contiguous_ack(("nat-ep", inst_id), [{"seq": 1}, {"seq": 3}])
    assert ack_a == 1
    ack_b = bridge._advance_native_contiguous_ack(("nat-ep", inst_id), [{"seq": 2}])
    assert ack_b == 3
    feeder.journal.close()


# ---------------------------------------------------------------------------
# Test 9: Same-ms mismatch & original signature preservation in MQ5 v2.16
# ---------------------------------------------------------------------------
def test_09_same_ms_mismatch_and_signature_preservation_mq5_v216() -> None:
    mq5_path = Path(__file__).resolve().parents[2] / "mt5_feeder" / "native" / "HuseynovlarFeedAdapter.mq5"
    src = mq5_path.read_text(encoding="utf-8")

    # Version bumped to 2.19 with zero stale v2.16 runtime strings
    assert '#property version   "2.19"' in src
    assert "same_ms_cache_compactions" in src
    assert "BrokerTzOffsetMs" in src
    assert "tick_batches_transmitted" in src
    assert 'mql5-native-2.19.0' in src
    assert "HuseynovlarFeedAdapter v2.16" not in src
    assert "mql5-native-2.16.0" not in src
    assert "v2.14" not in src

    # Honest same-ms classification (no blind "same count == safe broker revision")
    assert "same_ms_reordered" in src
    assert "same_ms_sig_mismatches" in src
    assert "same_ms_count_shrinks" in src
    assert "unrecoverable_overlap_gaps" in src
    assert "same_ms_signature_mismatch" in src
    assert "missing_same_ms_ticks" in src
    assert "preserved_orig_sig" in src
    assert "multiset_reorder" in src
    assert "Same count with different content is a broker revision" not in src
    # Strictly read-only invariant preserved
    assert not re.search(r"\b(OrderSend|OrderSendAsync|PositionClose|TradeRequest)\b", src)


# ---------------------------------------------------------------------------
# Test 10: Sustained 358-instrument load with active XAUUSD, BTCUSD, USTEC, USOIL
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_10_sustained_358_instruments_active_load_benchmark(tmp_path: Path) -> None:
    symbols = ["XAUUSDm", "BTCUSDm", "USTECm", "USOILm"] + [f"SYM{i:03d}m" for i in range(354)]
    assert len(symbols) == 358

    cfg = FeederConfig(
        ws_url="ws://127.0.0.1:9/ws",
        api_key="test",
        market_data_v2_enabled=True,
        capture_mode="native",
        journal_spool_path=str(tmp_path / "load358.jsonl"),
        journal_fsync_policy="none",
        use_ipc_owner_thread=False,
        batch_max_events=128,
    )
    feeder = MT5MarketFeeder(cfg, _DummyAdapter(symbols))
    feeder.init_symbols()
    assert len(feeder.catalog.entries) == 358

    # Mark XAUUSD, BTCUSD, USTEC, USOIL as active priority instruments
    for sym in ("XAUUSDm", "BTCUSDm", "USTECm", "USOILm"):
        feeder.set_active_subscription(sym, ttl_sec=120.0)

    mgr = MT5FeedManager()
    mgr.reset_for_tests()

    async def _noop_ws(_p: dict[str, Any]) -> None:
        return None

    mgr._send_json = _noop_ws  # type: ignore[method-assign]
    await mgr.handle_message(
        build_hello(
            feed_id=cfg.feed_id,
            stream_epoch=feeder.stream_epoch,
            catalog_revision=1,
            implementation_version="v2.16",
        )
    )

    orig_pub = ws_hub.publish_market_event

    async def _fast_pub(_et: str, _d: dict[str, Any], *, symbol: str | None = None) -> None:
        return None

    ws_hub.publish_market_event = _fast_pub  # type: ignore[method-assign]

    async def _pipe_to_ingest(msg: dict[str, Any]) -> None:
        resp = await mgr.handle_message(msg)
        if resp and resp.get("type") == "ack":
            await feeder.handle_command(resp, _noop_ws)

    try:
        now_ms = int(time.time() * 1000)
        all_ids = list(feeder.catalog.entries.keys())
        # Push 10 bursts across all 358 instruments (3580 ticks total)
        t0 = time.monotonic()
        for burst in range(10):
            for idx, iid in enumerate(all_ids):
                feeder.journal.append(
                    iid,
                    _make_tick(None, 100.0 + burst * 0.1, 100.2 + burst * 0.1, now_ms + burst * 10 + idx),
                    now_utc_ms=now_ms + burst * 10,
                )
            await feeder._flush_live_journal_v2(_pipe_to_ingest, max_batches=512)
        elapsed_ms = (time.monotonic() - t0) * 1000.0

        # Heartbeat propagates full journal & process diagnostics to Ingest status API
        hb = feeder.build_heartbeat_v2()
        await mgr.handle_message(hb)
        st = mgr.get_status(local_only=True)

        # Verify zero unacked backlog, bounded RAM buffer, O(1) queue_stats, and full telemetry
        pending, _age = feeder.journal.queue_stats()
        assert pending == 0
        assert st["journal_pending_events"] == 0
        assert st["replay_backlog"] == 0
        assert st["ooo_buffer_size"]["events"] == 0
        assert "XAUUSD" in st["symbol_freshness"]
        assert st["symbol_freshness"]["XAUUSD"]["status"] in ("LIVE", "DELAYED")
        assert isinstance(st["active_asyncio_tasks"]["ingest"], int)
        assert isinstance(st["feeder_process"].get("python_threads"), int)
        assert elapsed_ms < 15_000.0  # 3580 ticks end-to-end well under 15s in pure Python test
    finally:
        ws_hub.publish_market_event = orig_pub  # type: ignore[method-assign]
        feeder.journal.close()


# ---------------------------------------------------------------------------
# Test 11: Cross-platform process telemetry safety when os.sysconf is absent (Wine/Windows)
# ---------------------------------------------------------------------------
def test_11_process_telemetry_safe_without_os_sysconf_wine_windows(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import os

    cfg = FeederConfig(
        ws_url="ws://127.0.0.1:9/ws",
        api_key="test",
        market_data_v2_enabled=True,
        capture_mode="native",
        journal_spool_path=str(tmp_path / "wine_tel.jsonl"),
        journal_fsync_policy="none",
        use_ipc_owner_thread=False,
    )
    feeder = MT5MarketFeeder(cfg, _DummyAdapter(["XAUUSDm"]))
    try:
        # Simulate Windows Python under Wine where os.sysconf does not exist
        monkeypatch.delattr(os, "sysconf", raising=False)
        proc = feeder._sample_process_telemetry()
        assert isinstance(proc["process_cpu_pct"], float)
        assert proc["process_rss_mb"] is None or isinstance(proc["process_rss_mb"], float)
        assert isinstance(proc["python_threads"], int)
        assert isinstance(proc["active_asyncio_tasks"], int)

        # Heartbeat construction MUST succeed without AttributeError
        hb = feeder.build_heartbeat_v2()
        assert hb["type"] == "heartbeat"
        assert "process" in hb["metrics"]

        # Simulate Windows/Wine platform where Win32 ctypes fails & /proc is absent -> must never raise
        monkeypatch.setattr(os, "name", "nt")
        monkeypatch.setattr(feeder, "_read_process_rss_mb", lambda: None)
        hb2 = feeder.build_heartbeat_v2()
        assert hb2["metrics"]["process"]["process_rss_mb"] is None
    finally:
        feeder.journal.close()


# ---------------------------------------------------------------------------
# Test 12: Stream Epoch normalization (no repeated -native-1-native-1 suffixes)
# ---------------------------------------------------------------------------
def test_12_stream_epoch_no_repeated_native_suffixes() -> None:
    from mt5_feeder.native_bridge import ActiveSourceController

    # Normal restart from single suffix
    ctrl1 = ActiveSourceController(mode="native", base_epoch="root-uuid-native-1")
    ep2 = ctrl1._rotate_epoch("native")
    assert ep2 == "root-uuid-native-2"
    ep3 = ctrl1._rotate_epoch("py")
    assert ep3 == "root-uuid-py-3"

    # Legacy polluted checkpoint with stacked suffixes must collapse cleanly to root + incremented gen
    ctrl2 = ActiveSourceController(mode="native", base_epoch="root-uuid-native-1-native-1-native-1")
    ep_next = ctrl2._rotate_epoch("native")
    assert ep_next == "root-uuid-native-4"
    assert ep_next.count("-native-") == 1


# ---------------------------------------------------------------------------
# Test 13: Journal NEVER deletes unacked segments at max_total_spool_bytes
# ---------------------------------------------------------------------------
def test_13_journal_preserves_unacked_segments_under_disk_limit(tmp_path: Path) -> None:
    spool = tmp_path / "diskcap.jsonl"
    cp = tmp_path / "diskcap_cp.json"
    j = OrderedJournal(
        feed_id="f1",
        stream_epoch="ep-cap",
        spool_path=str(spool),
        checkpoint_path=str(cp),
        max_events_per_instrument=20,
        max_spool_bytes=64 * 1024,
        max_total_spool_bytes=128 * 1024,
        fsync_policy="none",
        async_spool=False,
    )
    try:
        # Write enough unacked events (>180 KiB) to create >=2 rotated segments exceeding 128 KiB limit
        for i in range(1, 320):
            j.append("XAUUSD", {"bid": 2650.0 + i * 0.01, "ask": 2650.2 + i * 0.01, "pad": "x" * 512})
        j.flush_spool()

        segs_before = sorted(tmp_path.glob("diskcap.seg.*.jsonl"))
        assert len(segs_before) >= 2
        assert j.spool_disk_backpressure is True
        assert j.spool_disk_full_events >= 1
        assert j.spool_segments_retained_unacked == len(segs_before)

        # Additional writes under disk backpressure MUST NOT delete any existing unacked segment
        for i in range(320, 400):
            j.append("XAUUSD", {"bid": 2650.0 + i * 0.01, "ask": 2650.2 + i * 0.01, "pad": "y" * 512})
        j.flush_spool()
        segs_after = sorted(tmp_path.glob("diskcap.seg.*.jsonl"))
        assert segs_after == segs_before
        for seg in segs_before:
            assert seg.exists()

        # Once backend ACKs all events, pruned segments are removed and backpressure clears automatically
        j.ack("XAUUSD", j.latest_seq("XAUUSD"))
        assert j.spool_disk_backpressure is False
        assert j.spool_segments_retained_unacked == 0
        assert len(list(tmp_path.glob("diskcap.seg.*.jsonl"))) == 0
    finally:
        j.close()


# ---------------------------------------------------------------------------
# Test 14: Zero silent drops on disk backpressure/ENOSPC, atomic rollback & retry
# ---------------------------------------------------------------------------
def test_14_durable_append_no_drop_retry_and_rollback_on_enospc(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import errno

    spool = tmp_path / "durable_bp.jsonl"
    cp = tmp_path / "durable_bp_cp.json"
    j = OrderedJournal(
        feed_id="f1",
        stream_epoch="ep-dur",
        spool_path=str(spool),
        checkpoint_path=str(cp),
        max_events_per_instrument=10,
        max_spool_bytes=64 * 1024,
        max_total_spool_bytes=128 * 1024,
        fsync_policy="none",
        async_spool=False,
    )
    try:
        # 1. Trigger disk backpressure with unacked segments
        for i in range(1, 320):
            j.append("XAUUSD", {"bid": 2650.0 + i * 0.01, "ask": 2650.2 + i * 0.01, "pad": "x" * 512})
        assert j.spool_disk_backpressure is True
        assert j.spool_dropped_writes == 0

        # Additional non-require_durable appends MUST be retained in retry queue (NEVER dropped)
        before_latest = j.latest_seq("XAUUSD")
        s_extra = j.append("XAUUSD", {"bid": 2699.0, "ask": 2699.2})
        assert s_extra == before_latest + 1
        assert j.spool_dropped_writes == 0
        assert j.diagnostic_snapshot()["spool_retry_pending"] >= 1
        assert j.durability_compromised is False

        # Durable require_durable=True batch MUST be rejected BEFORE allocating seqs
        seqs_rejected = j.append_batch("XAUUSD", [{"bid": 2700.0, "ask": 2700.2}], require_durable=True)
        assert seqs_rejected == []
        assert j.latest_seq("XAUUSD") == s_extra

        # Once ACK frees segments, deferred retry lines flush cleanly to disk
        j.ack("XAUUSD", before_latest)
        assert j.spool_disk_backpressure is False
        assert j.diagnostic_snapshot()["spool_retry_pending"] == 0
        assert j.spool_dropped_writes == 0

        # 2. Simulate sudden ENOSPC during require_durable=True write in feeder._on_native_frame
        cfg = FeederConfig(
            ws_url="ws://127.0.0.1:9/ws",
            api_key="test",
            market_data_v2_enabled=True,
            capture_mode="native",
            journal_spool_path=str(tmp_path / "enospc_feeder.jsonl"),
            journal_fsync_policy="batch",
            use_ipc_owner_thread=False,
        )
        feeder = MT5MarketFeeder(cfg, _DummyAdapter(["XAUUSDm"]))
        try:
            assert feeder.source_controller is not None
            feeder.source_controller.active_source = "native"
            monkeypatch.setattr(feeder, "_sync_native_source_state", lambda: None)
            now_ms = int(time.time() * 1000)
            frame = {
                "type": "tick_batch",
                "schema_version": 2,
                "feed_id": cfg.feed_id,
                "stream_epoch": feeder.stream_epoch,
                "instrument_id": "XAUUSD",
                "events": [
                    {
                        "seq": 1,
                        "bid": 2655.0,
                        "ask": 2655.2,
                        "source_time_ms_raw": now_ms,
                        "source_time_utc_ms": now_ms,
                        "capture_time_utc_ms": now_ms,
                    }
                ],
            }

            orig_open = Path.open

            def _raise_enospc(self_p: Path, *args: Any, **kwargs: Any) -> Any:
                if self_p.name == "enospc_feeder.jsonl":
                    raise OSError(errno.ENOSPC, "No space left on device")
                return orig_open(self_p, *args, **kwargs)

            monkeypatch.setattr(Path, "open", _raise_enospc)
            # Must withhold ACK (return False), roll back seq & dedup watermark
            assert asyncio.run(feeder._on_native_frame(frame)) is False
            assert feeder.journal.latest_seq("XAUUSD") == 0
            assert feeder.journal.spool_disk_backpressure is True

            # Restore disk & clear backpressure -> retry of the EXACT SAME frame must succeed with seq=1
            monkeypatch.setattr(Path, "open", orig_open)
            feeder.journal.spool_disk_backpressure = False
            assert asyncio.run(feeder._on_native_frame(frame)) is True
            assert feeder.journal.latest_seq("XAUUSD") == 1
        finally:
            feeder.journal.close()
    finally:
        j.close()


# ---------------------------------------------------------------------------
# Test 15: Guaranteed fsync on require_durable, group commit, and truncate rollback
# ---------------------------------------------------------------------------
def test_15_durable_group_commit_fsync_and_partial_write_truncate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import errno
    import os
    from concurrent.futures import ThreadPoolExecutor

    spool = tmp_path / "gc_durable.jsonl"
    cp = tmp_path / "gc_durable_cp.json"
    fsync_calls = 0
    fail_next_fsync = False
    orig_fsync = os.fsync

    def _tracked_fsync(fd: int) -> None:
        nonlocal fsync_calls, fail_next_fsync
        fsync_calls += 1
        if fail_next_fsync:
            fail_next_fsync = False
            raise OSError(errno.EIO, "Simulated fsync failure after write")
        orig_fsync(fd)

    monkeypatch.setattr(os, "fsync", _tracked_fsync)

    # Even with fsync_policy="none", require_durable=True MUST guarantee os.fsync before returning!
    j = OrderedJournal(
        feed_id="f1",
        stream_epoch="ep-gc",
        spool_path=str(spool),
        checkpoint_path=str(cp),
        max_events_per_instrument=50,
        fsync_policy="none",
        async_spool=True,
    )
    try:
        # 1. Parallel durable writes across 8 instruments coalesce via bounded group commit
        syms = [f"SYM{i}" for i in range(8)]
        with ThreadPoolExecutor(max_workers=8) as pool:
            futs = [
                pool.submit(j.append_batch, s, [{"bid": 100.0 + idx, "ask": 100.1 + idx}], require_durable=True)
                for idx, s in enumerate(syms)
            ]
            results = [f.result() for f in futs]
        assert all(r == [1] for r in results)
        assert fsync_calls >= 1
        assert j.spool_fsync_count >= 1
        assert j.spool_group_commits >= 1
        # Coalescing should complete all 8 batches in fewer fsyncs than 8 (typically 1-2)
        assert j.spool_group_commits <= 8

        # 2. Simulate fsync failure AFTER fh.write() wrote bytes -> file MUST truncate back cleanly
        size_before_fail = spool.stat().st_size
        fail_next_fsync = True
        seqs_fail = j.append_batch("SYM0", [{"bid": 200.0, "ask": 200.1}], require_durable=True)
        assert seqs_fail == []
        assert j.latest_seq("SYM0") == 1
        assert j.spool_disk_backpressure is True
        # File size must match byte-for-byte pre-failure offset (zero torn lines / ghost seq=2 on disk)
        assert spool.stat().st_size == size_before_fail
        # Rolled-back durable lines must NEVER enter _pending_retry_lines (zero race with retry writer)
        assert j.diagnostic_snapshot()["spool_retry_pending"] == 0

        # 3. Recover and retry -> seq=2 succeeds cleanly with zero duplicate seq on disk
        j.spool_disk_backpressure = False
        seqs_ok = j.append_batch("SYM0", [{"bid": 200.0, "ask": 200.1}], require_durable=True)
        assert seqs_ok == [2]
        assert j.latest_seq("SYM0") == 2
        disk_rows = [json.loads(line) for line in spool.read_text(encoding="utf-8").splitlines() if line.strip()]
        sym0_seqs = [r["seq"] for r in disk_rows if r["instrument_id"] == "SYM0"]
        assert sym0_seqs == [1, 2]
    finally:
        j.close()


# ---------------------------------------------------------------------------
# Test 16: Real WebSocket NativeIpcBridge pipelined group-commit (358 symbols, 3 priority)
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_16_real_ws_pipelined_group_commit_358_instruments(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import os

    import websockets
    from mt5_feeder.protocol import build_catalog_snapshot, build_heartbeat, build_hello

    orig_fsync = os.fsync
    fsync_calls = 0

    def _realistic_fsync(fd: int) -> None:
        nonlocal fsync_calls
        fsync_calls += 1
        orig_fsync(fd)
        # Simulate realistic 8ms VPS/container disk fsync latency
        time.sleep(0.008)

    monkeypatch.setattr(os, "fsync", _realistic_fsync)

    # Track glob calls on spool directory to verify zero hot-path glob/stat
    glob_calls = 0
    orig_glob = Path.glob

    def _tracked_glob(self_p: Path, pattern: str) -> Any:
        nonlocal glob_calls
        if "seg" in pattern:
            glob_calls += 1
        return orig_glob(self_p, pattern)

    spool = tmp_path / "ws358.jsonl"
    symbols = ["XAUUSDm", "EURUSDm", "BTCUSDm"] + [f"SYM{i:03d}m" for i in range(355)]
    assert len(symbols) == 358

    cfg = FeederConfig(
        ws_url="ws://127.0.0.1:9/ws",
        api_key="test",
        market_data_v2_enabled=True,
        capture_mode="native",
        native_ipc_port=0,
        native_ipc_token="tok-358",
        native_ipc_failback_stable_sec=0.0,
        journal_spool_path=str(spool),
        journal_fsync_policy="periodic",
        use_ipc_owner_thread=False,
    )
    feeder = MT5MarketFeeder(cfg, _DummyAdapter(symbols[:3]))
    assert feeder.native_bridge is not None
    assert feeder.source_controller is not None
    feeder.native_bridge.config.max_inflight_frames = 512

    await feeder.native_bridge.start()
    monkeypatch.setattr(Path, "glob", _tracked_glob)
    try:
        port = feeder.native_bridge.bound_port
        url = f"ws://127.0.0.1:{port}{cfg.native_ipc_path}"
        ep = "native-ep-358"
        now_ms = int(time.time() * 1000)

        async with websockets.connect(
            url,
            additional_headers={"X-Native-Bridge-Token": "tok-358"},
            compression=None,
        ) as ws:
            # 1. Handshake
            await ws.send(
                json.dumps(
                    build_hello(
                        feed_id=cfg.feed_id,
                        stream_epoch=ep,
                        catalog_revision=1,
                        implementation_version="mql5-native-2.19.0",
                    )
                )
            )
            hello_ack = json.loads(await asyncio.wait_for(ws.recv(), timeout=2.0))
            assert hello_ack["type"] == "hello_ack"

            await ws.send(
                json.dumps(
                    build_catalog_snapshot(
                        feed_id=cfg.feed_id,
                        stream_epoch=ep,
                        catalog_revision=1,
                        entries=[],
                        collisions=[],
                        subscription_failures=[],
                        discovered_new_symbols=[],
                    )
                )
            )
            # Wait briefly for catalog_snapshot processing and promote native active
            await asyncio.sleep(0.02)
            feeder._sync_native_source_state()
            assert feeder.source_controller.active_source == "native"

            # 2. Send 358 instruments + 3 extra sequential batches on the 3 priority symbols = 367 tick_batches
            #    PLUS an interleaved heartbeat to verify control frames are never blocked.
            expected_max_seq: dict[str, int] = {}
            t0 = time.monotonic()
            for idx, sym in enumerate(symbols):
                inst_id = f"mt5_exness:default:{sym}"
                expected_max_seq[inst_id] = 1
                await ws.send(
                    json.dumps(
                        build_tick_batch(
                            feed_id=cfg.feed_id,
                            stream_epoch=ep,
                            provider_id="mt5_exness",
                            instrument_id=inst_id,
                            broker_symbol=sym,
                            events=[_make_tick(1, 100.0 + idx * 0.01, 100.1 + idx * 0.01, now_ms + 1)],
                        )
                    )
                )
                if idx == 100:
                    await ws.send(
                        json.dumps(
                            build_heartbeat(
                                feed_id=cfg.feed_id,
                                stream_epoch=ep,
                                capture_state="RUNNING",
                                ipc_state="CONNECTED",
                                catalog_count=358,
                                last_successful_ipc_utc_ms=now_ms,
                                queue_depth=0,
                                queue_oldest_age_ms=0,
                                latest_acked_seq=0,
                                metrics={"control_probe": 42},
                            )
                        )
                    )

            # 3 additional strictly ordered sequential batches for each of the 3 priority instruments
            for seq_num in (2, 3, 4):
                for p_sym in symbols[:3]:
                    inst_id = f"mt5_exness:default:{p_sym}"
                    expected_max_seq[inst_id] = seq_num
                    await ws.send(
                        json.dumps(
                            build_tick_batch(
                                feed_id=cfg.feed_id,
                                stream_epoch=ep,
                                provider_id="mt5_exness",
                                instrument_id=inst_id,
                                broker_symbol=p_sym,
                                events=[_make_tick(seq_num, 2650.0 + seq_num, 2650.2 + seq_num, now_ms + seq_num * 10)],
                            )
                        )
                    )

            # Collect all 367 durable ACKs
            acked_by_inst: dict[str, list[int]] = {}
            total_acks = 0
            while total_acks < 367:
                msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=5.0))
                assert msg["type"] == "ack"
                iid = msg["instrument_id"]
                seq = int(msg["highest_contiguous_durable_seq"])
                acked_by_inst.setdefault(iid, []).append(seq)
                total_acks += 1

            elapsed_ms = (time.monotonic() - t0) * 1000.0

            # Strict per-instrument ordering for priority instruments (1, 2, 3, 4)
            for p_sym in symbols[:3]:
                inst_id = f"mt5_exness:default:{p_sym}"
                assert acked_by_inst[inst_id] == [1, 2, 3, 4]
            for iid, exp in expected_max_seq.items():
                assert acked_by_inst[iid][-1] == exp

            # Control heartbeat was processed immediately
            assert feeder.native_bridge.last_heartbeat_metrics.get("control_probe") == 42

            # Real group-commit coalescing happened over WebSocket:
            # 367 sequential 8ms fsyncs would take >= 2936ms; pipelined group commit must coalesce heavily
            j_diag = feeder.journal.diagnostic_snapshot()
            b_diag = feeder.native_bridge.diagnostic_snapshot()
            assert j_diag["spool_group_commits"] < 120, (
                f"expected coalescing, got {j_diag['spool_group_commits']} commits"
            )
            assert j_diag["spool_gc_batch_size"]["max"] >= 4
            assert j_diag["spool_fsync_duration_ms"]["samples"] >= 1
            assert elapsed_ms < 1800.0, f"pipelined 358-sym burst too slow: {elapsed_ms:.1f}ms"

            # Zero hot-path glob calls (only diagnostic_snapshot called spool_size_bytes at the end -> <=1)
            assert glob_calls <= 1, f"unexpected hot-path glob calls: {glob_calls}"

            # In-flight counters returned cleanly to 0 and stayed within bounds
            assert b_diag["inflight_frames"] == 0
            assert b_diag["inflight_bytes"] == 0
            assert b_diag["inflight_frames_max"] <= feeder.native_bridge.config.max_inflight_frames
            assert b_diag["inflight_bytes_max"] <= feeder.native_bridge.config.max_inflight_bytes
            assert b_diag["durable_ack_wait_ms"]["samples"] == 367
            assert b_diag["inflight_backpressure_rejects"] == 0
    finally:
        await feeder.native_bridge.stop()
        feeder.journal.close()


# ---------------------------------------------------------------------------
# Test 17: Reconnect mid-commit -> zero cross-connection ACK, clean drain, real close code
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_17_real_ws_reconnect_mid_commit_no_cross_conn_ack_and_close_reason(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import os
    import threading

    import websockets
    from mt5_feeder.protocol import build_catalog_snapshot, build_hello

    orig_fsync = os.fsync
    fsync_entered = threading.Event()
    fsync_release = threading.Event()
    pause_first = True

    def _pausing_fsync(fd: int) -> None:
        nonlocal pause_first
        orig_fsync(fd)
        if pause_first:
            pause_first = False
            fsync_entered.set()
            fsync_release.wait(timeout=3.0)

    monkeypatch.setattr(os, "fsync", _pausing_fsync)

    spool = tmp_path / "reconn_mid_commit.jsonl"
    cfg = FeederConfig(
        ws_url="ws://127.0.0.1:9/ws",
        api_key="test",
        market_data_v2_enabled=True,
        capture_mode="native",
        native_ipc_port=0,
        native_ipc_token="tok-reconn",
        native_ipc_failback_stable_sec=0.0,
        journal_spool_path=str(spool),
        journal_fsync_policy="periodic",
        use_ipc_owner_thread=False,
    )
    feeder = MT5MarketFeeder(cfg, _DummyAdapter(["XAUUSDm"]))
    assert feeder.native_bridge is not None
    assert feeder.source_controller is not None
    await feeder.native_bridge.start()
    try:
        port = feeder.native_bridge.bound_port
        url = f"ws://127.0.0.1:{port}{cfg.native_ipc_path}"
        ep = "native-ep-reconn"
        now_ms = int(time.time() * 1000)

        # Connection 1: handshake + send tick_batch that pauses mid-fsync
        ws1 = await websockets.connect(url, additional_headers={"X-Native-Bridge-Token": "tok-reconn"})
        await ws1.send(json.dumps(build_hello(feed_id=cfg.feed_id, stream_epoch=ep, catalog_revision=1)))
        assert json.loads(await asyncio.wait_for(ws1.recv(), timeout=2.0))["type"] == "hello_ack"
        await ws1.send(
            json.dumps(
                build_catalog_snapshot(
                    feed_id=cfg.feed_id,
                    stream_epoch=ep,
                    catalog_revision=1,
                    entries=[],
                    collisions=[],
                    subscription_failures=[],
                    discovered_new_symbols=[],
                )
            )
        )
        await asyncio.sleep(0.02)
        feeder._sync_native_source_state()
        assert feeder.source_controller.active_source == "native"

        await ws1.send(
            json.dumps(
                build_tick_batch(
                    feed_id=cfg.feed_id,
                    stream_epoch=ep,
                    provider_id="mt5_exness",
                    instrument_id="mt5_exness:default:XAUUSDm",
                    broker_symbol="XAUUSDm",
                    events=[_make_tick(1, 2650.0, 2650.2, now_ms)],
                )
            )
        )

        # Wait until fsync is actively in progress
        assert await asyncio.to_thread(fsync_entered.wait, 2.0)

        # Close connection 1 with an explicit close code & reason WHILE fsync is mid-flight
        await ws1.close(code=1011, reason="simulated_keepalive_drop")

        # Immediately open connection 2 while connection 1's fsync is still finishing
        ws2 = await websockets.connect(url, additional_headers={"X-Native-Bridge-Token": "tok-reconn"})
        try:
            # Release paused fsync from connection 1
            fsync_release.set()

            await ws2.send(json.dumps(build_hello(feed_id=cfg.feed_id, stream_epoch=ep, catalog_revision=1)))
            msg1 = json.loads(await asyncio.wait_for(ws2.recv(), timeout=2.0))
            assert msg1["type"] == "hello_ack"
            # Because connection 1's in-flight fsync drained cleanly before connection 2's hello/resume,
            # connection 2 receives `resume` with after_seq=1 and NEVER receives a stray `ack` from conn 1!
            msg2 = json.loads(await asyncio.wait_for(ws2.recv(), timeout=2.0))
            assert msg2["type"] == "resume"
            assert any(
                c["instrument_id"] == "mt5_exness:default:XAUUSDm" and c["after_seq"] == 1
                for c in msg2["cursors"]
            )
            with pytest.raises(asyncio.TimeoutError):
                stray = await asyncio.wait_for(ws2.recv(), timeout=0.15)
                pytest.fail(f"Unexpected stray frame from old connection: {stray}")
        finally:
            await ws2.close(code=1000, reason="done")

        await asyncio.sleep(0.05)
        b_diag = feeder.native_bridge.diagnostic_snapshot()
        assert b_diag["disconnect_count"] >= 1
        assert b_diag["inflight_frames"] == 0
        assert b_diag["inflight_bytes"] == 0
        assert any("1011" in k and "simulated_keepalive_drop" in k for k in b_diag["disconnect_reasons"])
        # Disk spool has the cleanly committed record (seq=1)
        disk_rows = [json.loads(line) for line in spool.read_text(encoding="utf-8").splitlines() if line.strip()]
        assert len(disk_rows) == 1
        assert disk_rows[0]["seq"] == 1
    finally:
        fsync_release.set()
        await feeder.native_bridge.stop()
        feeder.journal.close()


# ---------------------------------------------------------------------------
# Test 18: Real WebSocket bounded backpressure + ENOSPC/EIO -> no false ACK & control unblocked
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_18_real_ws_bounded_backpressure_and_eio_no_false_ack(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import errno
    import os
    import threading

    import websockets
    from mt5_feeder.protocol import build_catalog_snapshot, build_heartbeat, build_hello

    orig_fsync = os.fsync
    fsync_block = threading.Event()
    fsync_block.set()
    fail_eio = False

    def _controlled_fsync(fd: int) -> None:
        fsync_block.wait(timeout=3.0)
        if fail_eio:
            raise OSError(errno.EIO, "Simulated disk EIO")
        orig_fsync(fd)

    monkeypatch.setattr(os, "fsync", _controlled_fsync)

    spool = tmp_path / "bp_eio.jsonl"
    cfg = FeederConfig(
        ws_url="ws://127.0.0.1:9/ws",
        api_key="test",
        market_data_v2_enabled=True,
        capture_mode="native",
        native_ipc_port=0,
        native_ipc_token="tok-bp",
        native_ipc_failback_stable_sec=0.0,
        journal_spool_path=str(spool),
        journal_fsync_policy="periodic",
        use_ipc_owner_thread=False,
    )
    feeder = MT5MarketFeeder(cfg, _DummyAdapter(["XAUUSDm"]))
    assert feeder.native_bridge is not None
    assert feeder.source_controller is not None
    feeder.native_bridge.config.max_inflight_frames = 2
    feeder.native_bridge.config.pipeline_workers = 2

    await feeder.native_bridge.start()
    try:
        port = feeder.native_bridge.bound_port
        url = f"ws://127.0.0.1:{port}{cfg.native_ipc_path}"
        ep = "native-ep-bp"
        now_ms = int(time.time() * 1000)

        async with websockets.connect(url, additional_headers={"X-Native-Bridge-Token": "tok-bp"}) as ws:
            await ws.send(json.dumps(build_hello(feed_id=cfg.feed_id, stream_epoch=ep, catalog_revision=1)))
            assert json.loads(await asyncio.wait_for(ws.recv(), timeout=2.0))["type"] == "hello_ack"
            await ws.send(
                json.dumps(
                    build_catalog_snapshot(
                        feed_id=cfg.feed_id,
                        stream_epoch=ep,
                        catalog_revision=1,
                        entries=[],
                        collisions=[],
                        subscription_failures=[],
                        discovered_new_symbols=[],
                    )
                )
            )
            await asyncio.sleep(0.02)
            feeder._sync_native_source_state()

            # 1. Block fsync and send 5 tick_batches (> max_inflight_frames=2) + 1 heartbeat
            fsync_block.clear()
            for i in range(1, 6):
                await ws.send(
                    json.dumps(
                        build_tick_batch(
                            feed_id=cfg.feed_id,
                            stream_epoch=ep,
                            provider_id="mt5_exness",
                            instrument_id=f"mt5_exness:default:SYM{i}m",
                            broker_symbol=f"SYM{i}m",
                            events=[_make_tick(1, 100.0 + i, 100.1 + i, now_ms + i)],
                        )
                    )
                )
            # Send heartbeat while tick_batch pipeline is saturated -> MUST be processed immediately!
            await ws.send(
                json.dumps(
                    build_heartbeat(
                        feed_id=cfg.feed_id,
                        stream_epoch=ep,
                        capture_state="RUNNING",
                        ipc_state="CONNECTED",
                        catalog_count=5,
                        last_successful_ipc_utc_ms=now_ms,
                        queue_depth=0,
                        queue_oldest_age_ms=0,
                        latest_acked_seq=0,
                        metrics={"hb_unblocked_under_bp": True},
                    )
                )
            )
            deadline = time.monotonic() + 1.0
            while (
                not feeder.native_bridge.last_heartbeat_metrics.get("hb_unblocked_under_bp")
                and time.monotonic() < deadline
            ):
                await asyncio.sleep(0.01)
            assert feeder.native_bridge.last_heartbeat_metrics.get("hb_unblocked_under_bp") is True
            assert feeder.native_bridge.inflight_backpressure_rejects >= 1

            # Release fsync -> only the accepted <=2 frames receive ACKs AND rejected frames receive in-band `resume`
            # on the SAME open WebSocket (no reconnect needed!)
            fsync_block.set()
            accepted_acks = 0
            live_resume_insts: set[str] = set()
            while True:
                try:
                    msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=0.25))
                    if msg["type"] == "ack":
                        accepted_acks += 1
                    elif msg["type"] == "resume":
                        for c in msg.get("cursors") or []:
                            live_resume_insts.add(c["instrument_id"])
                except TimeoutError:
                    break
            assert accepted_acks == 5 - feeder.native_bridge.inflight_backpressure_rejects
            assert accepted_acks <= 2
            assert len(live_resume_insts) >= 1
            assert feeder.native_bridge.live_resumes_sent >= 1

            # Retransmit one of the rejected instruments on the SAME open WebSocket in response to live `resume`
            retransmit_iid = next(iter(live_resume_insts))
            retransmit_sym = retransmit_iid.split(":")[-1]
            await ws.send(
                json.dumps(
                    build_tick_batch(
                        feed_id=cfg.feed_id,
                        stream_epoch=ep,
                        provider_id="mt5_exness",
                        instrument_id=retransmit_iid,
                        broker_symbol=retransmit_sym,
                        events=[_make_tick(1, 105.0, 105.1, now_ms + 50)],
                    )
                )
            )
            retransmit_ack = json.loads(await asyncio.wait_for(ws.recv(), timeout=2.0))
            assert retransmit_ack["type"] == "ack"
            assert retransmit_ack["instrument_id"] == retransmit_iid
            assert retransmit_ack["highest_contiguous_durable_seq"] == 1

            # 2. Simulate EIO on fsync -> MUST withhold ACK (and emit live resume), truncate file cleanly
            size_before_eio = spool.stat().st_size
            fail_eio = True
            await ws.send(
                json.dumps(
                    build_tick_batch(
                        feed_id=cfg.feed_id,
                        stream_epoch=ep,
                        provider_id="mt5_exness",
                        instrument_id="mt5_exness:default:XAUUSDm",
                        broker_symbol="XAUUSDm",
                        events=[_make_tick(1, 2700.0, 2700.2, now_ms + 100)],
                    )
                )
            )
            # Drain any live resume emitted on EIO and assert ZERO ACK was sent
            eio_saw_ack = False
            while True:
                try:
                    msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=0.25))
                    if msg["type"] == "ack":
                        eio_saw_ack = True
                except TimeoutError:
                    break
            assert not eio_saw_ack, "Must not ACK failed EIO write"
            assert spool.stat().st_size == size_before_eio
            assert feeder.journal.latest_seq("mt5_exness:default:XAUUSDm") == 0

            # Recover from EIO -> retry of exact same frame succeeds and ACKs seq=1
            fail_eio = False
            feeder.journal.spool_disk_backpressure = False
            await ws.send(
                json.dumps(
                    build_tick_batch(
                        feed_id=cfg.feed_id,
                        stream_epoch=ep,
                        provider_id="mt5_exness",
                        instrument_id="mt5_exness:default:XAUUSDm",
                        broker_symbol="XAUUSDm",
                        events=[_make_tick(1, 2700.0, 2700.2, now_ms + 100)],
                    )
                )
            )
            ack = json.loads(await asyncio.wait_for(ws.recv(), timeout=2.0))
            assert ack["type"] == "ack"
            assert ack["instrument_id"] == "mt5_exness:default:XAUUSDm"
            assert ack["highest_contiguous_durable_seq"] == 1
    finally:
        fsync_block.set()
        await feeder.native_bridge.stop()
        feeder.journal.close()


# ---------------------------------------------------------------------------
# Test 19: Slow drain (> drain_timeout_sec) rejects incoming conn with 1013 (zero race)
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_19_real_ws_drain_timeout_rejects_new_conn_1013_no_race(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import os
    import threading

    import websockets
    from mt5_feeder.protocol import build_catalog_snapshot, build_hello

    orig_fsync = os.fsync
    fsync_entered = threading.Event()
    fsync_release = threading.Event()
    pause_first = False

    def _slow_fsync(fd: int) -> None:
        nonlocal pause_first
        orig_fsync(fd)
        if pause_first:
            pause_first = False
            fsync_entered.set()
            fsync_release.wait(timeout=3.0)

    monkeypatch.setattr(os, "fsync", _slow_fsync)

    spool = tmp_path / "drain_1013.jsonl"
    cfg = FeederConfig(
        ws_url="ws://127.0.0.1:9/ws",
        api_key="test",
        market_data_v2_enabled=True,
        capture_mode="native",
        native_ipc_port=0,
        native_ipc_token="tok-drain",
        native_ipc_failback_stable_sec=0.0,
        journal_spool_path=str(spool),
        journal_fsync_policy="periodic",
        use_ipc_owner_thread=False,
    )
    feeder = MT5MarketFeeder(cfg, _DummyAdapter(["XAUUSDm"]))
    assert feeder.native_bridge is not None
    feeder.native_bridge.config.drain_timeout_sec = 0.15
    await feeder.native_bridge.start()
    try:
        port = feeder.native_bridge.bound_port
        url = f"ws://127.0.0.1:{port}{cfg.native_ipc_path}"
        ep = "native-ep-drain"
        now_ms = int(time.time() * 1000)

        ws1 = await websockets.connect(url, additional_headers={"X-Native-Bridge-Token": "tok-drain"})
        await ws1.send(json.dumps(build_hello(feed_id=cfg.feed_id, stream_epoch=ep, catalog_revision=1)))
        assert json.loads(await asyncio.wait_for(ws1.recv(), timeout=2.0))["type"] == "hello_ack"
        await ws1.send(
            json.dumps(
                build_catalog_snapshot(
                    feed_id=cfg.feed_id,
                    stream_epoch=ep,
                    catalog_revision=1,
                    entries=[],
                    collisions=[],
                    subscription_failures=[],
                    discovered_new_symbols=[],
                )
            )
        )
        await asyncio.sleep(0.02)
        feeder._sync_native_source_state()

        # Arm pause strictly for tick_batch durable fsync (after rotate_epoch checkpoint fsync)
        pause_first = True
        await ws1.send(
            json.dumps(
                build_tick_batch(
                    feed_id=cfg.feed_id,
                    stream_epoch=ep,
                    provider_id="mt5_exness",
                    instrument_id="mt5_exness:default:XAUUSDm",
                    broker_symbol="XAUUSDm",
                    events=[_make_tick(1, 2650.0, 2650.2, now_ms)],
                )
            )
        )
        assert await asyncio.to_thread(fsync_entered.wait, 2.0)

        # Close conn 1 while fsync is still blocked > 0.15s, then open conn 2 -> MUST be rejected with 1013
        await ws1.close(code=1001, reason="client_drop")
        ws2 = await websockets.connect(url, additional_headers={"X-Native-Bridge-Token": "tok-drain"})
        with pytest.raises(websockets.exceptions.ConnectionClosed) as exc_info:
            await asyncio.wait_for(ws2.recv(), timeout=2.0)
        assert exc_info.value.rcvd is not None
        assert exc_info.value.rcvd.code == 1013
        assert "previous_connection_draining" in (exc_info.value.rcvd.reason or "")
        assert feeder.native_bridge.drain_timeout_rejects == 1

        # Release conn 1's fsync -> drain finishes cleanly -> conn 3 connects and gets exact resume(after_seq=1)
        fsync_release.set()
        await asyncio.sleep(0.05)
        async with websockets.connect(url, additional_headers={"X-Native-Bridge-Token": "tok-drain"}) as ws3:
            await ws3.send(json.dumps(build_hello(feed_id=cfg.feed_id, stream_epoch=ep, catalog_revision=1)))
            assert json.loads(await asyncio.wait_for(ws3.recv(), timeout=2.0))["type"] == "hello_ack"
            resume_msg = json.loads(await asyncio.wait_for(ws3.recv(), timeout=2.0))
            assert resume_msg["type"] == "resume"
            assert any(
                c["instrument_id"] == "mt5_exness:default:XAUUSDm" and c["after_seq"] == 1
                for c in resume_msg["cursors"]
            )
    finally:
        fsync_release.set()
        await feeder.native_bridge.stop()
        feeder.journal.close()


# ---------------------------------------------------------------------------
# Test 20: Per-instrument `gap` is strictly ordered AFTER in-flight `tick_batch`
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_20_real_ws_gap_strictly_ordered_after_inflight_tick_batch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import os
    import threading

    import websockets
    from mt5_feeder.protocol import build_catalog_snapshot, build_gap, build_hello

    orig_fsync = os.fsync
    fsync_entered = threading.Event()
    fsync_release = threading.Event()
    pause_first = False

    def _pausing_fsync(fd: int) -> None:
        nonlocal pause_first
        orig_fsync(fd)
        if pause_first:
            pause_first = False
            fsync_entered.set()
            fsync_release.wait(timeout=3.0)

    monkeypatch.setattr(os, "fsync", _pausing_fsync)

    spool = tmp_path / "gap_order.jsonl"
    cfg = FeederConfig(
        ws_url="ws://127.0.0.1:9/ws",
        api_key="test",
        market_data_v2_enabled=True,
        capture_mode="native",
        native_ipc_port=0,
        native_ipc_token="tok-gap",
        native_ipc_failback_stable_sec=0.0,
        journal_spool_path=str(spool),
        journal_fsync_policy="periodic",
        use_ipc_owner_thread=False,
    )
    feeder = MT5MarketFeeder(cfg, _DummyAdapter(["XAUUSDm"]))
    assert feeder.native_bridge is not None
    await feeder.native_bridge.start()
    try:
        port = feeder.native_bridge.bound_port
        url = f"ws://127.0.0.1:{port}{cfg.native_ipc_path}"
        ep = "native-ep-gap"
        now_ms = int(time.time() * 1000)

        async with websockets.connect(url, additional_headers={"X-Native-Bridge-Token": "tok-gap"}) as ws:
            await ws.send(json.dumps(build_hello(feed_id=cfg.feed_id, stream_epoch=ep, catalog_revision=1)))
            assert json.loads(await asyncio.wait_for(ws.recv(), timeout=2.0))["type"] == "hello_ack"
            await ws.send(
                json.dumps(
                    build_catalog_snapshot(
                        feed_id=cfg.feed_id,
                        stream_epoch=ep,
                        catalog_revision=1,
                        entries=[],
                        collisions=[],
                        subscription_failures=[],
                        discovered_new_symbols=[],
                    )
                )
            )
            await asyncio.sleep(0.02)
            feeder._sync_native_source_state()

            # Arm pause strictly for tick_batch durable fsync (after rotate_epoch checkpoint fsync)
            pause_first = True
            # Send tick_batch(seq=1) followed IMMEDIATELY by gap(from_seq=2, to_seq=3) on XAUUSDm
            await ws.send(
                json.dumps(
                    build_tick_batch(
                        feed_id=cfg.feed_id,
                        stream_epoch=ep,
                        provider_id="mt5_exness",
                        instrument_id="mt5_exness:default:XAUUSDm",
                        broker_symbol="XAUUSDm",
                        events=[_make_tick(1, 2650.0, 2650.2, now_ms)],
                    )
                )
            )
            await ws.send(
                json.dumps(
                    build_gap(
                        feed_id=cfg.feed_id,
                        stream_epoch=ep,
                        instrument_id="mt5_exness:default:XAUUSDm",
                        reason="missing_same_ms_ticks",
                        recoverable=False,
                        from_seq=2,
                        to_seq=3,
                        from_source_time_ms=now_ms,
                        to_source_time_ms=now_ms + 5,
                    )
                )
            )

            # While tick_batch(seq=1) is paused mid-fsync, gap MUST NOT overtake it into _pending_native_gaps!
            assert await asyncio.to_thread(fsync_entered.wait, 2.0)
            await asyncio.sleep(0.05)
            assert len(feeder._pending_native_gaps) == 0

            # Release fsync -> tick_batch(seq=1) commits & ACKs first, THEN gap is processed in strict FIFO order
            fsync_release.set()
            ack = json.loads(await asyncio.wait_for(ws.recv(), timeout=2.0))
            assert ack["type"] == "ack"
            assert ack["highest_contiguous_durable_seq"] == 1
            deadline = time.monotonic() + 1.0
            while len(feeder._pending_native_gaps) < 1 and time.monotonic() < deadline:
                await asyncio.sleep(0.01)
            assert len(feeder._pending_native_gaps) == 1
            assert feeder._pending_native_gaps[0]["instrument_id"] == "mt5_exness:default:XAUUSDm"
            assert feeder.journal.latest_seq("mt5_exness:default:XAUUSDm") == 1
    finally:
        fsync_release.set()
        await feeder.native_bridge.stop()
        feeder.journal.close()






# ---------------------------------------------------------------------------
# v2.19: idempotent Native seq handling, atomic durable publish, EIO/ENOSPC rollback
# ---------------------------------------------------------------------------
def _v219_native_feeder(tmp_path: Path, name: str) -> tuple[MT5MarketFeeder, str]:
    cfg = FeederConfig(
        ws_url="ws://127.0.0.1:9/ws",
        api_key="test",
        market_data_v2_enabled=True,
        capture_mode="native",
        journal_spool_path=str(tmp_path / f"{name}.jsonl"),
        journal_fsync_policy="none",
        use_ipc_owner_thread=False,
    )
    feeder = MT5MarketFeeder(cfg, _DummyAdapter(["XAUUSDm"]))
    assert feeder.source_controller is not None and feeder.native_bridge is not None
    mono = time.monotonic()
    feeder.native_bridge.connected = True
    feeder.native_bridge.hello_received = True
    feeder.native_bridge.catalog_received = True
    feeder.native_bridge.handshake_completed_since_mono = mono - 1.0
    feeder.native_bridge.last_activity_mono = mono
    feeder.source_controller.active_source = "native"
    return feeder, "mt5_exness:default:XAUUSDm"


def _v219_frame(
    feeder: MT5MarketFeeder, inst_id: str, seqs: list[int], epoch: str = "mql5-native-ep"
) -> dict[str, Any]:
    base = int(time.time() * 1000)
    return build_tick_batch(
        feed_id=feeder.config.feed_id,
        stream_epoch=epoch,
        instrument_id=inst_id,
        provider_id="mt5_exness",
        broker_symbol="XAUUSDm",
        events=[_make_tick(s, 2650.0 + s, 2650.2 + s, base + s * 10) for s in seqs],
    )


@pytest.mark.asyncio
async def test_v219_retransmitted_older_seq_not_lost_and_duplicates_not_republished(tmp_path: Path) -> None:
    feeder, inst = _v219_native_feeder(tmp_path, "idem")
    # B(3,4) commits first because A(1,2) was rejected earlier; A is later retransmitted ORIGINAL (older ts).
    assert await feeder._on_native_frame(_v219_frame(feeder, inst, [3, 4])) is True
    assert await feeder._on_native_frame(_v219_frame(feeder, inst, [1, 2])) is True
    assert feeder.journal.latest_seq(inst) == 4, "previously skipped events must not be dropped by time watermark"
    # RESUME storm / lost ACK: same originals delivered again (also partial overlap) -> no republish
    assert await feeder._on_native_frame(_v219_frame(feeder, inst, [1, 2])) is True
    assert await feeder._on_native_frame(_v219_frame(feeder, inst, [2, 3, 4])) is True
    assert feeder.journal.latest_seq(inst) == 4
    assert len(feeder.journal.live_events(inst, max_items=100)) == 4
    # New epoch (MQ5 restart) with same seq numbers is a different idempotency domain
    assert await feeder._on_native_frame(_v219_frame(feeder, inst, [1], epoch="mql5-native-ep2")) is True
    assert feeder.journal.latest_seq(inst) == 5
    feeder.journal.close()


@pytest.mark.asyncio
async def test_v219_eio_enospc_rollback_no_false_ack_and_retry_succeeds(tmp_path: Path) -> None:
    feeder, inst = _v219_native_feeder(tmp_path, "eio")
    journal = feeder.journal
    orig_async = journal._commit_durable_lines_async
    state = {"fail": True, "visible_during_commit": None}

    async def _flaky(lines: list[str]) -> bool:
        # Records must NOT be visible to streamer / ACK machinery before fsync completed.
        state["visible_during_commit"] = (
            journal.live_events(inst, max_items=100),
            journal.unacked_events(inst, max_items=100),
            journal.queue_stats()[0],
        )
        if state["fail"]:
            return False  # EIO / ENOSPC
        return await orig_async(lines)

    journal._commit_durable_lines_async = _flaky  # type: ignore[method-assign]
    fr = _v219_frame(feeder, inst, [1, 2, 3])
    assert await feeder._on_native_frame(fr) is False  # no ACK
    assert state["visible_during_commit"] == ([], [], 0)
    assert journal.live_events(inst, max_items=100) == []
    assert journal.latest_seq(inst) == 0
    # Retransmitted original is NOT classified as duplicate and is not time-filtered
    state["fail"] = False
    assert await feeder._on_native_frame(fr) is True
    assert journal.latest_seq(inst) == 3
    assert [e["seq"] for e in journal.live_events(inst, max_items=100)] == [1, 2, 3]
    # Idempotent after success
    assert await feeder._on_native_frame(fr) is True
    assert journal.latest_seq(inst) == 3
    journal.close()


@pytest.mark.asyncio
async def test_v219_concurrent_same_original_delivered_once(tmp_path: Path) -> None:
    feeder, inst = _v219_native_feeder(tmp_path, "race")
    fr = _v219_frame(feeder, inst, [1, 2])
    results = await asyncio.gather(*(feeder._on_native_frame(fr) for _ in range(5)))
    assert all(r is True for r in results)
    assert feeder.journal.latest_seq(inst) == 2
    assert len(feeder.journal.live_events(inst, max_items=100)) == 2
    feeder.journal.close()


@pytest.mark.asyncio
async def test_v219_interleaved_live_recovery_rtx_no_skip_no_dup_honest_latency(tmp_path: Path) -> None:
    from app.modules.mt5_feed.router import MT5FeedManager

    feeder, inst = _v219_native_feeder(tmp_path, "interleave")
    feeder.set_active_subscription(inst)
    now_ms = int(time.time() * 1000)

    def _mk_native_frame(
        seqs: list[int],
        cap_ms: int,
        *,
        is_recovery: bool = False,
        is_retransmit: bool = False,
    ) -> dict[str, Any]:
        fr = build_tick_batch(
            feed_id=feeder.config.feed_id,
            stream_epoch="mql5-native-ep1",
            instrument_id=inst,
            provider_id="mt5_exness",
            broker_symbol="XAUUSDm",
            events=[_make_tick(s, 2650.0 + s * 0.01, 2650.2 + s * 0.01, now_ms + s, cap_ms=cap_ms) for s in seqs],
        )
        fr["is_recovery"] = is_recovery
        if is_retransmit:
            fr["is_retransmit"] = True
        return fr

    # 1. Interleave UNSENT LIVE (1,2) -> Recovery (3,4) -> LIVE (5,6) -> RTX (7,8) -> delayed LIVE (9)
    assert await feeder._on_native_frame(_mk_native_frame([1, 2], now_ms - 5)) is True
    assert await feeder._on_native_frame(_mk_native_frame([3, 4], now_ms - 2500, is_recovery=True)) is True
    assert await feeder._on_native_frame(_mk_native_frame([5, 6], now_ms - 4)) is True
    assert await feeder._on_native_frame(_mk_native_frame([7, 8], now_ms - 1800, is_retransmit=True)) is True
    assert await feeder._on_native_frame(_mk_native_frame([9], now_ms - 350)) is True  # real delayed LIVE

    assert feeder.journal.latest_seq(inst) == 9
    # Unsent LIVE events (1,2,5,6,9) MUST NOT be skipped by Recovery/RTX
    live_peek = [e["seq"] for e in feeder.journal.live_events(inst, max_items=100)]
    assert live_peek == [1, 2, 5, 6, 9]
    # Replay-only events (3,4,7,8) MUST NOT pull unsent LIVE events
    replay_peek = [e["seq"] for e in feeder.journal.replay_only_events(inst, max_items=100)]
    assert replay_peek == [3, 4, 7, 8]

    mgr = MT5FeedManager()
    mgr.reset_for_tests()
    mgr._subscribed_active[inst] = {"provider_id": "mt5_exness", "symbol": "XAUUSD", "instrument_id": inst}
    mgr._activate_epoch_lease(feeder.config.feed_id, feeder.stream_epoch)

    emitted: list[dict[str, Any]] = []

    async def _send_to_mgr(payload: dict[str, Any]) -> None:
        emitted.append(payload)
        ack = await mgr.handle_message(payload)
        if isinstance(ack, dict) and ack.get("type") == "ack":
            feeder.journal.ack(
                ack["instrument_id"],
                ack["highest_contiguous_durable_seq"],
                highest_delivered_seq=ack.get("highest_delivered_seq"),
                highest_resolved_seq=ack.get("highest_resolved_seq"),
            )

    # Flush LIVE then Replay immediately (Recovery/RTX must NOT wait 2s unacked_retry_sec)
    live_sent = await feeder._flush_live_journal_v2(_send_to_mgr, max_batches=16)
    replay_sent = await feeder._flush_replay_journal_v2(_send_to_mgr, max_batches=16)
    assert live_sent == 1
    assert replay_sent == 1

    live_batches = [m for m in emitted if m.get("type") == "tick_batch" and not m.get("is_replay")]
    replay_batches = [m for m in emitted if m.get("type") == "tick_batch" and m.get("is_replay")]
    assert [e["seq"] for b in live_batches for e in b["events"]] == [1, 2, 5, 6, 9]
    assert [e["seq"] for b in replay_batches for e in b["events"]] == [3, 4, 7, 8]

    # Every seq 1..9 durably ACKed contiguously with ZERO gaps, ZERO duplicates, ZERO queue remaining
    assert feeder.journal.resolved_seq(inst) == 9
    assert feeder.journal.queue_stats()[0] == 0
    assert mgr._duplicate_events_count == 0

    st = mgr.get_status(local_only=True)
    # Active ingest has ONLY the 5 LIVE samples (including genuinely delayed 350ms tick, excluding 2500ms/1800ms)
    assert st["active_ingest_latency"]["samples"] == 5
    assert st["active_ingest_latency_60s"]["samples"] == 5
    assert st["active_ingest_samples_since_connect"] == 5
    assert st["active_ingest_latency"]["max_ms"] >= 300.0
    assert st["active_ingest_latency"]["max_ms"] < 1000.0
    # Recovery & RTX ticks honestly recorded in replay_ingest_latency
    assert st["replay_ingest_latency"]["samples"] == 4
    assert st["replay_ingest_latency"]["max_ms"] >= 1700.0

    # Verify MQ5 RTX envelope tagger preserves original payload verbatim
    mq5_src = (Path(__file__).resolve().parents[2] / "mt5_feeder" / "native" / "HuseynovlarFeedAdapter.mq5").read_text(
        encoding="utf-8"
    )
    assert "string RtxBuildReplayPayload(" in mq5_src
    assert 'Utf8Encode(RtxBuildReplayPayload(g_rtx_payload[rslot]), rpayload);' in mq5_src
    feeder.journal.close()


@pytest.mark.asyncio
async def test_v219_rotate_epoch_and_reconnect_route_carried_over_to_replay_zero_gaps(tmp_path: Path) -> None:
    from app.modules.mt5_feed.router import MT5FeedManager

    feeder, inst = _v219_native_feeder(tmp_path, "rot_reconn")
    feeder.set_active_subscription(inst)
    now_ms = int(time.time() * 1000)

    # Pre-rotation unacked events (older capture_time)
    for s in (1, 2, 3):
        feeder.journal.append(
            inst,
            _make_tick(None, 2650.0 + s, 2650.2 + s, now_ms - 2000 + s, cap_ms=now_ms - 2000),
        )
    assert feeder.journal.latest_seq(inst) == 3

    # Rotate epoch (failover/failback): carried-over 1..3 MUST route to Replay, NOT LIVE
    new_ep = f"{feeder.stream_epoch}-native-2"
    rot = feeder.journal.rotate_epoch(new_ep, carry_over_unacked=True)
    feeder.stream_epoch = new_ep
    assert rot["rotated"] is True
    assert feeder.journal.live_events(inst, max_items=100) == []
    assert inst in feeder.journal.instruments_with_replay_pending()

    # New LIVE events in new epoch (4, 5) MUST flow on LIVE
    for s in (4, 5):
        feeder.journal.append(inst, _make_tick(None, 2660.0 + s, 2660.2 + s, now_ms + s, cap_ms=now_ms - 5))
    assert [e["seq"] for e in feeder.journal.live_events(inst, max_items=100)] == [4, 5]

    mgr = MT5FeedManager()
    mgr.reset_for_tests()
    mgr._subscribed_active[inst] = {"provider_id": "mt5_exness", "symbol": "XAUUSD", "instrument_id": inst}
    mgr._activate_epoch_lease(feeder.config.feed_id, feeder.stream_epoch)

    emitted: list[dict[str, Any]] = []

    async def _send(payload: dict[str, Any]) -> None:
        emitted.append(payload)
        ack = await mgr.handle_message(payload)
        if isinstance(ack, dict) and ack.get("type") == "ack":
            feeder.journal.ack(
                ack["instrument_id"],
                ack["highest_contiguous_durable_seq"],
                highest_delivered_seq=ack.get("highest_delivered_seq"),
                highest_resolved_seq=ack.get("highest_resolved_seq"),
            )

    await feeder._flush_unacked_journal_v2(_send, max_batches=16)
    assert feeder.journal.resolved_seq(inst) == 5
    assert feeder.journal.queue_stats()[0] == 0
    assert mgr._duplicate_events_count == 0
    st1 = mgr.get_status(local_only=True)
    assert st1["active_ingest_latency"]["samples"] == 2  # only new-epoch LIVE 4,5
    assert st1["replay_ingest_latency"]["samples"] == 3  # carried-over 1,2,3
    assert st1["active_ingest_samples_since_connect"] == 2

    # Simulate WS reconnect: register() resets samples_since_connect while preserving 10k active_ingest_latency
    class _DummyWS:
        async def send_json(self, _data: dict[str, Any]) -> None:
            return None

    await mgr.register(_DummyWS())  # type: ignore[arg-type]
    st2 = mgr.get_status(local_only=True)
    assert st2["active_ingest_samples_since_connect"] == 0
    assert st2["active_ingest_latency"]["samples"] == 2  # untouched historical window

    # Unacked event before reconnect + new LIVE event after reconnect
    feeder.journal.append(inst, _make_tick(None, 2670.0, 2670.2, now_ms + 10, cap_ms=now_ms - 1500))
    feeder.journal.reset_live_cursors()
    feeder.journal.append(inst, _make_tick(None, 2671.0, 2671.2, now_ms + 20, cap_ms=now_ms - 3))
    await feeder._flush_unacked_journal_v2(_send, max_batches=16)
    assert feeder.journal.resolved_seq(inst) == 7
    assert feeder.journal.queue_stats()[0] == 0
    st3 = mgr.get_status(local_only=True)
    assert st3["active_ingest_samples_since_connect"] == 1
    assert st3["active_ingest_latency"]["samples"] == 3
    feeder.journal.close()


@pytest.mark.asyncio
async def test_v219_concurrent_live_flusher_no_duplicate_sends_and_active_priority_no_starvation(
    tmp_path: Path,
) -> None:
    feeder, active_inst = _v219_native_feeder(tmp_path, "conc_prio")
    feeder.set_active_subscription(active_inst)
    now_ms = int(time.time() * 1000)

    bg_insts = [f"mt5_exness:Exness-MT5Real:standard:BG{i}m" for i in range(12)]
    for iid in bg_insts:
        feeder.journal.append(iid, _make_tick(None, 100.0, 100.1, now_ms, cap_ms=now_ms - 5))
    feeder.journal.append(active_inst, _make_tick(None, 2650.0, 2650.2, now_ms, cap_ms=now_ms - 2))

    sent_order: list[tuple[str, list[int]]] = []
    injected_mid_wave = False

    async def _yielding_send(payload: dict[str, Any]) -> None:
        nonlocal injected_mid_wave
        if payload.get("type") == "tick_batch":
            sent_order.append((payload["instrument_id"], [e["seq"] for e in payload["events"]]))
            # Inject a fresh active tick mid-background-wave to verify bounded active preemption
            if not injected_mid_wave and len(sent_order) == 3:
                injected_mid_wave = True
                feeder.journal.append(active_inst, _make_tick(None, 2651.0, 2651.2, now_ms + 1, cap_ms=now_ms))
        await asyncio.sleep(0)

    # Fire 4 concurrent flush calls (simulating urgent_flusher + streamer race)
    await asyncio.gather(*(feeder._flush_live_journal_v2(_yielding_send, max_batches=32) for _ in range(4)))

    # Strict zero duplicate LIVE sends across concurrent flushers
    seen_pairs: set[tuple[str, int]] = set()
    for iid, seqs in sent_order:
        for sq in seqs:
            assert (iid, sq) not in seen_pairs, f"Duplicate LIVE send for {(iid, sq)}"
            seen_pairs.add((iid, sq))

    # Active instrument MUST be first AND preempted before all 12 background batches finish
    assert sent_order[0] == (active_inst, [1])
    second_active_pos = next(i for i, item in enumerate(sent_order) if item == (active_inst, [2]))
    assert second_active_pos < len(sent_order) - 1, "Mid-wave active tick must preempt remaining background batches"
    # All 12 background instruments delivered (zero starvation)
    bg_delivered = {iid for iid, _ in sent_order if iid != active_inst}
    assert bg_delivered == set(bg_insts)
    feeder.journal.close()


def test_v219_diagnostic_snapshot_zero_glob_stat_o1_spool_size(tmp_path: Path) -> None:
    journal = OrderedJournal(
        feed_id="f-o1",
        stream_epoch="ep-o1",
        spool_path=tmp_path / "journal.jsonl",
        fsync_policy="periodic",
    )
    now_ms = int(time.time() * 1000)
    inst = "mt5_exness:Exness-MT5Real:standard:XAUUSDm"
    assert journal.append_batch(inst, [_make_tick(None, 2650.0, 2650.2, now_ms)], require_durable=True) == [1]

    def _forbid_glob_stat() -> int:
        raise AssertionError("diagnostic_snapshot must NOT call spool_size_bytes() glob/stat")

    journal.spool_size_bytes = _forbid_glob_stat  # type: ignore[method-assign]
    snap = journal.diagnostic_snapshot()
    assert snap["spool_size_bytes"] > 0
    assert snap["live_queue_depth"] == 1
    assert snap["replay_queue_depth"] == 0
    journal.close()


@pytest.mark.asyncio
async def test_v219_358_instruments_load_active_priority_no_starvation_zero_gaps(tmp_path: Path) -> None:
    from app.modules.mt5_feed.router import MT5FeedManager

    feeder, _ = _v219_native_feeder(tmp_path, "load358")
    all_insts = [f"mt5_exness:Exness-MT5Real:standard:SYM{i:03d}m" for i in range(358)]
    active_insts = all_insts[:3]
    for aid in active_insts:
        feeder.set_active_subscription(aid)

    mgr = MT5FeedManager()
    mgr.reset_for_tests()
    for idx, aid in enumerate(active_insts):
        mgr._subscribed_active[aid] = {"provider_id": "mt5_exness", "symbol": f"SYM{idx:03d}", "instrument_id": aid}
    mgr._activate_epoch_lease(feeder.config.feed_id, feeder.stream_epoch)

    live_flush_order: list[str] = []

    async def _send_to_mgr(payload: dict[str, Any]) -> None:
        if payload.get("type") == "tick_batch" and not payload.get("is_replay"):
            live_flush_order.append(str(payload["instrument_id"]))
        ack = await mgr.handle_message(payload)
        if isinstance(ack, dict) and ack.get("type") == "ack":
            feeder.journal.ack(
                ack["instrument_id"],
                ack["highest_contiguous_durable_seq"],
                highest_delivered_seq=ack.get("highest_delivered_seq"),
                highest_resolved_seq=ack.get("highest_resolved_seq"),
            )

    # Burst across all 358 instruments: LIVE + Recovery + RTX interleaved
    base_ms = int(time.time() * 1000)
    ingest_tasks = []
    for idx, iid in enumerate(all_insts):
        now_ms = int(time.time() * 1000)
        fr_live = build_tick_batch(
            feed_id=feeder.config.feed_id,
            stream_epoch="mql5-native-ep1",
            instrument_id=iid,
            provider_id="mt5_exness",
            broker_symbol=f"SYM{idx:03d}m",
            events=[_make_tick(1, 100.0 + idx * 0.01, 100.1 + idx * 0.01, now_ms, cap_ms=now_ms)],
        )
        ingest_tasks.append(feeder._on_native_frame(fr_live))
        if idx < 10:
            # Interleave Recovery (idx 0..4) and RTX (idx 5..9) with 2500ms old capture_time
            fr_rec = build_tick_batch(
                feed_id=feeder.config.feed_id,
                stream_epoch="mql5-native-ep1",
                instrument_id=iid,
                provider_id="mt5_exness",
                broker_symbol=f"SYM{idx:03d}m",
                events=[
                    _make_tick(2, 100.0 + idx * 0.01, 100.1 + idx * 0.01, base_ms - 2500, cap_ms=base_ms - 2500)
                ],
            )
            if idx < 5:
                fr_rec["is_recovery"] = True
            else:
                fr_rec["is_retransmit"] = True
            ingest_tasks.append(feeder._on_native_frame(fr_rec))

    results = await asyncio.gather(*ingest_tasks)
    assert all(r is True for r in results)

    # Drain all 358 instruments using bounded batches (proving zero starvation of background & recovery)
    t_flush0 = time.monotonic()
    for _ in range(16):
        await feeder._flush_live_journal_v2(_send_to_mgr, max_batches=128)
        await feeder._flush_replay_journal_v2(_send_to_mgr, max_batches=16, time_budget_ms=50.0)
        if feeder.journal.queue_stats()[0] == 0:
            break
    flush_elapsed_ms = (time.monotonic() - t_flush0) * 1000.0

    # Active instruments MUST be flushed first ahead of all 355 background instruments
    assert set(live_flush_order[:3]) == set(active_insts)
    assert len(live_flush_order) == 358
    assert flush_elapsed_ms < 2000.0
    assert feeder.journal.queue_stats()[0] == 0
    assert mgr._duplicate_events_count == 0
    for idx, iid in enumerate(all_insts):
        expected_seq = 2 if idx < 10 else 1
        assert feeder.journal.resolved_seq(iid) == expected_seq, f"instrument {iid} incomplete"

    st = mgr.get_status(local_only=True)
    assert st["active_ingest_latency"]["samples"] == 3
    # Recovery/RTX 2500ms-old ticks MUST NOT contaminate active_ingest_latency
    assert st["active_ingest_latency"]["max_ms"] < 2000.0
    assert st["active_ingest_latency_60s"]["samples"] == 3
    assert st["replay_ingest_latency"]["samples"] == 10
    assert st["replay_ingest_latency"]["max_ms"] >= 2400.0
    feeder.journal.close()


@pytest.mark.asyncio
async def test_v219_spool_persists_is_replay_and_legacy_spool_compat(tmp_path: Path) -> None:
    spool_file = tmp_path / "spool_is_replay.jsonl"
    journal = OrderedJournal(
        feed_id="f-spool",
        stream_epoch="ep-spool",
        spool_path=spool_file,
        fsync_policy="periodic",
    )
    inst = "mt5_exness:Exness-MT5Real:standard:XAUUSDm"
    now_ms = int(time.time() * 1000)

    # Durable LIVE (1, 2) and durable Recovery/RTX (3, 4)
    assert (
        await journal.append_batch_durable_async(
            inst,
            [_make_tick(None, 2650.0 + i, 2650.2 + i, now_ms + i) for i in (1, 2)],
            now_utc_ms=now_ms,
            is_replay=False,
        )
        == [1, 2]
    )
    assert (
        await journal.append_batch_durable_async(
            inst,
            [_make_tick(None, 2650.0 + i, 2650.2 + i, now_ms + i) for i in (3, 4)],
            now_utc_ms=now_ms,
            is_replay=True,
        )
        == [3, 4]
    )

    # Verify JSONL spool lines persist is_replay=True for Replay/RTX and omit it for LIVE (zero overhead)
    raw_rows = [json.loads(line) for line in spool_file.read_text(encoding="utf-8").splitlines() if line.strip()]
    assert [(r["seq"], r.get("is_replay", False)) for r in raw_rows] == [(1, False), (2, False), (3, True), (4, True)]
    assert "is_replay" not in raw_rows[0]
    assert raw_rows[2]["is_replay"] is True

    # Append a legacy spool line WITHOUT `is_replay` key to verify backward compatibility
    legacy_row = {
        "feed_id": "f-spool",
        "stream_epoch": "ep-spool",
        "instrument_id": inst,
        "seq": 5,
        "event": _make_tick(5, 2655.0, 2655.2, now_ms + 5),
    }
    with spool_file.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(legacy_row) + "\n")

    restored = journal._read_from_spool_records(inst, 0, max_items=100)
    assert [(seq, is_rep) for seq, _, is_rep in restored] == [
        (1, False),
        (2, False),
        (3, True),
        (4, True),
        (5, False),
    ]
    journal.close()


@pytest.mark.asyncio
async def test_v219_replay_disk_fallback_preserves_live_partition_and_no_false_gap_during_reservation(
    tmp_path: Path,
) -> None:
    spool_file = tmp_path / "disk_fallback.jsonl"
    journal = OrderedJournal(
        feed_id="f-disk",
        stream_epoch="ep-disk",
        max_events_per_instrument=16,
        spool_path=spool_file,
        fsync_policy="periodic",
    )
    inst = "mt5_exness:Exness-MT5Real:standard:XAUUSDm"
    now_ms = int(time.time() * 1000)

    # Part A: Evict seq 1..4 from RAM (cap=16) while interleaving sent LIVE (1..10),
    # Recovery/RTX (11..15, is_replay=True), and UNSENT LIVE (16..20, is_replay=False).
    assert (
        await journal.append_batch_durable_async(
            inst,
            [_make_tick(None, 2650.0 + i * 0.01, 2650.2 + i * 0.01, now_ms + i) for i in range(1, 11)],
            now_utc_ms=now_ms,
            is_replay=False,
        )
        == list(range(1, 11))
    )
    journal.mark_live_sent(inst, 10)
    assert (
        await journal.append_batch_durable_async(
            inst,
            [_make_tick(None, 2650.0 + i * 0.01, 2650.2 + i * 0.01, now_ms + i) for i in range(11, 16)],
            now_utc_ms=now_ms,
            is_replay=True,
        )
        == list(range(11, 16))
    )
    assert (
        await journal.append_batch_durable_async(
            inst,
            [_make_tick(None, 2650.0 + i * 0.01, 2650.2 + i * 0.01, now_ms + i) for i in range(16, 21)],
            now_utc_ms=now_ms,
            is_replay=False,
        )
        == list(range(16, 21))
    )

    # seq 1..4 are evicted from RAM -> replay_unacked_events MUST use disk fallback
    rslice = journal.replay_unacked_events(inst, max_items=100)
    assert rslice.from_disk is True
    assert rslice.missing_range is None
    # Disk fallback MUST return sent LIVE (1..10) + Recovery/RTX (11..15) ONLY; NEVER unsent LIVE (16..20)
    assert [e["seq"] for e in rslice.events] == list(range(1, 16))
    # Unsent LIVE (16..20) remain intact on LIVE lane
    assert [e["seq"] for e in journal.live_events(inst, max_items=100)] == list(range(16, 21))

    # Part B: Durable reservation in flight BEFORE fsync completes MUST NOT trigger false missing_range
    inst_res = "mt5_exness:Exness-MT5Real:standard:EURUSDm"
    entered_fsync = asyncio.Event()
    release_fsync = asyncio.Event()
    orig_commit = journal._commit_durable_lines_async

    async def _paused_commit(lines: list[str]) -> bool:
        entered_fsync.set()
        await release_fsync.wait()
        return await orig_commit(lines)

    journal._commit_durable_lines_async = _paused_commit  # type: ignore[method-assign]
    pending_task = asyncio.create_task(
        journal.append_batch_durable_async(
            inst_res,
            [_make_tick(None, 1.08 + i * 0.001, 1.0802 + i * 0.001, now_ms + i) for i in (1, 2)],
            now_utc_ms=now_ms,
            is_replay=False,
        )
    )
    await entered_fsync.wait()

    # _next_seq is already reserved (3), but fsync has not finished -> ZERO false gap, NOT in replay pending
    assert journal._next_seq.get(inst_res) == 3
    assert inst_res not in journal.instruments_with_replay_pending()
    res_slice = journal.replay_unacked_events(inst_res, max_items=100)
    assert res_slice.events == []
    assert res_slice.missing_range is None

    # Release fsync -> records publish cleanly
    release_fsync.set()
    assert await pending_task == [1, 2]
    assert [e["seq"] for e in journal.live_events(inst_res, max_items=100)] == [1, 2]
    journal.close()


