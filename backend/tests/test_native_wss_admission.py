"""Native WSS admission must preserve independent monetary and identity checks."""

import json
import time
from uuid import uuid4

import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ed25519
from fastapi import HTTPException

from app.modules.mt5_monitor.ingress import authorize
from app.modules.mt5_monitor.ownership import NATIVE_KEY_ID, WSS_KEY_ID, wss_key
from app.modules.mt5_monitor.wss_admission import (
    TOTAL_FIELDS,
    StartAdmission,
    compare_peer_history,
    compare_snapshot,
    directory_admission,
    prepare_profile,
)


def make_reference():
    start = 1796688000
    deal = {
        "ticket": "9007199254740993", "time_msc": start * 1000 + 500,
        "profit": "12.50", "commission": "-0.10", "swap": "0", "fee": "-0.01",
    }
    open_item = {
        "ticket": "42", "symbol": "EURUSDc", "kind": 0, "digits": 5,
        "volume": "0.1", "price": "1.11000", "sl": "1.1", "tp": "1.2",
    }
    account = {"login": "321", "server": "Broker-Real", "currency": "USC"}
    totals = dict.fromkeys(TOTAL_FIELDS, "0")
    totals.update(balance="1250.50", equity="1255.50", profit="5", margin="10", margin_free="1245.50",
                  margin_level="12555")
    reference = {
        "schema_version": 1, **account, "currency_digits": 2, "from_utc": start, "until_utc": start + 86400,
        "captured_at_ms": time.time_ns() // 1_000_000, "totals": totals, "position_tickets": ["42"],
        "order_tickets": [], "positions": [open_item], "orders": [], "symbols": [],
        "fees": [{"ticket": deal["ticket"], "fee": deal["fee"]}],
    }
    submission = {
        "job": uuid4(), "statement_login": account["login"], "statement_server": account["server"],
        "statement_currency": account["currency"], "reference": reference, "deals": [dict(deal, fee=None)],
    }
    observed = {"from": start, "until": start + 86400, "currency": "USC", "deals": [deal]}
    snapshot = dict(totals, positions=[{
        "ticket": 42, "magic": None, "type": 0, "symbol": "EURUSDc",
        "volume": 0.1, "price_open": 1.11, "sl": 1.1, "tp": 1.2,
    }], orders=[])
    return submission, observed, account, snapshot


def test_account_and_financial_admission_without_magic():
    submission, observed, account, snapshot = make_reference()
    profile = prepare_profile(StartAdmission.model_validate(submission), json.dumps(observed), account)
    assert profile["anchor"]["count"] == 1
    assert len(profile["anchor"]["digest"]) == 64
    assert compare_snapshot(profile, snapshot) is None
    snapshot["positions"][0]["sl"] = 1.15
    assert compare_snapshot(profile, snapshot) == "MT5 and WSS open-item sl differs"
    entry = {"admission_id": str(uuid4()), "profile": profile, "revoked_reason": None}
    assert directory_admission(entry)["approved"] is False
    profile.update(approved_at_ms=1, expires_at_ms=0, build=6230)
    assert directory_admission(entry)["approved"] is True
    assert directory_admission(dict(entry, revoked_reason="HISTORY_CONFLICT")) is None


def test_same_window_history_cannot_duplicate_any_admitted_peer():
    anchor = {"from": 10, "until": 20, "digest": "first"}
    first = {"profile": {"anchor": anchor, "approved_at_ms": 1}, "desired": "STOPPED", "actual": "STOPPED",
             "captured_at_ms": None, "lease_expires": None}
    second = dict(first, profile={"anchor": dict(anchor, digest="second"), "approved_at_ms": 1},
                  desired="RUNNING", actual="LIVE", captured_at_ms=60_000, lease_expires=120)
    assert "duplicates" in compare_peer_history(anchor, [second, first], 60_000)
    assert compare_peer_history(dict(anchor, digest="third"), [second, first], 60_000) is None
    assert "requires fresh" in compare_peer_history(dict(anchor, digest="third"), [second, first], 100_000)


@pytest.mark.parametrize(
    ("field", "value", "reason"),
    [
        ("statement_login", "999", "identity and period"),
        ("statement_server", "Other-Real", "identity and period"),
        ("statement_currency", "USD", "identity and period"),
        ("reference_fee", "0", "fee differs"),
        ("wire_time", 1796687999999, "timestamp differs"),
    ],
)
def test_admission_rejects_different_reference(field, value, reason):
    submission, observed, account, _ = make_reference()
    if field == "reference_fee":
        submission["reference"]["fees"][0]["fee"] = value
    elif field == "wire_time":
        observed["deals"][0]["time_msc"] = value
    else:
        submission[field] = value
    with pytest.raises(HTTPException, match=reason) as denied:
        prepare_profile(StartAdmission.model_validate(submission), json.dumps(observed), account)
    assert denied.value.status_code == 422


def test_wss_key_is_account_scoped_and_cannot_authorize_credential_claims(test_settings):
    def public_key(key):
        return key.public_key().public_bytes(
            serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo,
        ).decode()

    assignment = ed25519.Ed25519PrivateKey.generate()
    wss = ed25519.Ed25519PrivateKey.generate()
    test_settings.mt5_monitor_enabled = True
    test_settings.mt5_monitor_installation = "test-terminal"
    test_settings.mt5_monitor_native_assignment_key = public_key(assignment)
    test_settings.mt5_monitor_native_wss_key = public_key(wss)
    now = int(time.time())
    trust = uuid4()
    claims = {
        "iss": "test-terminal", "aud": "mt5-monitor-worker", "sub": str(uuid4()),
        "jti": str(uuid4()), "connection_id": str(uuid4()), "epoch": 7, "iat": now, "exp": now + 60,
        "scope": "wss-observation", "login": "321", "server": "Broker-Real", "company": "Broker",
        "gateway_owner": "NATIVE", "account_mode": "REAL", "challenge": "a" * 64,
        "credential_claim": str(uuid4()), "investor_verified": True, "capture_digest": "b" * 64,
        "trust_id": str(trust),
    }

    def grant(key, kid, scope, **overrides):
        data = dict(claims, scope=scope, **overrides)
        token = jwt.encode(data, key, algorithm="EdDSA", headers={"kid": kid})
        return authorize({"authorization": f"Bearer {token}"}, "https", scope, test_settings)

    assert grant(wss, WSS_KEY_ID, "wss-observation").trust_id == trust
    for key, kid, scope, overrides in (
        (wss, WSS_KEY_ID, "credential", {}),
        (assignment, NATIVE_KEY_ID, "wss-observation", {}),
        (wss, WSS_KEY_ID, "wss-observation", {"trust_id": None}),
        (wss, WSS_KEY_ID, "investor-live", {"credential_claim": None}),
        (wss, WSS_KEY_ID, "investor-live", {"investor_verified": False}),
    ):
        with pytest.raises(HTTPException) as denied:
            grant(key, kid, scope, **overrides)
        assert denied.value.status_code == 403
    test_settings.mt5_monitor_native_wss_key = public_key(assignment)
    assert wss_key(test_settings) is None
