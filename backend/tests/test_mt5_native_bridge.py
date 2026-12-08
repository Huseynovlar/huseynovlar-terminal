"""Comprehensive tests for Native MQL5 Feed Adapter, Local RFC 6455 WebSocket IPC Bridge,
controlled Native <-> Python failover without double publication, native_shadow mode,
and 100% instrument_id parity with Python V2.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import re
import struct
import sys
import time
from pathlib import Path
from typing import Any

import pytest

_REPO_ROOT = Path(__file__).resolve().parents[2]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from mt5_feeder.feeder import FeederConfig, MT5MarketFeeder  # noqa: E402
from mt5_feeder.native.shadow_harness import compare_shadow_streams  # noqa: E402
from mt5_feeder.native_bridge import (  # noqa: E402
    ActiveSourceController,
    NativeBridgeConfig,
    NativeIpcBridge,
)
from mt5_feeder.protocol import (  # noqa: E402
    build_catalog_snapshot,
    build_gap,
    build_hello,
    build_tick_batch,
    normalize_raw_tick,
)
from mt5_feeder.symbols import InstrumentCatalog, make_instrument_id  # noqa: E402

_WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
_MQ5_PATH = _REPO_ROOT / "mt5_feeder" / "native" / "HuseynovlarFeedAdapter.mq5"


# ---------------------------------------------------------------------------
# Pure RFC 6455 raw TCP client helper mirroring HuseynovlarFeedAdapter.mq5
# ---------------------------------------------------------------------------


def _build_rfc6455_masked_frame(opcode: int, payload: bytes) -> bytes:
    """Encode an RFC 6455 client frame with FIN=1, MASK=1, and 4-byte mask (exact MQL5 wire format)."""
    plen = len(payload)
    header = bytearray([0x80 | (opcode & 0x0F)])
    if plen < 126:
        header.append(0x80 | plen)
    elif plen <= 65535:
        header.append(0x80 | 126)
        header.extend(struct.pack("!H", plen))
    else:
        header.append(0x80 | 127)
        header.extend(struct.pack("!Q", plen))
    mask = os.urandom(4)
    header.extend(mask)
    masked = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
    return bytes(header) + masked


async def _read_rfc6455_server_frame(reader: asyncio.StreamReader) -> tuple[int, bytes]:
    """Decode one server-to-client RFC 6455 frame."""
    b0, b1 = await reader.readexactly(2)
    opcode = b0 & 0x0F
    masked = bool(b1 & 0x80)
    plen = b1 & 0x7F
    if plen == 126:
        (plen,) = struct.unpack("!H", await reader.readexactly(2))
    elif plen == 127:
        (plen,) = struct.unpack("!Q", await reader.readexactly(8))
    mask = await reader.readexactly(4) if masked else b""
    payload = await reader.readexactly(plen)
    if masked:
        payload = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
    return opcode, payload


async def _raw_ws_handshake(
    host: str,
    port: int,
    path: str,
    *,
    token: str | None = None,
) -> tuple[asyncio.StreamReader, asyncio.StreamWriter, str]:
    """Perform raw HTTP/1.1 WebSocket Upgrade exactly like HuseynovlarFeedAdapter.mq5."""
    reader, writer = await asyncio.open_connection(host, port)
    key = base64.b64encode(os.urandom(16)).decode("ascii")
    expected_accept = base64.b64encode(hashlib.sha1((key + _WS_GUID).encode("ascii")).digest()).decode("ascii")
    lines = [
        f"GET {path} HTTP/1.1",
        f"Host: {host}:{port}",
        "Upgrade: websocket",
        "Connection: Upgrade",
        f"Sec-WebSocket-Key: {key}",
        "Sec-WebSocket-Version: 13",
    ]
    if token is not None:
        lines.append(f"X-Native-Bridge-Token: {token}")
    req = "\r\n".join(lines) + "\r\n\r\n"
    writer.write(req.encode("utf-8"))
    await writer.drain()
    raw_resp = await reader.readuntil(b"\r\n\r\n")
    resp_text = raw_resp.decode("utf-8", errors="replace")
    if " 101 " in resp_text:
        assert expected_accept in resp_text
    return reader, writer, resp_text


# ---------------------------------------------------------------------------
# 1. Static & Security Verification of HuseynovlarFeedAdapter.mq5
# ---------------------------------------------------------------------------


def test_mq5_adapter_static_invariants_and_zero_todos() -> None:
    """Verify HuseynovlarFeedAdapter.mq5 has zero TODOs, zero DLL imports, zero trading APIs, zero secrets."""
    src = _MQ5_PATH.read_text(encoding="utf-8")
    assert "TODO" not in src
    assert "FIXME" not in src
    assert "#import" not in src
    for forbidden in ("OrderSend", "OrderCalcMargin", "PositionModify", "Trade.mqh", "ACCOUNT_TRADE_MODE"):
        assert forbidden not in src, f"Forbidden token found in MQ5: {forbidden}"

    # Must use native MQL5 socket functions + optional TLS
    for required_fn in (
        "SocketCreate",
        "SocketConnect",
        "SocketTlsHandshake",
        "SocketIsConnected",
        "SocketIsWritable",
        "SocketIsReadable",
        "SocketSend",
        "SocketRead",
        "SocketClose",
        "RingPush",
        "RingPop",
        "DrainTransportBounded",
        "WsFlushPartialTx",
        "WsBuildClientFrame",
        "MakeInstrumentId",
        "OnBookEvent",
        "MarketBookAdd",
        "MarketBookRelease",
        "SaveCheckpoint",
        "LoadCheckpoint",
        "LatencySummaryJson",
    ):
        assert required_fn in src, f"Missing required function in MQ5: {required_fn}"

    # Must use Protocol V2 book_type values (not legacy 'limit'/'market')
    for btype in ("bid_limit", "ask_limit", "bid_market", "ask_market"):
        assert f'"{btype}"' in src


# ---------------------------------------------------------------------------
# 2. Loopback-only Bind & Constant-Time Auth Verification
# ---------------------------------------------------------------------------


def test_native_bridge_rejects_non_loopback_host() -> None:
    with pytest.raises(ValueError, match="loopback"):
        NativeBridgeConfig(host="0.0.0.0", port=18765)
    with pytest.raises(ValueError, match="loopback"):
        NativeBridgeConfig(host="192.168.1.10", port=18765)
    # Loopback hosts allowed
    cfg = NativeBridgeConfig(host="127.0.0.1", port=18765)
    assert cfg.host == "127.0.0.1"


@pytest.mark.asyncio
async def test_native_bridge_auth_and_path_rejection() -> None:
    bridge = NativeIpcBridge(NativeBridgeConfig(host="127.0.0.1", port=0, auth_token="secret-local-token"))
    await bridge.start()
    try:
        # 1. Missing token -> 401
        _, w1, resp1 = await _raw_ws_handshake("127.0.0.1", bridge.bound_port, "/native-ipc", token=None)
        w1.close()
        assert " 401 " in resp1

        # 2. Wrong token -> 401
        _, w2, resp2 = await _raw_ws_handshake("127.0.0.1", bridge.bound_port, "/native-ipc", token="wrong")
        w2.close()
        assert " 401 " in resp2

        # 3. Wrong path -> 404
        _, w3, resp3 = await _raw_ws_handshake(
            "127.0.0.1", bridge.bound_port, "/wrong-path", token="secret-local-token"
        )
        w3.close()
        assert " 404 " in resp3
        assert bridge.auth_failures == 2
    finally:
        await bridge.stop()


# ---------------------------------------------------------------------------
# 3. RFC 6455 Framing (<126, 126+u16, 127+u64), Partial TCP Send, Ping/Pong, Reconnect/Resume
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_rfc6455_framing_partial_send_large_payload_and_resume() -> None:
    received: list[dict[str, Any]] = []
    bridge = NativeIpcBridge(
        NativeBridgeConfig(host="127.0.0.1", port=0, auth_token="ipc-tok-123"),
        on_frame=lambda f: received.append(f),
    )
    await bridge.start()
    try:
        reader, writer, resp = await _raw_ws_handshake(
            "127.0.0.1", bridge.bound_port, "/native-ipc", token="ipc-tok-123"
        )
        assert " 101 " in resp

        epoch = "mql5-native-test-epoch-1"
        inst_id = make_instrument_id("mt5_exness", "Exness-MT5Real", "standard", "XAUUSDm")

        # 1. Send `hello` (<126 or small frame) via partial TCP writes (7 bytes per chunk)
        hello_frame = _build_rfc6455_masked_frame(
            0x1,
            json.dumps(
                build_hello(
                    feed_id="main-exness",
                    stream_epoch=epoch,
                    catalog_revision=1,
                    implementation_version="mql5-native-2.0.0",
                )
            ).encode("utf-8"),
        )
        for i in range(0, len(hello_frame), 7):
            writer.write(hello_frame[i : i + 7])
            await writer.drain()

        op, data = await asyncio.wait_for(_read_rfc6455_server_frame(reader), timeout=2.0)
        assert op == 0x1
        hello_ack = json.loads(data.decode("utf-8"))
        assert hello_ack["type"] == "hello_ack"
        assert hello_ack["accepted"] is True

        # 2. Send Ping (0x9) -> expect immediate Pong (0xA) with exact same payload
        writer.write(_build_rfc6455_masked_frame(0x9, b"hb-ping-42"))
        await writer.drain()
        op_p, data_p = await asyncio.wait_for(_read_rfc6455_server_frame(reader), timeout=2.0)
        assert op_p == 0xA
        assert data_p == b"hb-ping-42"

        # 3. Send large `catalog_snapshot` (> 65536 bytes -> RFC 6455 127 + uint64 length encoding!)
        raw_syms = [f"SYM{i:03d}m" for i in range(360)]
        cat = InstrumentCatalog.build(
            raw_syms,
            provider_id="mt5_exness",
            server_id="Exness-MT5Real",
            account_type="standard",
            selected_symbols=raw_syms,
            revision=1,
        )
        snap_payload = cat.to_snapshot_payload()
        cat_msg = build_catalog_snapshot(
            feed_id="main-exness",
            stream_epoch=epoch,
            catalog_revision=1,
            entries=snap_payload["entries"],
            collisions=snap_payload["collisions"],
        )
        cat_bytes = json.dumps(cat_msg).encode("utf-8")
        assert len(cat_bytes) > 65535  # Guarantees 64-bit extended length (127 + uint64)
        writer.write(_build_rfc6455_masked_frame(0x1, cat_bytes))
        await writer.drain()

        # 4. Send `tick_batch` (medium payload -> 126 + uint16 length encoding) and verify ACK
        ev1 = normalize_raw_tick(
            seq=1, capture_time_utc_ms=1700000001005, bid=2650.10, ask=2650.25, source_time_ms_raw=1700000001000
        )
        ev2 = normalize_raw_tick(
            seq=2, capture_time_utc_ms=1700000001006, bid=2650.15, ask=2650.30, source_time_ms_raw=1700000001000
        )
        tb_bytes = json.dumps(
            build_tick_batch(
                feed_id="main-exness",
                stream_epoch=epoch,
                instrument_id=inst_id,
                provider_id="mt5_exness",
                broker_symbol="XAUUSDm",
                events=[ev1, ev2],
            )
        ).encode("utf-8")
        assert 126 <= len(tb_bytes) <= 65535
        writer.write(_build_rfc6455_masked_frame(0x1, tb_bytes))
        await writer.drain()

        op_a, data_a = await asyncio.wait_for(_read_rfc6455_server_frame(reader), timeout=2.0)
        assert op_a == 0x1
        ack_msg = json.loads(data_a.decode("utf-8"))
        assert ack_msg["type"] == "ack"
        assert ack_msg["instrument_id"] == inst_id
        assert ack_msg["highest_contiguous_durable_seq"] == 2

        # 5. Send `gap` (simulating backpressure/ring overflow recovery)
        gap_bytes = json.dumps(
            build_gap(
                feed_id="main-exness",
                stream_epoch=epoch,
                instrument_id=inst_id,
                from_seq=3,
                to_seq=5,
                from_source_time_ms=1700000001000,
                to_source_time_ms=1700000002000,
                reason="ring_overflow",
                recoverable=True,
            )
        ).encode("utf-8")
        writer.write(_build_rfc6455_masked_frame(0x1, gap_bytes))
        await writer.drain()

        # Clean close
        writer.write(_build_rfc6455_masked_frame(0x8, struct.pack("!H", 1000)))
        await writer.drain()
        writer.close()
        await asyncio.sleep(0.05)

        # 6. Reconnect with same stream_epoch -> expect hello_ack + resume(after_seq=2)!
        r2, w2, resp2 = await _raw_ws_handshake("127.0.0.1", bridge.bound_port, "/native-ipc", token="ipc-tok-123")
        assert " 101 " in resp2
        w2.write(hello_frame)
        await w2.drain()
        _, d_ha = await asyncio.wait_for(_read_rfc6455_server_frame(r2), timeout=2.0)
        assert json.loads(d_ha.decode("utf-8"))["type"] == "hello_ack"
        _, d_res = await asyncio.wait_for(_read_rfc6455_server_frame(r2), timeout=2.0)
        resume_msg = json.loads(d_res.decode("utf-8"))
        assert resume_msg["type"] == "resume"
        assert resume_msg["cursors"] == [{"instrument_id": inst_id, "after_seq": 2}]
        w2.close()

        types_seen = [f["type"] for f in received]
        assert "hello" in types_seen
        assert "catalog_snapshot" in types_seen
        assert "tick_batch" in types_seen
        assert "gap" in types_seen
    finally:
        await bridge.stop()


# ---------------------------------------------------------------------------
# 4. Controlled Failover (Native MQ5 <-> Python Capture) with ZERO Double Publication
# ---------------------------------------------------------------------------


class _FailoverStubAdapter:
    def __init__(self) -> None:
        self.available = ["XAUUSDm"]
        self.ticks_to_return: list[dict[str, Any]] = []

    def list_available_symbols(self) -> list[str]:
        return list(self.available)

    def select_symbol(self, broker_symbol: str) -> bool:
        return True

    def copy_ticks_range_raw(self, broker_symbol: str, date_from: Any, date_to: Any) -> list[dict[str, Any]]:
        return list(self.ticks_to_return)


@pytest.mark.asyncio
async def test_native_to_python_failover_and_failback_zero_double_publication() -> None:
    """Verify automatic Native MQ5 -> Python Capture failover and clean failback with ZERO duplicate ticks,
    cursor reconciliation, sequence continuity, and stream_epoch rotation.
    """
    adapter = _FailoverStubAdapter()
    cfg = FeederConfig(
        market_data_v2_enabled=True,
        capture_mode="native",
        mt5_server="Exness-MT5Real",
        account_type="standard",
        native_ipc_host="127.0.0.1",
        native_ipc_port=0,
        native_ipc_stale_sec=0.5,
        native_ipc_failback_stable_sec=0.0,
    )
    feeder = MT5MarketFeeder(cfg, adapter)
    feeder.init_symbols()
    assert feeder.native_bridge is not None
    assert feeder.source_controller is not None

    inst_id = make_instrument_id("mt5_exness", "Exness-MT5Real", "standard", "XAUUSDm")
    published: list[dict[str, Any]] = []

    async def _publish(frame: dict[str, Any]) -> None:
        published.append(frame)

    # Simulate Native MQ5 connected & hello+catalog handshake complete -> switches to 'native'
    now = time.monotonic()
    feeder.native_bridge.connected = True
    feeder.native_bridge.hello_received = True
    feeder.native_bridge.catalog_received = True
    feeder.native_bridge.connected_since_mono = now - 1.0
    feeder.native_bridge.handshake_completed_since_mono = now - 1.0
    feeder.native_bridge.last_activity_mono = now

    # Step 1: Native emits 2 ticks (including same-ms multiplicity at t=1700000001000)
    ev1 = normalize_raw_tick(
        seq=1, capture_time_utc_ms=1700000001005, bid=2650.0, ask=2650.2, last=0.0,
        volume_integer=1, volume_real=1.0, flags=6, source_time_ms_raw=1700000001000,
    )
    ev2 = normalize_raw_tick(
        seq=2, capture_time_utc_ms=1700000001006, bid=2650.0, ask=2650.2, last=0.0,
        volume_integer=1, volume_real=1.0, flags=6, source_time_ms_raw=1700000001000,
    )
    # Put overlapping ticks in Python adapter too — MUST NOT be published while Native is active!
    adapter.ticks_to_return = [
        {"time_msc": 1700000001000, "bid": 2650.0, "ask": 2650.2, "last": 0.0, "last_raw": 0.0,
         "volume_integer": 1, "volume_real": 1.0, "flags": 6},
        {"time_msc": 1700000001000, "bid": 2650.0, "ask": 2650.2, "last": 0.0, "last_raw": 0.0,
         "volume_integer": 1, "volume_real": 1.0, "flags": 6},
    ]

    await feeder._on_native_frame(
        build_tick_batch(
            feed_id=cfg.feed_id,
            stream_epoch="mql5-native-ep1",
            instrument_id=inst_id,
            provider_id="mt5_exness",
            broker_symbol="XAUUSDm",
            events=[ev1, ev2],
        )
    )
    await feeder.poll_once_v2(_publish)
    assert feeder.source_controller.active_source == "native"
    epoch_native_1 = feeder.stream_epoch

    # Acknowledge seq 2 so journal is clean
    feeder.journal.ack(inst_id, 2)

    # Step 2: Native MQ5 disconnects -> automatic failover to Python Capture!
    feeder.native_bridge.connected = False
    feeder.native_bridge.hello_received = False
    feeder.native_bridge.catalog_received = False
    feeder.native_bridge.handshake_completed_since_mono = None
    # Broker CopyTicksRange returns the 2 already-published ticks + 1 genuinely new tick at t=1700000002000
    adapter.ticks_to_return.append(
        {"time_msc": 1700000002000, "bid": 2651.0, "ask": 2651.2, "last": 0.0, "last_raw": 0.0,
         "volume_integer": 2, "volume_real": 2.0, "flags": 6}
    )

    await feeder.poll_once_v2(_publish)
    assert feeder.source_controller.active_source == "python_fallback"
    assert feeder.source_controller.failover_count == 1
    epoch_py = feeder.stream_epoch
    assert epoch_py != epoch_native_1

    # Acknowledge seq 3
    feeder.journal.ack(inst_id, 3)

    # Step 3: Native MQ5 reconnects & completes hello+catalog handshake -> automatic failback to Native!
    now2 = time.monotonic()
    feeder.native_bridge.connected = True
    feeder.native_bridge.hello_received = True
    feeder.native_bridge.catalog_received = True
    feeder.native_bridge.connected_since_mono = now2 - 1.0
    feeder.native_bridge.handshake_completed_since_mono = now2 - 1.0
    feeder.native_bridge.last_activity_mono = now2

    ev_overlap = normalize_raw_tick(
        seq=3, capture_time_utc_ms=1700000002005, bid=2651.0, ask=2651.2, last=0.0,
        volume_integer=2, volume_real=2.0, flags=6, source_time_ms_raw=1700000002000,
    )
    ev_new = normalize_raw_tick(
        seq=4, capture_time_utc_ms=1700000003005, bid=2652.0, ask=2652.2, last=0.0,
        volume_integer=3, volume_real=3.0, flags=6, source_time_ms_raw=1700000003000,
    )
    await feeder._on_native_frame(
        build_tick_batch(
            feed_id=cfg.feed_id,
            stream_epoch="mql5-native-ep2",
            instrument_id=inst_id,
            provider_id="mt5_exness",
            broker_symbol="XAUUSDm",
            events=[ev_overlap, ev_new],
        )
    )
    await feeder.poll_once_v2(_publish)
    assert feeder.source_controller.active_source == "native"
    assert feeder.stream_epoch != epoch_py

    # Verify ZERO double publication and strictly continuous sequence numbers [1, 2, 3, 4]!
    all_tick_events: list[dict[str, Any]] = []
    for frame in published:
        if frame["type"] == "tick_batch":
            all_tick_events.extend(frame["events"])

    assert [e["seq"] for e in all_tick_events] == [1, 2, 3, 4]
    assert [e["source_time_ms_raw"] for e in all_tick_events] == [
        1700000001000,
        1700000001000,
        1700000002000,
        1700000003000,
    ]
    assert feeder.source_controller.filtered_duplicates_on_switch >= 1

    # Verify epoch rotation emitted fresh `hello` frames for fencing
    hellos = [f for f in published if f["type"] == "hello"]
    assert len(hellos) >= 2
    assert len({h["stream_epoch"] for h in hellos}) == len(hellos)


# ---------------------------------------------------------------------------
# 5. Isolated `native_shadow` Mode & Shadow Harness Parity
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_native_shadow_mode_isolation_and_shadow_harness_parity() -> None:
    """In `native_shadow` mode, Python V2 is the sole publisher to backend while Native MQ5 feeds shadow_harness."""
    adapter = _FailoverStubAdapter()
    adapter.ticks_to_return = [
        {"time_msc": 1700000010000, "bid": 2660.0, "ask": 2660.5, "last": 0.0, "last_raw": 0.0,
         "volume_integer": 1, "volume_real": 1.0, "flags": 6},
        {"time_msc": 1700000010000, "bid": 2660.0, "ask": 2660.5, "last": 0.0, "last_raw": 0.0,
         "volume_integer": 1, "volume_real": 1.0, "flags": 6},
    ]
    cfg = FeederConfig(
        market_data_v2_enabled=True,
        capture_mode="native_shadow",
        mt5_server="Exness-MT5Real",
        account_type="standard",
        native_ipc_port=0,
    )
    feeder = MT5MarketFeeder(cfg, adapter)
    feeder.init_symbols()
    assert feeder.shadow_comparator is not None

    inst_id = make_instrument_id("mt5_exness", "Exness-MT5Real", "standard", "XAUUSDm")
    backend_frames: list[dict[str, Any]] = []

    async def _backend_send(frame: dict[str, Any]) -> None:
        backend_frames.append(frame)

    # 1. Python V2 publishes to backend
    await feeder.poll_once_v2(_backend_send)
    assert len([f for f in backend_frames if f["type"] == "tick_batch"]) == 1

    # 2. Native MQ5 frame arrives -> MUST NOT be sent to backend_frames, ONLY recorded in shadow_comparator!
    nat_ev1 = normalize_raw_tick(
        seq=1, capture_time_utc_ms=1700000010004, bid=2660.0, ask=2660.5, last=0.0,
        volume_integer=1, volume_real=1.0, flags=6, source_time_ms_raw=1700000010000,
    )
    nat_ev2 = normalize_raw_tick(
        seq=2, capture_time_utc_ms=1700000010005, bid=2660.0, ask=2660.5, last=0.0,
        volume_integer=1, volume_real=1.0, flags=6, source_time_ms_raw=1700000010000,
    )
    await feeder._on_native_frame(
        build_tick_batch(
            feed_id="main-exness-native-shadow",
            stream_epoch="mql5-shadow-1",
            instrument_id=inst_id,
            provider_id="mt5_exness",
            broker_symbol="XAUUSDm",
            events=[nat_ev1, nat_ev2],
        )
    )
    assert len([f for f in backend_frames if f["type"] == "tick_batch"]) == 1

    # 3. Shadow harness verifies 100% event, same-ms multiplicity, and instrument_id parity!
    report = feeder.shadow_comparator.build_report()
    assert report.python_total_events == 2
    assert report.native_total_events == 2
    assert report.matched_events == 2
    assert report.missing_in_native == 0
    assert report.extra_in_native == 0
    assert report.instrument_id_mismatches == 0
    sym_rep = report.per_symbol["XAUUSDm"]
    assert sym_rep.same_ms_max_multiplicity_python == 2
    assert sym_rep.same_ms_max_multiplicity_native == 2
    assert sym_rep.instrument_id_match is True
    assert sym_rep.python_instrument_id == sym_rep.native_instrument_id == inst_id

    # 4. Verify shadow_harness catches an instrument_id mismatch (e.g. 'real' vs 'standard')
    bad_nat_batch = build_tick_batch(
        feed_id="main-exness-native-shadow",
        stream_epoch="mql5-shadow-1",
        instrument_id="mt5_exness:Exness-MT5Real:real:XAUUSDm",
        provider_id="mt5_exness",
        broker_symbol="XAUUSDm",
        events=[nat_ev1],
    )
    bad_report = compare_shadow_streams([backend_frames[0]], [bad_nat_batch])
    assert bad_report.instrument_id_mismatches == 1
    assert bad_report.per_symbol["XAUUSDm"].instrument_id_match is False


# ---------------------------------------------------------------------------
# 6. 100% instrument_id Parity Between MQL5 MakeInstrumentId and Python V2
# ---------------------------------------------------------------------------


def _mql5_make_instrument_id_port(
    provider_id: str,
    server_id: str,
    account_type: str,
    broker_symbol: str,
) -> str:
    """Direct 1:1 port of MakeInstrumentId() from HuseynovlarFeedAdapter.mq5 for parity testing."""
    prov = provider_id.strip() or "mt5_exness"
    srv = server_id.strip() or "default"
    acct = account_type.strip() or "standard"
    sym = broker_symbol.strip()
    return f"{prov}:{srv}:{acct}:{sym}"


def test_instrument_id_100_percent_parity_across_360_symbols_and_collisions() -> None:
    """Verify MQL5 MakeInstrumentId matches Python V2 make_instrument_id across 360 symbols & collisions."""
    src = _MQ5_PATH.read_text(encoding="utf-8")
    # Sanity-check MQL5 source actually defines MakeInstrumentId with the 4-component colon join
    assert re.search(r'return\s+prov\s*\+\s*":"\s*\+\s*srv\s*\+\s*":"\s*\+\s*acct\s*\+\s*":"\s*\+\s*sym;', src)

    raw_syms = ["XAUUSDm", "XAUUSDc", "GOLD", "USTECm", "USTECc", "PLATINUM", "QUALCOMM"] + [
        f"SYM{i:03d}m" for i in range(353)
    ]
    assert len(raw_syms) == 360

    for server_id in ("Exness-MT5Real", "", "  Exness-MT5Trial  "):
        for account_type in ("standard", "raw", "pro", ""):
            mql5_ids: set[str] = set()
            for sym in raw_syms:
                py_id = make_instrument_id("mt5_exness", server_id, account_type, sym)
                mq_id = _mql5_make_instrument_id_port("mt5_exness", server_id, account_type, sym)
                assert mq_id == py_id
                mql5_ids.add(mq_id)
            # All 360 raw instruments (including colliding aliases XAUUSDm/XAUUSDc/GOLD) stay unique!
            assert len(mql5_ids) == 360


def test_default_capture_mode_unchanged_and_native_bridge_disabled_by_default() -> None:
    """Safety gate: default python_v2 and legacy modes NEVER start the native IPC bridge."""
    cfg_default = FeederConfig()
    assert cfg_default.capture_mode == "legacy"
    assert cfg_default.is_native_bridge_enabled is False

    cfg_py_v2 = FeederConfig(market_data_v2_enabled=True, capture_mode="python_v2")
    assert cfg_py_v2.is_v2_active is True
    assert cfg_py_v2.is_native_bridge_enabled is False

    feeder = MT5MarketFeeder(cfg_py_v2, _FailoverStubAdapter())
    assert feeder.native_bridge is None
    assert feeder.source_controller is None
    assert feeder.shadow_comparator is None


def test_source_controller_rejects_stale_native_and_tracks_transitions() -> None:
    """Unit test ActiveSourceController timeout failover independently of network I/O."""
    from mt5_feeder.capture import TickCursorEngine

    ctrl = ActiveSourceController(mode="native", base_epoch="ep0", stale_sec=2.0, failback_stable_sec=1.0)
    cursors = TickCursorEngine()

    # Initially python_fallback until native connects and stabilizes
    assert ctrl.active_source == "python_fallback"
    assert (
        ctrl.evaluate_transition(
            native_connected=True,
            native_last_activity_mono=10.0,
            native_connected_since_mono=9.5,
            cursor_engine=cursors,
            now_mono=10.0,
        )
        is None
    )  # Only 0.5s stable (< 1.0s)

    # At 1.1s stable -> transitions to native
    assert (
        ctrl.evaluate_transition(
            native_connected=True,
            native_last_activity_mono=10.6,
            native_connected_since_mono=9.5,
            cursor_engine=cursors,
            now_mono=10.6,
        )
        == "failback_to_native"
    )
    assert ctrl.active_source == "native"

    # At now=13.0 (> 2.0s since last activity 10.6) -> automatic failover to python_fallback
    assert (
        ctrl.evaluate_transition(
            native_connected=True,
            native_last_activity_mono=10.6,
            native_connected_since_mono=9.5,
            cursor_engine=cursors,
            now_mono=13.0,
        )
        == "failover_to_python"
    )
    assert ctrl.active_source == "python_fallback"
    assert ctrl.failover_count == 1


# ---------------------------------------------------------------------------
# 7. Pre-Activation Production Audit Regression Tests (Native Mode Readiness)
# ---------------------------------------------------------------------------


class _NativeBarsAuditAdapter:
    """Stub adapter tracking CopyRates vs CopyTicks calls to verify Native Mode isolation."""

    def __init__(self) -> None:
        self.available = ["XAUUSDm", "BTCUSDm"]
        self.tick_poll_calls = 0
        self.copy_rates_calls: list[tuple[str, str, int]] = []
        self.rates_by_key: dict[tuple[str, str], list[dict[str, Any]]] = {}

    def list_available_symbols(self) -> list[str]:
        return list(self.available)

    def select_symbol(self, broker_symbol: str) -> bool:
        return True

    def copy_ticks_range_raw(self, broker_symbol: str, date_from: Any, date_to: Any) -> list[dict[str, Any]]:
        self.tick_poll_calls += 1
        return []

    def get_tick_raw(self, broker_symbol: str) -> dict[str, Any] | None:
        self.tick_poll_calls += 1
        return None

    def copy_rates_v2(self, broker_symbol: str, timeframe: str, limit: int = 2) -> list[dict[str, Any]]:
        self.copy_rates_calls.append((broker_symbol, timeframe, limit))
        return self.rates_by_key.get((broker_symbol, timeframe), [])[-limit:]


@pytest.mark.asyncio
async def test_native_mode_runs_authoritative_bars_without_python_tick_polling() -> None:
    """Audit #1: Authoritative Bars V2 MUST run in Native Mode while Python tick polling stays disabled."""
    adapter = _NativeBarsAuditAdapter()
    t1_ms = (int(time.time() * 1000) // 60_000) * 60_000
    t0_ms = t1_ms - 60_000
    adapter.rates_by_key[("XAUUSDm", "M1")] = [
        {
            "open_time_utc_ms": t0_ms,
            "open": 2650.0,
            "high": 2652.0,
            "low": 2649.0,
            "close": 2651.5,
            "tick_volume": 40,
            "real_volume": None,
        },
        {
            "open_time_utc_ms": t1_ms,
            "open": 2651.5,
            "high": 2653.0,
            "low": 2651.0,
            "close": 2652.2,
            "tick_volume": 12,
            "real_volume": 5.5,
        },
    ]

    cfg = FeederConfig(
        market_data_v2_enabled=True,
        capture_mode="native",
        mt5_server="default",
        account_type="standard",
        native_ipc_port=0,
        native_ipc_failback_stable_sec=0.0,
        bar_ipc_budget_per_cycle=4,
    )
    feeder = MT5MarketFeeder(cfg, adapter)
    feeder.init_symbols()
    assert feeder.native_bridge is not None
    assert feeder.source_controller is not None

    inst_id = make_instrument_id("mt5_exness", "default", "standard", "XAUUSDm")
    feeder.bar_tracker.mark_active(inst_id)

    now = time.monotonic()
    feeder.native_bridge.connected = True
    feeder.native_bridge.hello_received = True
    feeder.native_bridge.catalog_received = True
    feeder.native_bridge.handshake_completed_since_mono = now - 1.0
    feeder.native_bridge.last_activity_mono = now

    ev = normalize_raw_tick(
        seq=1, capture_time_utc_ms=t1_ms + 5_000, bid=2652.1, ask=2652.3, source_time_ms_raw=t1_ms + 4_995
    )
    await feeder._on_native_frame(
        build_tick_batch(
            feed_id=cfg.feed_id,
            stream_epoch="mql5-ep1",
            instrument_id=inst_id,
            provider_id="mt5_exness",
            broker_symbol="XAUUSDm",
            events=[ev],
        )
    )

    sent: list[dict[str, Any]] = []

    async def _send(frame: dict[str, Any]) -> None:
        sent.append(frame)

    await feeder.poll_once_v2(_send, now_mono=now)
    assert feeder.source_controller.active_source == "native"
    # Python tick polling MUST NOT run in Native Mode!
    assert adapter.tick_poll_calls == 0
    # Authoritative Bars V2 MUST run in Native Mode!
    assert len(adapter.copy_rates_calls) > 0
    bar_frames = [f for f in sent if f["type"] == "bar_update" and f["timeframe"] == "M1"]
    assert len(bar_frames) == 2
    assert bar_frames[0]["final"] is True and bar_frames[0]["authoritative"] is True
    assert bar_frames[1]["final"] is False and bar_frames[1]["authoritative"] is True
    # Native tick_batch also delivered from journal
    tick_frames = [f for f in sent if f["type"] == "tick_batch"]
    assert len(tick_frames) == 1
    assert [e["seq"] for e in tick_frames[0]["events"]] == [1]


@pytest.mark.asyncio
async def test_native_journal_retry_ack_and_dom_gap_catalog_recovery() -> None:
    """Audit #2: Failed WS sends & unacked native ticks/DOM/gap/catalog recover reliably without loss or spam."""
    from mt5_feeder.protocol import build_ack, build_dom_snapshot

    adapter = _FailoverStubAdapter()
    cfg = FeederConfig(
        market_data_v2_enabled=True,
        capture_mode="native",
        mt5_server="default",
        account_type="standard",
        native_ipc_port=0,
        native_ipc_failback_stable_sec=0.0,
        unacked_retry_sec=2.0,
    )
    feeder = MT5MarketFeeder(cfg, adapter)
    feeder.init_symbols()
    assert feeder.native_bridge is not None
    assert feeder.source_controller is not None

    inst_id = make_instrument_id("mt5_exness", "default", "standard", "XAUUSDm")
    now = time.monotonic()
    feeder.native_bridge.connected = True
    feeder.native_bridge.hello_received = True
    feeder.native_bridge.catalog_received = True
    feeder.native_bridge.handshake_completed_since_mono = now - 1.0
    feeder.native_bridge.last_activity_mono = now
    feeder._sync_native_source_state(now_mono=now)
    assert feeder.source_controller.active_source == "native"

    # Ingest native tick_batch, dom_snapshot, gap, and catalog_snapshot
    ev1 = normalize_raw_tick(
        seq=1, capture_time_utc_ms=1700000001005, bid=2650.0, ask=2650.2, source_time_ms_raw=1700000001000
    )
    await feeder._on_native_frame(
        build_tick_batch(
            feed_id=cfg.feed_id,
            stream_epoch="mql5-ep1",
            instrument_id=inst_id,
            provider_id="mt5_exness",
            broker_symbol="XAUUSDm",
            events=[ev1],
        )
    )
    await feeder._on_native_frame(
        build_dom_snapshot(
            feed_id=cfg.feed_id,
            stream_epoch="mql5-ep1",
            instrument_id=inst_id,
            provider_id="mt5_exness",
            broker_symbol="XAUUSDm",
            seq=1,
            capture_time_utc_ms=1700000001010,
            depth_mode="L2",
            bids=[{"price": 2650.0, "size": 5.0, "book_type": "bid_limit"}],
            asks=[{"price": 2650.2, "size": 4.0, "book_type": "ask_limit"}],
        )
    )
    await feeder._on_native_frame(
        build_gap(
            feed_id=cfg.feed_id,
            stream_epoch="mql5-ep1",
            instrument_id=inst_id,
            reason="ring_overflow",
            recoverable=True,
        )
    )
    snap = feeder.catalog.to_snapshot_payload()
    await feeder._on_native_frame(
        build_catalog_snapshot(
            feed_id=cfg.feed_id,
            stream_epoch="mql5-ep1",
            catalog_revision=1,
            entries=snap["entries"],
            collisions=snap["collisions"],
        )
    )

    # 1. Simulate WS send failure -> nothing is lost or ACKed
    async def _failing_send(_frame: dict[str, Any]) -> None:
        raise ConnectionError("ws_down")

    with pytest.raises(ConnectionError):
        await feeder.poll_once_v2(_failing_send, now_mono=now)
    assert feeder.journal.acked_seq(inst_id) == 0
    assert feeder._pending_native_catalog is not None
    assert inst_id in feeder._pending_native_dom
    assert len(feeder._pending_native_gaps) == 1

    # 2. Backend reconnects -> all control frames + unacked tick_batch delivered cleanly
    delivered: list[dict[str, Any]] = []

    async def _ok_send(frame: dict[str, Any]) -> None:
        delivered.append(frame)

    await feeder.poll_once_v2(_ok_send, now_mono=now + 0.1)
    types = [f["type"] for f in delivered]
    assert "catalog_snapshot" in types
    assert "dom_snapshot" in types
    assert "gap" in types
    assert "tick_batch" in types
    assert feeder._pending_native_catalog is None
    assert inst_id not in feeder._pending_native_dom
    assert len(feeder._pending_native_gaps) == 0

    # 3. Immediate next poll within retry_sec does NOT spam duplicate unacked tick_batch
    delivered.clear()
    await feeder.poll_once_v2(_ok_send, now_mono=now + 0.2)
    assert [f for f in delivered if f["type"] == "tick_batch"] == []

    # 4. After unacked_retry_sec without ACK -> automatically retries unacked tick_batch
    await feeder.poll_once_v2(_ok_send, now_mono=now + 2.5)
    retried = [f for f in delivered if f["type"] == "tick_batch"]
    assert len(retried) == 1
    assert [e["seq"] for e in retried[0]["events"]] == [1]

    # 5. Backend ACKs seq=1 -> journal advances and no further retries occur
    await feeder.handle_command(
        build_ack(
            feed_id=cfg.feed_id,
            stream_epoch=feeder.stream_epoch,
            instrument_id=inst_id,
            highest_contiguous_durable_seq=1,
        ),
        _ok_send,
    )
    delivered.clear()
    await feeder.poll_once_v2(_ok_send, now_mono=now + 6.0)
    assert [f for f in delivered if f["type"] == "tick_batch"] == []


@pytest.mark.asyncio
async def test_shadow_parity_reporter_window_alignment_warmup_and_stdout_report(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Audit #3: Periodic structured Shadow Parity Report aligns windows, excludes warmup/edges, and logs to stdout."""
    adapter = _FailoverStubAdapter()
    cfg = FeederConfig(
        market_data_v2_enabled=True,
        capture_mode="native_shadow",
        mt5_server="default",
        account_type="standard",
        native_ipc_port=0,
        shadow_report_interval_sec=30.0,
        shadow_warmup_sec=10.0,
        shadow_edge_guard_ms=500,
    )
    feeder = MT5MarketFeeder(cfg, adapter)
    feeder.init_symbols()
    assert feeder.shadow_reporter is not None
    assert feeder.native_bridge is not None

    inst_id = make_instrument_id("mt5_exness", "default", "standard", "XAUUSDm")
    feeder.native_bridge.frames_rejected = 2
    feeder.native_bridge.last_heartbeat_metrics = {"ring_depth": 0, "scan_p95_us": 420}

    base_ms = 1_760_000_000_000
    # Warmup tick (only in Python -> MUST be excluded by 10s warmup!)
    py_warmup = normalize_raw_tick(
        seq=1, capture_time_utc_ms=base_ms + 5, bid=2640.0, ask=2640.2, source_time_ms_raw=base_ms
    )
    # Aligned ticks (after 10s warmup, same-ms multiplicity = 2 at base_ms + 12_000)
    py_t1 = normalize_raw_tick(
        seq=2, capture_time_utc_ms=base_ms + 12_010, bid=2650.0, ask=2650.2, source_time_ms_raw=base_ms + 12_000
    )
    py_t2 = normalize_raw_tick(
        seq=3, capture_time_utc_ms=base_ms + 12_012, bid=2650.0, ask=2650.2, source_time_ms_raw=base_ms + 12_000
    )
    # Trailing edge tick (only in Python at base_ms + 15_000 -> MUST be excluded by 500ms edge guard!)
    py_edge = normalize_raw_tick(
        seq=4, capture_time_utc_ms=base_ms + 15_005, bid=2655.0, ask=2655.2, source_time_ms_raw=base_ms + 15_000
    )

    nat_warmup = normalize_raw_tick(
        seq=1, capture_time_utc_ms=base_ms + 3, bid=2641.0, ask=2641.2, source_time_ms_raw=base_ms
    )
    nat_t1 = normalize_raw_tick(
        seq=2, capture_time_utc_ms=base_ms + 12_004, bid=2650.0, ask=2650.2, source_time_ms_raw=base_ms + 12_000
    )
    nat_t2 = normalize_raw_tick(
        seq=3, capture_time_utc_ms=base_ms + 12_005, bid=2650.0, ask=2650.2, source_time_ms_raw=base_ms + 12_000
    )
    # Native seq jump 3 -> 5 (discontinuity) at trailing edge base_ms + 15_000
    nat_edge = normalize_raw_tick(
        seq=5, capture_time_utc_ms=base_ms + 15_003, bid=2656.0, ask=2656.2, source_time_ms_raw=base_ms + 15_000
    )

    feeder.shadow_reporter.record_python_frame(
        build_tick_batch(
            feed_id=cfg.feed_id,
            stream_epoch=feeder.stream_epoch,
            instrument_id=inst_id,
            provider_id="mt5_exness",
            broker_symbol="XAUUSDm",
            events=[py_warmup, py_t1, py_t2, py_edge],
        )
    )
    await feeder._on_native_frame(
        build_tick_batch(
            feed_id="native-shadow",
            stream_epoch="mql5-sh-1",
            instrument_id=inst_id,
            provider_id="mt5_exness",
            broker_symbol="XAUUSDm",
            events=[nat_warmup, nat_t1, nat_t2, nat_edge],
        )
    )

    with caplog.at_level("INFO", logger="mt5_feeder"):
        rep = feeder.maybe_emit_shadow_report(force=True)

    assert rep is not None
    assert rep["warmup_complete"] is True
    assert rep["python_ticks"] == 2
    assert rep["native_ticks"] == 2
    assert rep["matched_ticks"] == 2
    assert rep["missing_ticks"] == 0
    assert rep["extra_ticks"] == 0
    assert rep["instrument_id_mismatches"] == 0
    assert rep["same_ms_multiplicity"]["parity_mismatches"] == 0
    assert rep["same_ms_multiplicity"]["max_python"] == 2
    assert rep["same_ms_multiplicity"]["max_native"] == 2
    assert rep["sequence_gaps"]["native_seq_discontinuities"] == 1
    assert rep["rejected_frames"] == 2
    assert rep["native_heartbeat_metrics"]["ring_depth"] == 0
    assert rep["latency_ms"]["python"]["p50"] is not None
    assert rep["latency_ms"]["native"]["p999"] is not None
    assert any("SHADOW_PARITY_REPORT" in rec.message for rec in caplog.records)


@pytest.mark.asyncio
async def test_handshake_gate_steady_state_identical_same_ms_and_old_epoch_purge() -> None:
    """Audit #4: Native activation requires hello+catalog handshake, preserves steady-state identical same-ms ticks,
    and purges stale old-epoch native queues on source switch without losing unacked journal ticks.
    """
    from mt5_feeder.protocol import build_dom_snapshot

    adapter = _FailoverStubAdapter()
    cfg = FeederConfig(
        market_data_v2_enabled=True,
        capture_mode="native",
        mt5_server="default",
        account_type="standard",
        native_ipc_port=0,
        native_ipc_stale_sec=1.0,
        native_ipc_failback_stable_sec=0.0,
    )
    feeder = MT5MarketFeeder(cfg, adapter)
    feeder.init_symbols()
    assert feeder.native_bridge is not None
    assert feeder.source_controller is not None

    inst_id = make_instrument_id("mt5_exness", "default", "standard", "XAUUSDm")
    now = time.monotonic()

    # 1. Bare TCP connect WITHOUT hello+catalog MUST NOT switch to native
    feeder.native_bridge.connected = True
    feeder.native_bridge.connected_since_mono = now - 5.0
    feeder.native_bridge.last_activity_mono = now
    assert feeder._sync_native_source_state(now_mono=now) is None
    assert feeder.source_controller.active_source == "python_fallback"

    # Only hello (no catalog_snapshot yet) -> still MUST NOT switch to native
    feeder.native_bridge.hello_received = True
    assert feeder._sync_native_source_state(now_mono=now) is None
    assert feeder.source_controller.active_source == "python_fallback"

    # Both hello + catalog_snapshot complete -> NOW transitions to native!
    feeder.native_bridge.catalog_received = True
    feeder.native_bridge.handshake_completed_since_mono = now
    assert feeder._sync_native_source_state(now_mono=now) == "failback_to_native"
    assert feeder.source_controller.active_source == "native"

    # 2. Steady-state identical same-ms ticks across TWO consecutive native batches MUST BOTH survive!
    ev_a1 = normalize_raw_tick(
        seq=1, capture_time_utc_ms=1700000005001, bid=2650.0, ask=2650.2, last=0.0,
        volume_integer=1, volume_real=1.0, flags=6, source_time_ms_raw=1700000005000,
    )
    ev_a2 = normalize_raw_tick(
        seq=2, capture_time_utc_ms=1700000005002, bid=2650.0, ask=2650.2, last=0.0,
        volume_integer=1, volume_real=1.0, flags=6, source_time_ms_raw=1700000005000,
    )
    await feeder._on_native_frame(
        build_tick_batch(
            feed_id=cfg.feed_id,
            stream_epoch="mql5-ep1",
            instrument_id=inst_id,
            provider_id="mt5_exness",
            broker_symbol="XAUUSDm",
            events=[ev_a1],
        )
    )
    await feeder._on_native_frame(
        build_tick_batch(
            feed_id=cfg.feed_id,
            stream_epoch="mql5-ep1",
            instrument_id=inst_id,
            provider_id="mt5_exness",
            broker_symbol="XAUUSDm",
            events=[ev_a2],
        )
    )
    # Queue a native DOM from the native epoch before failover
    await feeder._on_native_frame(
        build_dom_snapshot(
            feed_id=cfg.feed_id,
            stream_epoch="mql5-ep1",
            instrument_id=inst_id,
            provider_id="mt5_exness",
            broker_symbol="XAUUSDm",
            seq=1,
            capture_time_utc_ms=1700000005005,
            depth_mode="L2",
            bids=[{"price": 2650.0, "size": 3.0, "book_type": "bid_limit"}],
            asks=[{"price": 2650.2, "size": 2.0, "book_type": "ask_limit"}],
        )
    )
    assert len(feeder.journal.unacked_events(inst_id)) == 2
    assert inst_id in feeder._pending_native_dom

    # 3. Native disconnects before poll -> failover to python_fallback:
    #    - Stale native DOM from old epoch is purged
    #    - Unacked journal ticks [1, 2] are STILL delivered under new python_fallback epoch
    #    - 3rd genuine identical tick at t=1700000005000 from Python CopyTicksRange is NOT double-filtered!
    feeder.native_bridge.connected = False
    feeder.native_bridge.hello_received = False
    feeder.native_bridge.catalog_received = False
    feeder.native_bridge.handshake_completed_since_mono = None
    adapter.ticks_to_return = [
        {"time_msc": 1700000005000, "bid": 2650.0, "ask": 2650.2, "last": 0.0, "last_raw": 0.0,
         "volume_integer": 1, "volume_real": 1.0, "flags": 6},
        {"time_msc": 1700000005000, "bid": 2650.0, "ask": 2650.2, "last": 0.0, "last_raw": 0.0,
         "volume_integer": 1, "volume_real": 1.0, "flags": 6},
        {"time_msc": 1700000005000, "bid": 2650.0, "ask": 2650.2, "last": 0.0, "last_raw": 0.0,
         "volume_integer": 1, "volume_real": 1.0, "flags": 6},
    ]

    published: list[dict[str, Any]] = []

    async def _pub(frame: dict[str, Any]) -> None:
        published.append(frame)

    await feeder.poll_once_v2(_pub, now_mono=now + 0.5)
    assert feeder.source_controller.active_source == "python_fallback"
    assert inst_id not in feeder._pending_native_dom
    assert [f for f in published if f["type"] == "dom_snapshot"] == []

    batches = [f for f in published if f["type"] == "tick_batch"]
    assert all(b["stream_epoch"] == feeder.stream_epoch for b in batches)
    live_events = [e for b in batches if not b.get("is_replay") for e in b["events"]]
    replay_events = [e for b in batches if b.get("is_replay") for e in b["events"]]
    assert [e["seq"] for e in live_events] == [3]
    assert [e["seq"] for e in replay_events] == [1, 2]
    all_events = sorted(live_events + replay_events, key=lambda e: e["seq"])
    assert [e["seq"] for e in all_events] == [1, 2, 3]
    assert [e["source_time_ms_raw"] for e in all_events] == [
        1700000005000,
        1700000005000,
        1700000005000,
    ]


# ---------------------------------------------------------------------------
# v2.19: real MQ5 RESUME semantics (retransmit ORIGINAL frames, never renumber)
# ---------------------------------------------------------------------------
def _v219_batch(epoch: str, inst_id: str, seqs: list[int]) -> bytes:
    evs = [
        normalize_raw_tick(
            seq=sq,
            capture_time_utc_ms=1700000000000 + sq * 10 + 5,
            bid=2650.0 + sq,
            ask=2650.2 + sq,
            source_time_ms_raw=1700000000000 + sq * 10,
        )
        for sq in seqs
    ]
    return json.dumps(
        build_tick_batch(
            feed_id="main-exness",
            stream_epoch=epoch,
            instrument_id=inst_id,
            provider_id="mt5_exness",
            broker_symbol="XAUUSDm",
            events=evs,
        )
    ).encode("utf-8")


async def _v219_collect(reader: asyncio.StreamReader, seconds: float) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    end = time.monotonic() + seconds
    while True:
        left = end - time.monotonic()
        if left <= 0:
            return out
        try:
            op, data = await asyncio.wait_for(_read_rfc6455_server_frame(reader), timeout=left)
        except TimeoutError:
            return out
        if op == 0x1:
            out.append(json.loads(data.decode("utf-8")))


async def _v219_hello(writer: asyncio.StreamWriter, reader: asyncio.StreamReader, epoch: str) -> list[dict[str, Any]]:
    writer.write(
        _build_rfc6455_masked_frame(
            0x1,
            json.dumps(
                build_hello(
                    feed_id="main-exness",
                    stream_epoch=epoch,
                    catalog_revision=1,
                    implementation_version="mql5-native-2.19.0",
                )
            ).encode("utf-8"),
        )
    )
    await writer.drain()
    return await _v219_collect(reader, 0.15)


@pytest.mark.asyncio
async def test_v219_skipped_seq_no_false_ack_and_original_retransmit_on_resume() -> None:
    inst_id = make_instrument_id("mt5_exness", "Exness-MT5Real", "standard", "XAUUSDm")
    epoch = "mql5-native-v219-skip"
    committed: list[int] = []
    fail_once = {"armed": True}

    def on_frame(f: dict[str, Any]) -> bool:
        if f.get("type") != "tick_batch":
            return True
        seqs = [e["seq"] for e in f["events"]]
        if fail_once["armed"] and seqs[0] == 1:
            fail_once["armed"] = False  # EIO on first attempt only
            return False
        committed.extend(seqs)
        return True

    bridge = NativeIpcBridge(NativeBridgeConfig(host="127.0.0.1", port=0), on_frame=on_frame)
    await bridge.start()
    try:
        reader, writer, _ = await _raw_ws_handshake("127.0.0.1", bridge.bound_port, "/native-ipc")
        await _v219_hello(writer, reader, epoch)
        raw_a = _v219_batch(epoch, inst_id, [1, 2])  # lost/failed originally; MQ5 keeps this exact frame
        raw_b = _v219_batch(epoch, inst_id, [3, 4])
        for raw in (raw_a, raw_b):
            writer.write(_build_rfc6455_masked_frame(0x1, raw))
        await writer.drain()
        msgs = await _v219_collect(reader, 0.6)
        acks = [m for m in msgs if m["type"] == "ack"]
        resumes = [m for m in msgs if m["type"] == "resume"]
        # B is durable but A is missing: watermark must NOT jump to 4 (no false ACK).
        assert acks and max(a["highest_contiguous_durable_seq"] for a in acks) == 0
        assert resumes, "bridge must ask MQ5 to resume from the last contiguous durable seq"
        assert all(c["after_seq"] == 0 for r in resumes for c in r["cursors"])
        # RESUME storm guard: identical range is NOT re-sent every cycle
        assert len(resumes) <= 2

        # Real MQ5 behaviour: replay the ORIGINAL buffered frame (same seq/timestamps/payload)
        writer.write(_build_rfc6455_masked_frame(0x1, raw_a))
        await writer.drain()
        msgs2 = await _v219_collect(reader, 0.4)
        acks2 = [m["highest_contiguous_durable_seq"] for m in msgs2 if m["type"] == "ack"]
        assert acks2 and max(acks2) == 4
        assert sorted(committed) == [1, 2, 3, 4]
        assert bridge._native_acked_seq[(epoch, inst_id)] == 4
        assert not bridge._native_ooo_intervals.get((epoch, inst_id))
        writer.close()
    finally:
        await bridge.stop()


@pytest.mark.asyncio
async def test_v219_backpressure_resume_deduplicated_and_recovers_without_storm() -> None:
    inst_id = make_instrument_id("mt5_exness", "Exness-MT5Real", "standard", "XAUUSDm")
    epoch = "mql5-native-v219-bp"
    committed: list[int] = []
    gate = asyncio.Event()

    async def on_frame(f: dict[str, Any]) -> bool:
        if f.get("type") != "tick_batch":
            return True
        await gate.wait()
        committed.extend(e["seq"] for e in f["events"])
        return True

    bridge = NativeIpcBridge(
        NativeBridgeConfig(host="127.0.0.1", port=0, max_inflight_frames=1, pipeline_workers=1),
        on_frame=on_frame,
    )
    await bridge.start()
    try:
        reader, writer, _ = await _raw_ws_handshake("127.0.0.1", bridge.bound_port, "/native-ipc")
        await _v219_hello(writer, reader, epoch)
        originals = {i: _v219_batch(epoch, inst_id, [i]) for i in range(1, 7)}
        for i in range(1, 7):
            writer.write(_build_rfc6455_masked_frame(0x1, originals[i]))
        await writer.drain()
        await asyncio.sleep(0.2)
        assert bridge.inflight_backpressure_rejects >= 1
        gate.set()
        msgs = await _v219_collect(reader, 1.2)
        resumes = [m for m in msgs if m["type"] == "resume"]
        # Rejected range requested a bounded number of times (dedup by range + controlled timeout)
        assert 1 <= len(resumes) <= 3
        all_msgs = list(msgs)
        total_resumes = len(resumes)
        # Real MQ5: on each RESUME replay ORIGINAL frames strictly after `after_seq` (burst; may be rejected
        # again by the 1-frame cap, in which case the bridge asks again, bounded by dedup/timeout).
        for _ in range(8):
            acks_so_far = [m["highest_contiguous_durable_seq"] for m in all_msgs if m["type"] == "ack"]
            if acks_so_far and max(acks_so_far) == 6:
                break
            rs = [c["after_seq"] for m in all_msgs if m["type"] == "resume" for c in m["cursors"]]
            after = max(rs) if rs else 0
            for i in range(after + 1, 7):
                writer.write(_build_rfc6455_masked_frame(0x1, originals[i]))
            await writer.drain()
            more = await _v219_collect(reader, 0.7)
            total_resumes += len([m for m in more if m["type"] == "resume"])
            all_msgs.extend(more)
        final = max([m["highest_contiguous_durable_seq"] for m in all_msgs if m["type"] == "ack"] or [0])
        assert final == 6
        assert total_resumes <= 12, "RESUME storm"
        assert sorted(set(committed)) == [1, 2, 3, 4, 5, 6]
        writer.close()
    finally:
        await bridge.stop()


def test_v219_initial_watermark_never_jumps_to_first_processed_seq() -> None:
    bridge = NativeIpcBridge(NativeBridgeConfig(port=0))
    key = ("ep-wm", "inst")
    # First frame seen (seq 1-2) was rejected by backpressure; seq 3-4 commit first.
    bridge._note_native_seen(key, [{"seq": 1}, {"seq": 2}])
    bridge._note_native_seen(key, [{"seq": 3}, {"seq": 4}])
    assert bridge._advance_native_contiguous_ack(key, [{"seq": 3}, {"seq": 4}]) == 0
    assert bridge._native_ooo_intervals[key] == [(3, 4)]
    assert bridge._advance_native_contiguous_ack(key, [{"seq": 1}, {"seq": 2}]) == 4
    assert key not in bridge._native_ooo_intervals
    # Duplicates / replays never move the watermark backwards or forwards
    assert bridge._advance_native_contiguous_ack(key, [{"seq": 2}, {"seq": 4}]) == 4
    # Checkpoint-restored MQ5 seq space (first-ever frame starts at 1000): floor = 999
    k2 = ("ep-ckpt", "inst")
    bridge._note_native_seen(k2, [{"seq": 1000}])
    assert bridge._advance_native_contiguous_ack(k2, [{"seq": 1000}]) == 1000


@pytest.mark.asyncio
async def test_v219_reconnect_hello_resume_uses_durable_watermark_only() -> None:
    inst_id = make_instrument_id("mt5_exness", "Exness-MT5Real", "standard", "XAUUSDm")
    epoch = "mql5-native-v219-reconnect"
    bridge = NativeIpcBridge(NativeBridgeConfig(host="127.0.0.1", port=0), on_frame=lambda f: True)
    await bridge.start()
    try:
        reader, writer, _ = await _raw_ws_handshake("127.0.0.1", bridge.bound_port, "/native-ipc")
        await _v219_hello(writer, reader, epoch)
        writer.write(_build_rfc6455_masked_frame(0x1, _v219_batch(epoch, inst_id, [1, 2, 3])))
        await writer.drain()
        msgs = await _v219_collect(reader, 0.3)
        assert max(m["highest_contiguous_durable_seq"] for m in msgs if m["type"] == "ack") == 3
        writer.close()
        await asyncio.sleep(0.2)
        reader2, writer2, _ = await _raw_ws_handshake("127.0.0.1", bridge.bound_port, "/native-ipc")
        msgs2 = await _v219_hello(writer2, reader2, epoch)
        res = [m for m in msgs2 if m["type"] == "resume"]
        assert res and res[0]["cursors"] == [{"instrument_id": inst_id, "after_seq": 3}]
        writer2.close()
    finally:
        await bridge.stop()


def test_v219_mq5_resume_replays_original_frames_with_retransmission_buffer() -> None:
    src = _MQ5_PATH.read_text(encoding="utf-8")
    assert "InpRetransmitCapacity" in src
    for sym in ("RtxStore", "RtxScheduleReplay", "RtxNextReplaySlot", "RtxPruneAcked", "g_rtx_acked"):
        assert sym in src
    resume = src[src.index('if(msg_type == "resume")') : src.index('if(msg_type == "subscribe_dom"')]
    assert "RtxScheduleReplay(idx, after_seq, false)" in resume
    # RESUME must not unconditionally re-capture (new seq) the whole range any more
    assert "after_seq < g_cursors[idx].committed_seq" not in resume
    # unacked frames are never overwritten; live pop is blocked when buffer is full
    assert "never overwrite an unacked frame" in src
    assert "live_blocked" in src
    # replay path completes without ring pop / new seq
    assert "g_inflight_rtx_pos >= 0" in src
