"""Per-slot verifier. Mount the signing key and runtime-approved journal policy in this process only."""

import hashlib
import json
import os
import re
import secrets
import socketserver
import time
from datetime import datetime
from pathlib import Path
from uuid import UUID, uuid4

import jwt
from collector import investor_marker

DIRECTORY = Path("/run/monitor-verifier")
ASSIGNMENT = Path("/assignment/desired.json")
TERMINAL = Path("/slot/prefix/drive_c/monitor-terminal")


def authorize_records(lines, assignment, approval):
    login = assignment["login"]
    server = assignment["server"]
    auth = approval["authorization_record"].format(login=login, server=server)
    relevant = [line.split("\t")[-1].strip() for line in lines if line.split("\t")[-2:-1] == ["Network"]]
    # Only accept the exact sequence observed during the operator's build-specific acceptance.
    return relevant == [auth, f"'{login}': trading has been disabled - investor mode"] and investor_marker(lines, login)


class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        self.request.settimeout(3)
        try:
            message = json.loads(self.rfile.readline(4097))
            token = self.process(message)
            self.wfile.write(token.encode() + b"\n")
        except (KeyError, ValueError, OSError, TypeError):
            self.wfile.write(b"DENIED\n")

    def process(self, msg):
        row = json.loads(ASSIGNMENT.read_text())
        now = int(time.time())
        if (
            row["state"] != "RUNNING"
            or row["expires_at"] <= now
            or row["connection_id"] != msg["connection_id"]
            or row["epoch"] != msg["epoch"]
        ):
            raise ValueError("Assignment changed")
        policy = json.loads(Path("/run/secrets/runtime_approval").read_text())
        if "servers" in policy:
            policy = policy["servers"][row["server"]]
        if (
            policy["status"] != "ACCEPTED"
            or policy["valid_until"] <= now
            or (policy["server"], policy["company"]) != (row["server"], row["company"])
        ):
            raise ValueError("Runtime acceptance required")
        log_dirs = [p for p in TERMINAL.iterdir() if p.name.casefold() == "logs"]
        if len(log_dirs) > 1 or any(p.is_symlink() or not p.is_dir() for p in log_dirs):
            raise ValueError("Ambiguous terminal journal directory")
        # Wine may create Logs after the challenge begins. Pin the file identity once observed.
        day = datetime.now().strftime("%Y%m%d")
        journal = (log_dirs[0] if log_dirs else TERMINAL / "logs") / (day + ".log")
        if journal.is_symlink():
            raise ValueError("Unexpected terminal journal link")
        if msg["scope"] == "begin":
            with (TERMINAL / "terminal64.exe").open("rb") as handle:
                binary = hashlib.file_digest(handle, "sha256").hexdigest()
            if binary != policy["terminal_sha256"]:
                raise ValueError("Unreviewed terminal")
            stat = journal.stat() if journal.exists() else None
            nonce = secrets.token_hex(32)
            self.server.pending = (
                nonce,
                now,
                row["connection_id"],
                row["epoch"],
                day,
                stat.st_ino if stat else None,
                stat.st_size if stat else 0,
                {},
            )
            return nonce
        nonce, started, cid, epoch, journal_day, inode, offset, issued = self.server.pending
        scope = msg["scope"]
        stamp = msg.get("captured_at_ms", now * 1000 if scope == "verify-access" else started * 1000)
        if (
            scope not in {"verify-access", "investor-live", "investor-history", "investor-replay"}
            or type(stamp) is not int
            or not -999 <= now * 1000 - stamp <= 30000
            or stamp <= issued.get(scope, 0)
            or msg["challenge"] != nonce
            or (not issued and now - started > 60)
            or (cid, epoch, journal_day) != (row["connection_id"], row["epoch"], day)
            or (scope != "verify-access" and not re.fullmatch("[0-9a-f]{64}", msg["capture_digest"]))
        ):
            raise ValueError("Invalid session")
        with journal.open("rb") as handle:
            stat = os.fstat(handle.fileno())
            if (inode is not None and stat.st_ino != inode) or not 0 < stat.st_size - offset <= 131072:
                raise ValueError("Journal changed")
            handle.seek(offset)
            tail = handle.read(131073)
            if len(tail) > 131072 or not tail.endswith(b"\n\x00"):
                raise ValueError("Incomplete terminal journal")
            lines = tail.decode("utf-16-le").splitlines()
        if not authorize_records(lines, row, policy):
            raise ValueError("Read-only session unconfirmed")
        issued[scope] = stamp
        # Pin a journal created by the first login as well as a pre-existing one.
        if inode is None:
            self.server.pending = (nonce, started, cid, epoch, day, stat.st_ino, offset, issued)
        if scope == "verify-access":
            return "INVESTOR_VERIFIED"
        return jwt.encode(
            {
                "iss": os.environ["MT5_MONITOR_INSTALLATION"],
                "aud": "mt5-monitor-worker",
                "sub": str(UUID(row["worker_id"])),
                "jti": str(uuid4()),
                "iat": now,
                "exp": now + 30,
                "login": row["login"],
                "server": row["server"],
                "company": row["company"],
                "connection_id": cid,
                "epoch": epoch,
                "challenge": nonce,
                "scope": scope,
                "capture_digest": msg["capture_digest"],
            },
            Path("/run/secrets/financial_signer").read_bytes(),
            algorithm="EdDSA",
        )


if __name__ == "__main__":
    os.umask(0o077)
    from cryptography.hazmat.primitives import serialization

    key = serialization.load_pem_private_key(Path("/run/secrets/financial_signer").read_bytes(), password=None)
    public = key.public_key().public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo)
    (DIRECTORY / "public.pem").write_bytes(public)
    path = DIRECTORY / "service.sock"
    path.unlink(missing_ok=True)
    with socketserver.UnixStreamServer(str(path), Handler) as server:
        server.pending = None
        server.serve_forever()
