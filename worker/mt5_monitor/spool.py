"""One durable event stream per private worker database; replaceable snapshots bypass this queue."""

import hashlib
import sqlite3
import time
from contextlib import closing
from pathlib import Path


class Spool:
    def __init__(self, path: Path, connection_id: str, epoch: int, *, max_bytes: int):
        if epoch < 1 or max_bytes < 65536 or not connection_id:
            raise ValueError("Invalid spool configuration")
        self.path = path
        self.limit = max_bytes
        self.owner = (connection_id, epoch)
        with closing(self._open()) as db, db:
            db.execute(
                "CREATE TABLE IF NOT EXISTS stream (slot INTEGER PRIMARY KEY CHECK(slot=1), "
                "connection_id TEXT, epoch INTEGER, acknowledged INTEGER, last_seq INTEGER)"
            )
            db.execute(
                "CREATE TABLE IF NOT EXISTS pending (seq INTEGER PRIMARY KEY, event_id TEXT UNIQUE, "
                "payload BLOB NOT NULL, queued_at_ms INTEGER)"
            )
            db.execute(
                "CREATE TABLE IF NOT EXISTS captured (page INTEGER PRIMARY KEY, event_id TEXT, payload BLOB,"
                " queued_at_ms INTEGER, window_end INTEGER)"
            )
            if "queued_at_ms" not in {row[1] for row in db.execute("PRAGMA table_info(pending)")}:
                db.execute("ALTER TABLE pending ADD COLUMN queued_at_ms INTEGER")
            db.execute("INSERT OR IGNORE INTO stream VALUES (1, ?, ?, 0, 0)", self.owner)
            if db.execute("SELECT connection_id, epoch FROM stream").fetchone() != self.owner:
                raise ValueError("Spool ownership mismatch")

    @classmethod
    def resume(cls, path, connection_id, epoch, *, max_bytes):
        prior = epoch
        if path.exists():
            with closing(sqlite3.connect(path)) as db:
                row = db.execute("SELECT connection_id, epoch FROM stream WHERE slot=1").fetchone()
            if row is None or row[0] != connection_id or row[1] > epoch:
                raise ValueError("Invalid persisted stream")
            prior = row[1]
        spool = cls(path, connection_id, prior, max_bytes=max_bytes)
        if prior != epoch:
            spool.advance_epoch(epoch)
        return spool

    def _open(self):
        db = sqlite3.connect(self.path, isolation_level="IMMEDIATE")
        try:
            db.execute("PRAGMA synchronous=FULL")
            page_size = db.execute("PRAGMA page_size").fetchone()[0]
            db.execute(f"PRAGMA max_page_count={self.limit // page_size}")
            return db
        except Exception:
            db.close()
            raise

    def _check_owner(self, db):
        if db.execute("SELECT connection_id, epoch FROM stream").fetchone() != self.owner:
            raise ValueError("Spool ownership mismatch")

    def resume_sequence(self, committed):
        if type(committed) is not int or committed < 0:
            raise ValueError("Invalid server watermark")
        with closing(self._open()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            self._check_owner(db)
            acknowledged, last = db.execute("SELECT acknowledged,last_seq FROM stream").fetchone()
            if last == 0:
                db.execute("UPDATE stream SET acknowledged=?,last_seq=?", (committed, committed))
            elif not acknowledged <= committed <= last:
                raise ValueError("Server watermark conflicts with durable queue")

    def stage_window(self, payloads, end):
        """Make every signed page recoverable together, before opening the transport."""
        with closing(self._open()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            self._check_owner(db)
            if db.execute("SELECT 1 FROM captured LIMIT 1").fetchone():
                raise ValueError("History window already queued")
            queued = time.time_ns() // 1000000
            db.executemany(
                "INSERT INTO captured VALUES (?,?,?,?,?)",
                ((i, hashlib.sha256(page).hexdigest(), page, queued, end) for i, page in enumerate(payloads)),
            )

    def staged_end(self):
        with closing(self._open()) as db:
            self._check_owner(db)
            return db.execute("SELECT max(window_end) FROM captured").fetchone()[0]

    def enqueue_next(self):
        with closing(self._open()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            self._check_owner(db)
            row = db.execute("SELECT page,event_id,payload,queued_at_ms FROM captured ORDER BY page LIMIT 1").fetchone()
            if row is None:
                return False
            db.execute("DELETE FROM captured WHERE page=?", (row[0],))
            seq = db.execute("SELECT last_seq+1 FROM stream").fetchone()[0]
            db.execute("INSERT INTO pending VALUES (?,?,?,?)", (seq, *row[1:]))
            db.execute("UPDATE stream SET last_seq=?", (seq,))
            return True

    def append(self, event_id: str, payload: bytes) -> int:
        if not event_id or not payload:
            raise ValueError("Empty event")
        with closing(self._open()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            self._check_owner(db)
            prior = db.execute("SELECT seq, payload FROM pending WHERE event_id=?", (event_id,)).fetchone()
            if prior:
                if prior[1] != payload:
                    raise ValueError("Event identity conflict")
                return prior[0]
            seq = db.execute("SELECT last_seq+1 FROM stream").fetchone()[0]
            db.execute("INSERT INTO pending VALUES (?, ?, ?, ?)", (seq, event_id, payload, time.time_ns() // 1000000))
            db.execute("UPDATE stream SET last_seq=?", (seq,))
            return seq

    def advance_epoch(self, epoch: int):
        """Fence the old stream while retaining every unacknowledged event."""
        if epoch <= self.owner[1]:
            raise ValueError("Epoch must increase")
        with closing(self._open()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            current = db.execute("SELECT connection_id, epoch FROM stream").fetchone()
            if current != self.owner:
                raise ValueError("Spool ownership mismatch")
            rows = db.execute("SELECT event_id, payload, queued_at_ms FROM pending ORDER BY seq").fetchall()
            db.execute("DELETE FROM pending")
            db.executemany(
                "INSERT INTO pending (seq, event_id, payload, queued_at_ms) VALUES (?, ?, ?, ?)",
                [(number, *row) for number, row in enumerate(rows, 1)],
            )
            db.execute("UPDATE stream SET epoch=?, acknowledged=0, last_seq=?", (epoch, len(rows)))
        self.owner = (self.owner[0], epoch)

    def metrics(self):
        with closing(self._open()) as db:
            depth, known, oldest = db.execute(
                "SELECT COUNT(*), COUNT(queued_at_ms), MIN(queued_at_ms) FROM (SELECT queued_at_ms FROM pending "
                "UNION ALL SELECT queued_at_ms FROM captured)"
            ).fetchone()
        age = max(0, time.time_ns() // 1000000 - oldest) if oldest is not None and known == depth else None
        return {"queue_depth": depth, "oldest_unacked_ms": age, "spool_bytes": self.path.stat().st_size}

    def queue_time(self, seq):
        with closing(self._open()) as db:
            self._check_owner(db)
            row = db.execute("SELECT queued_at_ms FROM pending WHERE seq=?", (seq,)).fetchone()
            return row[0] if row else None

    def pending(self, limit: int = 100):
        if not 1 <= limit <= 1000:
            raise ValueError("Invalid replay limit")
        with closing(self._open()) as db:
            self._check_owner(db)
            return db.execute("SELECT seq,event_id,payload FROM pending ORDER BY seq LIMIT ?", (limit,)).fetchall()

    def acknowledge(self, connection_id: str, epoch: int, seq: int, event_id: str):
        """Consume a single authenticated, post-commit receipt in sequence."""
        if (connection_id, epoch) != self.owner:
            raise ValueError("Stale acknowledgement")
        with closing(self._open()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            self._check_owner(db)
            watermark = db.execute("SELECT acknowledged FROM stream").fetchone()[0]
            if seq <= watermark:
                return
            if (
                seq != watermark + 1
                or not db.execute("DELETE FROM pending WHERE seq=? AND event_id=?", (seq, event_id)).rowcount
            ):
                raise ValueError("Acknowledgement gap or identity mismatch")
            db.execute("UPDATE stream SET acknowledged=?", (seq,))
