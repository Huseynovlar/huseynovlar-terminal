"""Feeder auto-recovery after Market Ingest restart (WS 1012) and native control-flush race."""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from typing import Any

import pytest

_REPO_ROOT = Path(__file__).resolve().parents[2]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from mt5_feeder.feeder import FeederConfig, MT5MarketFeeder  # noqa: E402

from tests.test_mt5_native_bridge import _FailoverStubAdapter  # noqa: E402


def _feeder(**kw: Any) -> MT5MarketFeeder:
    cfg = FeederConfig(
        market_data_v2_enabled=True,
        capture_mode="python_v2",
        mt5_server="Exness-MT5Real",
        account_type="standard",
        **kw,
    )
    f = MT5MarketFeeder(cfg, _FailoverStubAdapter())
    f.init_symbols()
    return f


@pytest.mark.asyncio
async def test_concurrent_native_gap_flush_no_empty_deque_and_each_gap_sent_once() -> None:
    f = _feeder()
    for i in range(20):
        f._pending_native_gaps.append(
            {"type": "gap", "instrument_id": "x", "from_seq": i, "stream_epoch": f.stream_epoch}
        )
    sent: list[int] = []

    async def _send(frame: dict[str, Any]) -> None:
        await asyncio.sleep(0)  # yield: lets the second flusher interleave
        sent.append(frame["from_seq"])

    await asyncio.gather(
        *[f._flush_native_control_frames_v2(_send, max_frames=256) for _ in range(4)]
    )
    assert sorted(sent) == list(range(20))  # none lost, none duplicated
    assert not f._pending_native_gaps


@pytest.mark.asyncio
async def test_flush_survives_queue_purged_during_send() -> None:
    f = _feeder()
    f._pending_native_gaps.append({"type": "gap", "from_seq": 1, "stream_epoch": f.stream_epoch})

    async def _send(_frame: dict[str, Any]) -> None:
        f._pending_native_gaps.clear()  # e.g. epoch transition purge while awaiting

    await f._flush_native_control_frames_v2(_send)  # must not raise IndexError


@pytest.mark.asyncio
async def test_reconnects_after_1012_and_cleans_old_tasks() -> None:
    import websockets

    conns: list[list[dict[str, Any]]] = []
    second_connected = asyncio.Event()

    async def handler(ws: Any) -> None:
        msgs: list[dict[str, Any]] = []
        conns.append(msgs)
        n = len(conns)
        try:
            if n == 1:
                await asyncio.wait_for(ws.recv(), 2)  # hello
                await ws.close(code=1012, reason="service restart")
                return
            second_connected.set()
            async for raw in ws:
                msgs.append(json.loads(raw))
        except Exception:  # noqa: BLE001
            pass

    async with websockets.serve(handler, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        f = _feeder(ws_url=f"ws://127.0.0.1:{port}", reconnect_min_sec=0.05, reconnect_max_sec=0.2)
        before = {t for t in asyncio.all_tasks()}
        run = asyncio.create_task(f.run_forever())
        try:
            await asyncio.wait_for(second_connected.wait(), 8)
            await asyncio.sleep(0.3)
            assert len(conns) == 2  # one reconnect, no storm
            assert any(m.get("type") == "hello" for m in conns[1])
        finally:
            f.stop()
            run.cancel()
            await asyncio.gather(run, return_exceptions=True)
        await asyncio.sleep(0.1)
        leaked = [
            t
            for t in asyncio.all_tasks()
            if t not in before and not t.done() and t is not asyncio.current_task()
        ]
        # websockets server internals may remain; no feeder coroutine may.
        assert not [t for t in leaked if "mt5_feeder" in repr(t.get_coro())]
