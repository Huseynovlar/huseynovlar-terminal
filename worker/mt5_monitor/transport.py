"""Drain a single immutable worker epoch through the financial WSS."""

import asyncio
import hashlib
import json
import time
from urllib.parse import urlsplit

from websockets.asyncio.client import connect


async def replay(spool, endpoint, permit, pages=()):
    url = urlsplit(endpoint)
    if url.scheme != "wss" or url.username or url.password or url.query or url.fragment:
        raise ValueError("Expected a TLS financial endpoint without URL credentials")
    async with connect(
        endpoint,
        additional_headers={"Authorization": "Bearer " + permit},
        max_size=262144,
        open_timeout=10,
        close_timeout=5,
    ) as ws:
        resume = json.loads(await asyncio.wait_for(ws.recv(), timeout=15))
        connection, epoch = spool.owner
        if resume.get("type") != "resume" or resume.get("epoch") != epoch:
            raise ValueError("Unexpected financial stream")
        # Resend even when the server reports a newer cursor: removal requires a matching event receipt.
        pages = iter(pages)
        lane = "replay"
        print(json.dumps({"metric": "monitor_queue", **spool.metrics()}), flush=True)
        while True:
            pending = spool.pending()
            if not pending:
                page = next(pages, None)
                if page is None:
                    break
                lane = "backfill"
                spool.append(hashlib.sha256(page).hexdigest(), page)
                continue
            for seq, event_id, payload in pending:
                delivery_id = hashlib.sha256(f"{seq}:{event_id}".encode()).hexdigest()
                frame = json.loads(payload)
                frame.update(
                    schema_version=1,
                    type="deals.batch",
                    connection_id=connection,
                    epoch=epoch,
                    seq=seq,
                    event_id=delivery_id,
                )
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
                    json.dumps({"metric": "monitor_ack", "lane": lane, "latency_ms": elapsed, **spool.metrics()}),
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
                    "lane": "live",
                    "latency_ms": time.time_ns() / 1000000 - capture["captured_at_ms"],
                }
            ),
            flush=True,
        )
