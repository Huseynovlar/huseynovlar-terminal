"""Market Data V2.11 Ultra Low Latency — Unit, Integration, Stress & Fault-Injection Suite.

Covers:
1. MQ5 v2.11 static/structural invariants (Round Robin snapshot, adaptive cycle deadline,
   HOT/WARM/COLD/IDLE EWMA scheduler, rec_scan_floor_msc separation, no unconfirmed
   committed cursor advance on ambiguous_overlap, >256 same-ms FNV-1a hash, Fast Quote Lane OFF).
2. Python V2 AdaptiveSymbolScheduler fairness & zero-starvation stress test up to 1,000 instruments.
3. Vectorized NumPy extract_raw_ticks_fast accuracy & throughput.
4. OrderedJournal append_batch durability, ACK semantics, eviction & replay.
5. ShadowParityReporter & shadow_harness v2.11: per-symbol closed intervals, pending vs missing/extra,
   same-ms > 256 multiplicity, paired latency delta, live vs recovery separation, negative clock skew,
   MT5 CopyTicksRange ground-truth reference comparator, BoundedShadowLogger secret redaction.
6. ActiveSourceController readiness gate (unresolved gaps + anti-flapping hysteresis) & zero double-pub.
7. Launcher lock non-inheritance (close_fds=True / O_CLOEXEC Wine compatibility).
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import numpy as np
import pytest
from mt5_feeder.capture import AdaptiveSymbolScheduler, TickCursorEngine, extract_raw_ticks_fast
from mt5_feeder.journal import OrderedJournal
from mt5_feeder.launcher import acquire_launcher_lock, release_launcher_lock
from mt5_feeder.native.shadow_harness import (
    BoundedShadowLogger,
    compare_against_mt5_reference,
    compare_shadow_streams,
)
from mt5_feeder.native_bridge import ActiveSourceController
from mt5_feeder.protocol import build_tick_batch, normalize_raw_tick
from mt5_feeder.shadow_report import ShadowParityReporter
from mt5_feeder.symbols import make_instrument_id

MQ5_PATH = Path(__file__).resolve().parents[2] / "mt5_feeder" / "native" / "HuseynovlarFeedAdapter.mq5"


# ---------------------------------------------------------------------------
# 1. MQ5 v2.11 Structural & Defect-Fix Verification
# ---------------------------------------------------------------------------


def test_mq5_v211_structural_fixes_and_safety_invariants() -> None:
    src = MQ5_PATH.read_text(encoding="utf-8")

    # Version & read-only / zero-DLL invariants
    assert '#property version   "2.19"' in src
    assert "#property strict" in src
    assert "#import" not in src
    assert "OrderSend" not in src
    # v2.12 fixes: monotonic NowUtcMs calibration, false-positive ambiguous_overlap guard, safe diagnostics
    assert "s_tight_locked" in src
    assert "bool base_in_window = (from_msc <= base_time_msc);" in src
    assert "bool base_aged_out" in src
    assert "token_loaded=%s" in src
    # v2.13/v2.14 fixes: OnTick bounded non-blocking flush (<=300us, SocketIsWritable), 5ms pinned_active,
    # Pinned Active Fast-Lane before Recovery, and zero undefined CaptureMetrics fields
    assert "#define PINNED_ACTIVE_POLL_INTERVAL_MS 5" in src
    assert "#define ONTICK_FLUSH_BUDGET_US    300" in src
    assert "#define ONTICK_FLUSH_MAX_FRAMES   2" in src
    assert "HuseynovlarFeedAdapter v2.19 OnInit:" in src
    assert "HuseynovlarFeedAdapter v2.19 OnDeinit:" in src
    assert "g_metrics.frames_transmitted" in src
    assert "g_metrics.frames_dropped_overflow" in src
    assert "g_metrics.frames_sent" not in src
    assert "g_metrics.frames_dropped," not in src

    # Automated struct CaptureMetrics validator: EVERY g_metrics.<field> reference MUST be declared!
    metrics_struct_m = re.search(r"struct CaptureMetrics\s*\{(.*?)\};", src, re.DOTALL)
    assert metrics_struct_m is not None
    declared_fields = set(
        re.findall(r"\b(?:ulong|long|int|double|bool)\s+([a-zA-Z0-9_]+)\s*;", metrics_struct_m.group(1))
    )
    referenced_fields = set(re.findall(r"\bg_metrics\.([a-zA-Z0-9_]+)\b", src))
    undefined_fields = referenced_fields - declared_fields
    assert not undefined_fields, f"Undefined CaptureMetrics fields referenced in MQ5: {undefined_fields}"

    ontick_match = re.search(r"void OnTick\(\)\s*\{.*?\n\}", src, re.DOTALL)
    assert ontick_match is not None
    ontick_body = ontick_match.group(0)
    assert "SocketIsWritable(g_socket)" in ontick_body
    assert "DrainTransportBounded(ONTICK_FLUSH_BUDGET_US, ONTICK_FLUSH_MAX_FRAMES)" in ontick_body

    # v2.14: RunPinnedActiveFastLane MUST execute BEFORE RunRecoveryBounded in OnTimer()
    ontimer_match = re.search(r"void OnTimer\(\)\s*\{.*?\n\}", src, re.DOTALL)
    assert ontimer_match is not None
    ontimer_body = ontimer_match.group(0)
    pos_pinned = ontimer_body.find("RunPinnedActiveFastLane(")
    pos_rec = ontimer_body.find("RunRecoveryBounded(")
    assert pos_pinned > 0 and pos_rec > 0 and pos_pinned < pos_rec

    # v2.14: WsPollReadFrames guards transient Wine SocketRead err 0/5273 against spurious disconnects
    wsread_match = re.search(r"void WsPollReadFrames\(\)\s*\{.*?\n\}", src, re.DOTALL)
    assert wsread_match is not None
    assert "if(err == 0 || err == 5273)" in wsread_match.group(0)

    # Snapshot Round Robin (no quadratic skip bug mutating rr_index inside + step loop)
    assert "int rr_start  = g_recovery_rr_index % g_symbol_count;" in src
    assert "int dl_start = g_deadline_rr_index % g_symbol_count;" in src
    assert "int hot_start = g_active_rr_index % g_symbol_count;" in src
    assert "int warm_start = g_warm_rr_index % g_symbol_count;" in src
    assert "int cat_start = g_catalog_rr_index % g_symbol_count;" in src
    assert not re.search(r"\(g_(?:active|deadline|recovery)_rr_index\s*\+\s*step\)", src)

    # Unified adaptive cycle deadline in OnTimer
    assert "input int    InpCycleBudgetUs" in src
    assert "ulong cycle_deadline_us = now_us + eff_cycle_us;" in src
    assert "RunRecoveryBounded(work_deadline_us);" in src
    assert "RunFairCaptureInterleaved(now_tick_ms, now_utc_ms, work_deadline_us);" in src

    # Adaptive HOT/WARM/COLD/IDLE EWMA deadline scheduler (no MAX_ACTIVE_PER_TICK=24 cap)
    assert "enum ENUM_SYMBOL_CLASS" in src
    assert "SYM_CLASS_HOT" in src and "SYM_CLASS_WARM" in src and "SYM_CLASS_COLD" in src and "SYM_CLASS_IDLE" in src
    assert "activity_ewma" in src and "next_due_ms" in src
    assert "#define MAX_ACTIVE_PER_TICK" not in src

    # Separated rec_scan_floor_msc vs rec_cursor_time_msc
    assert "long           rec_scan_floor_msc;" in src
    assert "g_cursors[idx].rec_scan_floor_msc = to_msc;" in src
    assert "g_cursors[idx].rec_cursor_time_msc = to_msc;" not in src

    # Same-ms > 64 / > 256 FNV-1a rolling hash & no committed cursor advance on ambiguous_overlap
    assert "#define MAX_SAME_MS_SIGS          256" in src
    assert "ulong BuildTickSigHash(const MqlTick &t)" in src
    assert "committed_ms_hash" in src and "rec_cursor_ms_hash" in src

    # Additive Fast Quote Lane strictly OFF by default
    assert "input bool   InpEnableFastQuoteLane     = false;" in src

    # Zero hot-loop tick array allocation & dirty-only checkpointing
    assert "MqlTick        g_scratch_ticks[];" in src
    assert "bool           g_checkpoint_dirty    = false;" in src


# ---------------------------------------------------------------------------
# 2. Python V2 Adaptive Scheduler Stress Test (1,000 Instruments, Zero Starvation)
# ---------------------------------------------------------------------------


def test_python_v2_adaptive_scheduler_1000_instruments_zero_starvation() -> None:
    sched = AdaptiveSymbolScheduler(
        hot_interval_ms=25.0,
        warm_interval_ms=90.0,
        cold_interval_ms=250.0,
        idle_interval_ms=600.0,
        max_poll_age_ms=750.0,
        max_batch_per_cycle=80,
    )
    instruments = [f"mt5_exness:default:standard:SYM{i:04d}" for i in range(1000)]
    hot_set = set(instruments[:50])

    # Simulate 200 cycles at 15ms cadence (3.0 seconds total)
    now = 100.0
    poll_counts: dict[str, int] = dict.fromkeys(instruments, 0)
    for _ in range(200):
        due = sched.select_due(instruments, now_mono=now)
        for iid in due:
            ticks = 3 if iid in hot_set else 0
            sched.record_poll(iid, ticks, now_mono=now)
            poll_counts[iid] += 1
        now += 0.015

    # Every single one of the 1,000 instruments must be visited with ZERO starvation
    assert min(poll_counts.values()) >= 2
    assert sched.starvation_count == 0
    # HOT instruments must be polled dramatically more often than IDLE instruments
    avg_hot = sum(poll_counts[s] for s in hot_set) / len(hot_set)
    avg_idle = sum(poll_counts[s] for s in instruments[200:]) / 800.0
    assert avg_hot > avg_idle * 3.0
    stats = sched.stats()
    assert stats["hot_symbols"] == 50
    assert stats["starvation_count"] == 0


# ---------------------------------------------------------------------------
# 3. Vectorized NumPy Tick Extraction
# ---------------------------------------------------------------------------


def test_vectorized_numpy_extract_raw_ticks_fast() -> None:
    tick_dtype = np.dtype(
        [
            ("time", np.int64),
            ("bid", np.float64),
            ("ask", np.float64),
            ("last", np.float64),
            ("volume", np.uint64),
            ("time_msc", np.int64),
            ("flags", np.uint32),
            ("volume_real", np.float64),
        ]
    )
    n = 10_000
    arr = np.zeros(n, dtype=tick_dtype)
    arr["time_msc"] = 1_700_000_000_000 + np.arange(n, dtype=np.int64)
    arr["bid"] = 2650.0 + (np.arange(n) % 100) * 0.01
    arr["ask"] = arr["bid"] + 0.25
    arr["flags"] = 6
    arr["volume"] = 1
    arr["volume_real"] = 1.0

    t0 = time.perf_counter()
    rows = extract_raw_ticks_fast(arr)
    elapsed_ms = (time.perf_counter() - t0) * 1000.0

    assert len(rows) == n
    assert rows[0]["time_msc"] == 1_700_000_000_000
    assert rows[-1]["time_msc"] == 1_700_000_000_000 + n - 1
    assert rows[10]["bid"] == pytest.approx(2650.10)
    assert rows[10]["ask"] == pytest.approx(2650.35)
    assert elapsed_ms < 500.0


# ---------------------------------------------------------------------------
# 4. OrderedJournal Batch Append, ACK & Replay Durability
# ---------------------------------------------------------------------------


def test_ordered_journal_append_batch_ack_and_replay() -> None:
    with tempfile.TemporaryDirectory() as tmpdir:
        spool = Path(tmpdir) / "journal.jsonl"
        j = OrderedJournal(
            feed_id="main-exness",
            stream_epoch="ep-1",
            max_events_per_instrument=128,
            spool_path=spool,
            fsync_policy="batch",
        )
        inst = make_instrument_id("mt5_exness", "default", "standard", "XAUUSDm")
        events = [{"bid": 2650.0 + i * 0.01, "ask": 2650.2 + i * 0.01} for i in range(50)]
        seqs = j.append_batch(inst, events, now_utc_ms=1_700_000_000_000)
        assert seqs == list(range(1, 51))
        assert len(j.unacked_events(inst)) == 50

        # ACK monotonicity & idempotency
        assert j.ack(inst, 20) == 20
        assert j.ack(inst, 10) == 20  # never regresses
        assert len(j.unacked_events(inst)) == 30

        # Replay strictly after seq=45
        replayed, expired = j.replay_from(inst, 45)
        assert not expired
        assert [e["seq"] for e in replayed] == [46, 47, 48, 49, 50]

        # Spool file has all 50 JSONL records
        lines = spool.read_text(encoding="utf-8").strip().splitlines()
        assert len(lines) == 50


# ---------------------------------------------------------------------------
# 5. Parity & Latency v2.11: Per-Symbol Closed Intervals, >256 Same-ms, Paired Latency, MT5 Reference
# ---------------------------------------------------------------------------


def test_shadow_parity_v211_closed_intervals_same_ms_300_and_paired_latency() -> None:
    inst_id = make_instrument_id("mt5_exness", "default", "standard", "XAUUSDm")
    base_ts = 1_700_000_000_000

    # 300 identical-millisecond ticks (>64 and >256!) + live/recovery separation + negative clock skew
    py_events = []
    nat_events = []
    for i in range(300):
        py_events.append(
            normalize_raw_tick(
                seq=i + 1,
                capture_time_utc_ms=base_ts + 20_000 + 180,  # Python capture lag = 180 ms
                bid=2650.0 + (i % 5) * 0.01,
                ask=2650.2 + (i % 5) * 0.01,
                last=0.0,
                volume_integer=1,
                volume_real=1.0,
                flags=6,
                source_time_ms_raw=base_ts + 20_000,
            )
        )
        nat_events.append(
            normalize_raw_tick(
                seq=i + 1,
                capture_time_utc_ms=base_ts + 20_000 + 40,  # Native capture lag = 40 ms (delta = -140 ms)
                bid=2650.0 + (i % 5) * 0.01,
                ask=2650.2 + (i % 5) * 0.01,
                last=0.0,
                volume_integer=1,
                volume_real=1.0,
                flags=6,
                source_time_ms_raw=base_ts + 20_000,
            )
        )

    # Add a trailing tick 10s later so the closed window [base+20s, base+25s] includes all 300 ticks,
    # and add an extra in-flight pending tick at base+29s ONLY in Python (must be pending, NOT missing!)
    for seq_idx, offset_ms in ((301, 25_000), (302, 30_000)):
        ev_py = normalize_raw_tick(
            seq=seq_idx,
            capture_time_utc_ms=base_ts + offset_ms - 5,  # negative clock skew (-5 ms) preserved!
            bid=2651.0,
            ask=2651.2,
            last=0.0,
            volume_integer=1,
            volume_real=1.0,
            flags=6,
            source_time_ms_raw=base_ts + offset_ms,
        )
        py_events.append(ev_py)
        nat_events.append({**ev_py, "capture_time_utc_ms": base_ts + offset_ms + 25})

    # In-flight pending tick at base+29_500 (inside 5000ms edge guard) only on Python
    py_events.append(
        normalize_raw_tick(
            seq=303,
            capture_time_utc_ms=base_ts + 29_600,
            bid=2652.0,
            ask=2652.2,
            last=0.0,
            volume_integer=1,
            volume_real=1.0,
            flags=6,
            source_time_ms_raw=base_ts + 29_500,
        )
    )

    py_batch = build_tick_batch(
        feed_id="f1",
        stream_epoch="py-1",
        instrument_id=inst_id,
        provider_id="mt5_exness",
        broker_symbol="XAUUSDm",
        events=py_events,
    )
    nat_batch = build_tick_batch(
        feed_id="f1",
        stream_epoch="nat-1",
        instrument_id=inst_id,
        provider_id="mt5_exness",
        broker_symbol="XAUUSDm",
        events=nat_events,
    )

    # Recovery batch must NOT pollute live capture latency
    rec_ev = normalize_raw_tick(
        seq=304,
        capture_time_utc_ms=base_ts + 22_000 + 9999,
        bid=2649.0,
        ask=2649.2,
        last=0.0,
        volume_integer=1,
        volume_real=1.0,
        flags=6,
        source_time_ms_raw=base_ts + 22_000,
    )
    rec_batch = build_tick_batch(
        feed_id="f1",
        stream_epoch="nat-1",
        instrument_id=inst_id,
        provider_id="mt5_exness",
        broker_symbol="XAUUSDm",
        events=[rec_ev],
    )
    rec_batch["is_recovery"] = True

    reporter = ShadowParityReporter(warmup_sec=0.0, edge_guard_ms=5000)
    reporter.record_python_frame(py_batch)
    reporter.record_native_frame(nat_batch)
    rep = reporter.build_structured_report()

    assert rep["warmup_complete"] is True
    assert rep["per_symbol_closed_windows"] == 1
    assert rep["matched_ticks"] == 301
    assert rep["missing_ticks"] == 0
    assert rep["extra_ticks"] == 0
    assert rep["pending_python_ticks"] >= 1
    assert rep["same_ms_multiplicity"]["max_python"] == 300
    assert rep["same_ms_multiplicity"]["max_native"] == 300
    assert rep["same_ms_multiplicity"]["parity_mismatches"] == 0
    # Paired latency delta: Native (40ms) - Python (180ms) = -140ms
    assert rep["latency_ms"]["paired_native_minus_python"]["p50"] == pytest.approx(-140.0)
    # Negative clock skew preserved honestly
    assert rep["clock_skew_diagnostics"]["python_negative_samples"] >= 1
    assert rep["clock_skew_diagnostics"]["python_min_ms"] == pytest.approx(-5.0)

    # Live vs recovery separation in direct comparator
    direct = compare_shadow_streams([py_batch], [nat_batch, rec_batch])
    assert direct.native_capture_lag.max_ms is not None and direct.native_capture_lag.max_ms < 100.0
    assert direct.native_recovery_lag.sample_count == 1
    assert direct.native_recovery_lag.p50_ms == pytest.approx(9999.0)

    # Compare both against ground-truth MT5 CopyTicksRange reference
    ref_ticks = [dict(e, broker_symbol="XAUUSDm") for e in nat_events]
    ref_cmp = compare_against_mt5_reference(ref_ticks, [py_batch], [nat_batch])
    assert ref_cmp["native_vs_reference"]["parity_pct"] == 100.0
    assert ref_cmp["python_vs_reference"]["matched"] == 302


def test_bounded_shadow_logger_off_by_default_and_redacts_secrets() -> None:
    logger_off = BoundedShadowLogger(enabled=False)
    assert logger_off.record("native", {"token": "super-secret"}) is False
    assert logger_off.flush() == 0

    with tempfile.TemporaryDirectory() as tmpdir:
        out_file = Path(tmpdir) / "shadow.jsonl"
        logger_on = BoundedShadowLogger(enabled=True, output_path=out_file, max_records=64)
        for i in range(70):
            logger_on.record("native", {"seq": i, "X-Native-Bridge-Token": "SECRET_123", "api_key": "KEY_999"})
        assert logger_on.dropped_records == 6
        written = logger_on.flush()
        assert written == 64
        content = out_file.read_text(encoding="utf-8")
        assert "SECRET_123" not in content
        assert "KEY_999" not in content
        assert "[REDACTED]" in content
        first_obj = json.loads(content.splitlines()[0])
        assert first_obj["frame"]["api_key"] == "[REDACTED]"


# ---------------------------------------------------------------------------
# 6. Production Reliability: Readiness Gate, Anti-Flapping & Zero Double-Pub
# ---------------------------------------------------------------------------


def test_active_source_controller_readiness_unresolved_gaps_and_anti_flapping() -> None:
    ctrl = ActiveSourceController(
        mode="native",
        base_epoch="ep0",
        stale_sec=5.0,
        failback_stable_sec=2.0,
        min_switch_interval_sec=10.0,
        max_unresolved_gaps_for_ready=0,
    )
    cursor_engine = TickCursorEngine()
    t = 100.0

    # Unresolved gaps > 0 MUST block failback to native even when connected & stable
    assert (
        ctrl.evaluate_transition(
            native_connected=True,
            native_last_activity_mono=t,
            native_connected_since_mono=t - 10.0,
            cursor_engine=cursor_engine,
            native_handshake_ready=True,
            native_unresolved_gaps=3,
            now_mono=t,
        )
        is None
    )
    assert ctrl.active_source == "python_fallback"

    # Gaps resolved (0) -> failback to native succeeds
    assert (
        ctrl.evaluate_transition(
            native_connected=True,
            native_last_activity_mono=t + 1.0,
            native_connected_since_mono=t - 10.0,
            cursor_engine=cursor_engine,
            native_handshake_ready=True,
            native_unresolved_gaps=0,
            now_mono=t + 1.0,
        )
        == "failback_to_native"
    )
    assert ctrl.active_source == "native"

    # Immediate failover on stale native (never blocked by anti-flap)
    assert (
        ctrl.evaluate_transition(
            native_connected=False,
            native_last_activity_mono=t + 1.0,
            native_connected_since_mono=None,
            cursor_engine=cursor_engine,
            native_handshake_ready=False,
            now_mono=t + 2.0,
        )
        == "failover_to_python"
    )
    assert ctrl.active_source == "python_fallback"

    # Reconnect 3s later (< 10s anti-flap cooldown) -> suppressed!
    assert (
        ctrl.evaluate_transition(
            native_connected=True,
            native_last_activity_mono=t + 5.0,
            native_connected_since_mono=t + 2.5,
            cursor_engine=cursor_engine,
            native_handshake_ready=True,
            native_unresolved_gaps=0,
            now_mono=t + 5.0,
        )
        is None
    )
    assert ctrl.anti_flap_suppressed_count == 1
    assert ctrl.active_source == "python_fallback"

    # After cooldown expires (t + 13.0 >= t + 2.0 + 10.0) -> failback allowed!
    assert (
        ctrl.evaluate_transition(
            native_connected=True,
            native_last_activity_mono=t + 13.0,
            native_connected_since_mono=t + 2.5,
            cursor_engine=cursor_engine,
            native_handshake_ready=True,
            native_unresolved_gaps=0,
            now_mono=t + 13.0,
        )
        == "failback_to_native"
    )
    assert ctrl.active_source == "native"


# ---------------------------------------------------------------------------
# 7. Launcher Wine-Safe Lock Non-Inheritance Verification
# ---------------------------------------------------------------------------


def test_launcher_lock_not_inherited_by_child_process() -> None:
    with tempfile.TemporaryDirectory() as tmpdir:
        lock_file = str(Path(tmpdir) / "mt5-v211.lock")
        fd = acquire_launcher_lock(lock_file)
        try:
            assert os.get_inheritable(fd) is False
            # Spawn a child with close_fds=True and verify it does NOT hold the parent lock FD
            proc = subprocess.run(
                [sys.executable, "-c", f"import os; os.fstat({fd})"],
                close_fds=True,
                capture_output=True,
                check=False,
            )
            # Child must fail with EBADF because the lock FD was NOT inherited
            assert proc.returncode != 0
        finally:
            release_launcher_lock(fd)


def test_mq5_v219_retransmission_buffer_live_priority_and_version() -> None:
    src = (Path(__file__).resolve().parents[2] / "mt5_feeder" / "native" / "HuseynovlarFeedAdapter.mq5").read_text(
        encoding="utf-8"
    )
    assert '#property version   "2.19"' in src
    assert "mql5-native-2.19.0" in src
    assert "2.18" not in src
    # Bounded retransmission buffer keeps ORIGINAL frames until durable ACK; never overwrites unacked
    assert "InpRetransmitCapacity" in src and "InpRtxMinResendMs" in src
    assert "RtxStore(discarded, g_inflight_sym_idx, g_inflight_last_seq, g_inflight_tick_count)" in src
    assert "RtxPruneAcked(idx, ack_seq)" in src
    # Live has priority; recovery share guaranteed (every 4th frame, idle ring, or full-RTX block)
    assert "g_live_since_replay >= 4" in src
    # Replay path must not allocate seq or pop the live ring
    complete = src[src.index("void CompleteInflightFrame()") : src.index("bool WsFlushPartialTx()")]
    assert complete.index("g_inflight_rtx_pos >= 0") < complete.index("RingPop(")
    # Unconditional RESUME re-capture with fresh seq is gone
    resume = src[src.index('if(msg_type == "resume")') : src.index('if(msg_type == "subscribe_dom"')]
    assert "resume_gap_recovery" in resume and "RtxScheduleReplay" in resume
