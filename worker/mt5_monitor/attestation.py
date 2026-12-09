"""Bind an independently attested demo capture to this slot and financial operation."""

import hashlib
import json
import time
from uuid import UUID

import jwt


def capture_digest(capture):
    raw = json.dumps(capture, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
    return hashlib.sha256(raw).hexdigest()


def verify_capture(token, key, installation, assignment, capture, challenge, scope):
    claims = jwt.decode(
        token,
        key,
        algorithms=["EdDSA"],
        issuer=installation,
        audience="mt5-monitor-worker",
        options={"require": ["iat", "exp", "jti", "sub", "scope", "challenge", "capture_digest"]},
    )
    UUID(claims["jti"])
    if not 0 < claims["exp"] - claims["iat"] <= 120 or not 0 <= time.time() * 1000 - capture["captured_at_ms"] <= 30000:
        raise ValueError("Expired capture")
    expected = {
        "scope": scope,
        "challenge": challenge,
        "capture_digest": capture_digest(capture),
        "sub": assignment["worker_id"],
        "login": assignment["login"],
        "server": assignment["server"],
        "company": assignment["company"],
        "connection_id": assignment["connection_id"],
        "epoch": assignment["epoch"],
    }
    if any(claims.get(field) != value for field, value in expected.items()):
        raise ValueError("Capture evidence mismatch")
