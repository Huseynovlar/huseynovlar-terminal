"""Drain a single immutable worker epoch through the financial WSS."""

import asyncio
import hashlib
import json
import time
from urllib.parse import urlsplit

from websockets.asyncio.client import connect


async def replay(spool, endpoint, permit, lane="replay"):
    url = urlsplit(endpoint)
    if url.scheme != "wss" or url.username or url.password or url.query or url.fragment:
        raise ValueError("Expected a TLS financial endpoint without URL credentials")
    async with connect(
        endpoint,
        additional_headers={"Authorization": "Bearer " + permit, "X-Monitor-Scope": "investor-replay"},
        max_size=262144,
        open_timeout=10,
        close_timeout=5,
    ) as ws:
        resume = json.loads(await asyncio.wait_for(ws.recv(), timeout=15))
        connection, epoch = spool.owner
        if resume.get("type") != "resume" or resume.get("epoch") != epoch:
            raise ValueError("Unexpected financial stream")
        spool.resume_sequence(resume["seq"])
        # Resend even when the server reports a newer cursor: removal requires a matching event receipt.
        print(json.dumps({"metric": "monitor_queue", **spool.metrics()}), flush=True)
        while True:
            pending = spool.pending(limit=1)
            if not pending:
                if not spool.enqueue_next():
                    break
                continue
            for seq, event_id, payload in pending:
                frame = json.loads(payload)
                proof = frame["capture_proof"]
                index = frame["page_index"]
                delivery_id = hashlib.sha256(f"{proof}:{index}".encode()).hexdigest()
                frame.update(
                    schema_version=1,
                    type="deals.batch",
                    connection_id=connection,
                    epoch=epoch,
                    seq=seq,
                    event_id=delivery_id,
                )
                queued = spool.queue_time(seq)
                if queued is not None:
                    now_ms = time.time_ns() // 1000000
                    print(json.dumps({"metric": "monitor_queue_wait", "lane": lane, "at_ms": now_ms,
                                      "latency_ms": max(0, now_ms - queued)}), flush=True)
                started = time.monotonic_ns()
                await ws.send(json.dumps(frame, separators=(",", ":")))
                ack = json.loads(await asyncio.wait_for(ws.recv(), timeout=15))
                if (
                    ack.get("type"),
                    ack.get("connection_id"),
                    ack.get("epoch"),
                    ack.get("seq"),
                    ack.get("event_id"),
                ) != ("ack", connection, epoch, seq, delivery_id):
                    raise ValueError("Invalid financial receipt")
                elapsed = (time.monotonic_ns() - started) / 1000000
                spool.acknowledge(connection, epoch, seq, event_id)
                print(
                    json.dumps(
                        {
                            "metric": "monitor_ack",
                            "at_ms": time.time_ns() // 1000000,
                            "lane": lane,
                            "latency_ms": elapsed,
                            **spool.metrics(),
                        }
                    ),
                    flush=True,
                )


class SnapshotStream:
    def __init__(self):
        self.ws = None

    async def close(self):
        if self.ws is not None:
            await self.ws.close()
            self.ws = None

    async def publish(self, endpoint, permit, assignment, capture):
        frame = dict(capture, epoch=assignment["epoch"], connection_id=assignment["connection_id"])
        if self.ws is None:
            self.ws = await connect(
                endpoint,
                additional_headers={
                    "Authorization": "Bearer " + permit,
                    "X-Monitor-Scope": "investor-live",
                },
                open_timeout=10,
                close_timeout=5,
            )
            expected = "resume"
        else:
            await self.ws.send(json.dumps({"type": "session.renew", "permit": permit}))
            expected = "renewed"
        ws = self.ws
        reply = json.loads(await asyncio.wait_for(ws.recv(), 10))
        if reply.get("type") != expected or reply.get("epoch") != frame["epoch"]:
            raise ValueError("Snapshot session mismatch")
        await ws.send(json.dumps(frame, allow_nan=False))
        ack = json.loads(await asyncio.wait_for(ws.recv(), 10))
        if ack != {"type": "state.accepted", "captured_at_ms": capture["captured_at_ms"]}:
            raise ValueError("Snapshot receipt mismatch")

        print(
            json.dumps(
                {
                    "metric": "monitor_capture_ack",
                    "at_ms": time.time_ns() // 1000000,
                    "lane": "live",
                    "latency_ms": time.time_ns() / 1000000 - capture["captured_at_ms"],
                }
            ),
            flush=True,
        )
