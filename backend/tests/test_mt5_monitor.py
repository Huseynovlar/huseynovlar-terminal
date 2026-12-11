import hashlib
import json
import os
import sqlite3
import time
from datetime import UTC, datetime
from types import SimpleNamespace
from uuid import uuid4

import jwt
import pytest
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from sqlalchemy import insert, select, update
from worker.mt5_monitor.probe import inspect_session
from worker.mt5_monitor.spool import Spool

from app.core.database import get_session_factory
from app.db.models import AuditLog, User
from app.modules.mt5_monitor.schema_v1 import broker_directory, connections, directory_candidates, metadata
from app.modules.mt5_monitor.vault import load_key, seal, unseal


def test_private_vault_bound_to_installation_connection_and_version(tmp_path):
    path = tmp_path / "key"
    path.write_bytes(os.urandom(32))
    path.chmod(0o644)
    with pytest.raises(ValueError):
        load_key(str(path))
    path.chmod(0o600)
    key = load_key(str(path))
    scope = {"installation": "test-install", "connection": "a", "version": 2}
    envelope = seal("synthetic-test-only", key, key_id="test", **scope)
    assert unseal(envelope, key, **scope) == b"synthetic-test-only"
    for field, value in (("installation", "other"), ("connection", "b"), ("version", 1)):
        with pytest.raises(InvalidTag):
            unseal(envelope, key, **{**scope, field: value})


def test_durable_replay_disk_full_and_fencing(tmp_path):
    def reopen():
        return Spool(tmp_path / "queue", "c", 1, max_bytes=65536)

    spool = reopen()
    assert spool.append("d1", b"x") == spool.append("d1", b"x") == 1
    with pytest.raises(ValueError):
        spool.append("d1", b"changed")
    with pytest.raises(sqlite3.OperationalError, match="full"):
        spool.append("too-large", bytes(100000))
    assert reopen().append("d2", b"y") == 2
    for args in (("other", 1, 1, "d1"), ("c", 2, 1, "d1"), ("c", 1, 2, "d2"), ("c", 1, 1, "wrong")):
        with pytest.raises(ValueError):
            spool.acknowledge(*args)
    assert reopen().pending() == [(1, "d1", b"x"), (2, "d2", b"y")]
    spool.acknowledge("c", 1, 1, "d1")
    reopen().acknowledge("c", 1, 1, "d1")
    assert reopen().pending() == [(2, "d2", b"y")]


def test_disabled_trading_cannot_prove_investor_rights(tmp_path):
    a = SimpleNamespace(
        login=123, server="Exness-Test", company="Demo", trade_mode=0, trade_allowed=False, trade_expert=False
    )
    t = SimpleNamespace(connected=True, path=tmp_path, data_path=tmp_path, trade_allowed=False, build=1)
    opts = dict(login=123, server=a.server, company=a.company, directory=tmp_path, demo_mode=0)
    assert inspect_session(a, t, **opts)["result"] == "READ_ONLY_UNVERIFIED"
    a.trade_allowed = True
    assert inspect_session(a, t, **opts)["result"] == "TRADE_ALLOWED"
    a.login += 1
    assert inspect_session(a, t, **opts)["result"] == "IDENTITY_MISMATCH"


async def test_monitor_control_plane(client, test_settings, tmp_path):
    path = "https://testserver/api/v1/accounts/monitoring"
    assert (await client.get(path)).status_code == 404
    user = await client.post(
        "/api/v1/auth/bootstrap",
        json={
            "username": "owner",
            "email": "fixture@example.org",
            "password": "FixtureOnly12345!",
            "display_name": "Fixture",
        },
    )
    token = user.json()["access_token"]
    headers = {"Authorization": "Bearer " + token, "Idempotency-Key": str(uuid4())}
    test_settings.mt5_monitor_enabled = True
    test_settings.mt5_monitor_installation = "fixture"
    test_settings.mt5_monitor_key_id = "test-key"
    test_settings.mt5_monitor_servers = "Exness-Test"
    test_settings.mt5_monitor_companies = {"Exness-Test": "Exness"}
    test_settings.mt5_monitor_native_server_modes = {"Exness-Test": "DEMO"}
    test_settings.mt5_monitor_native_assignment_key = Ed25519PrivateKey.generate().public_key().public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo,
    ).decode()
    test_settings.mt5_monitor_server_aliases = {"DemoAlias": "Exness-Test"}
    key = tmp_path / "kek"
    key.write_bytes(os.urandom(32))
    key.chmod(0o600)
    test_settings.mt5_monitor_kek_file = str(key)
    async with get_session_factory()() as db:
        await (await db.connection()).run_sync(metadata.create_all)
        await db.commit()
    registration = dict(login="101", name="Fixture", server="DemoAlias", investor_password="fixture-only")
    assert (await client.post(path, headers=headers, json=registration)).status_code == 422
    registration["account_mode"] = "DEMO"
    assert (await client.post(path.replace("https:", "http:"), headers=headers, json=registration)).status_code == 403
    invalid = await client.post(path, headers=headers, json={**registration, "login": "invalid"})
    assert invalid.status_code == 422 and "fixture-only" not in invalid.text
    result = await client.post(path, headers=headers, json=registration)
    assert result.status_code == 202, result.text
    assert (await client.post(path, headers=headers, json=registration)).json() == result.json()
    assert (await client.post(path, headers=headers, json={**registration, "name": "other"})).status_code == 409
    cid = result.json()["connection_id"]
    item, = (await client.get(f"{path}?view=terminal", headers=headers)).json()
    assert item["id"] == cid and item["account_id"] is None
    assert item["actual"] == "PROVISIONING" and item["desired"] == "RUNNING"
    assert item["financial"] is None and item["captured_at_ms"] is None
    assert item["broker"] == "Exness" and item["password_configured"] is True
    assert "fixture-only" not in str(item) and "credential" not in item
    status = await client.get(f"{path}/{cid}/status", headers=headers)
    assert status.json()["server"] == "Exness-Test"
    assert status.json()["actual"] == "PROVISIONING" and "credential" not in status.text
    async with get_session_factory()() as db:
        await db.execute(update(connections).where(connections.c.id == cid).values(actual="DIAGNOSTIC_OBSERVATION"))
        await db.commit()
    failed, = (await client.get(f"{path}?view=terminal", headers=headers)).json()
    assert failed["id"] == cid and failed["actual"] == "DIAGNOSTIC_OBSERVATION"
    assert failed["account_id"] is None and failed["financial"] is None and failed["access_status"] is None
    async with get_session_factory()() as db:
        await db.execute(update(User).where(User.username == "owner").values(role="OPERATOR"))
        await db.commit()
    assert (await client.get(f"{path}?view=terminal", headers=headers)).status_code == 200
    assert (await client.post(f"{path}/{cid}/stop", headers=headers)).status_code == 403
    assert (await client.post(path, headers=headers, json=registration)).status_code == 403
    async with get_session_factory()() as db:
        await db.execute(update(User).where(User.username == "owner").values(role="ADMIN"))
        await db.commit()
    for action, paused in (("pause-history", True), ("resume-history", False)):
        headers["Idempotency-Key"] = str(uuid4())
        assert (await client.post(f"{path}/{cid}/{action}", headers=headers)).status_code == 202
        state = (await client.get(f"{path}/{cid}/status", headers=headers)).json()
        assert state["desired"] == "RUNNING" and state["history_paused"] is paused
    for action in ("stop", "rotate", "start", "reconnect"):
        headers["Idempotency-Key"] = str(uuid4())
        body = {"investor_password": "replacement-fixture"} if action == "rotate" else None
        response = await client.post(f"{path}/{cid}/{action}", headers=headers, json=body)
        assert response.status_code == 202
    async with get_session_factory()() as db:
        await db.execute(update(connections).where(connections.c.id == cid).values(
            actual="DIAGNOSTIC_OBSERVATION", lease_owner=str(uuid4()), lease_expires=int(time.time()) + 30,
            native_credential_claim=str(uuid4()), native_session_binding="e" * 64,
        ))
        await db.commit()
    active, = (await client.get(f"{path}?view=terminal", headers=headers)).json()
    assert active["monitor_status"] == "DIAGNOSTIC_OBSERVATION" and "disconnect" in active["allowed_actions"]
    headers["Idempotency-Key"] = str(uuid4())
    response = await client.post(f"{path}/{cid}/disconnect", headers=headers)
    assert response.status_code == 202
    assert (await client.post(f"{path}/{cid}/disconnect", headers=headers)).json() == response.json()
    headers["Idempotency-Key"] = str(uuid4())
    assert (await client.post(f"{path}/{cid}/start", headers=headers)).status_code == 409
    stopped, = (await client.get(f"{path}?view=terminal", headers=headers)).json()
    assert stopped["actual"] == "STOPPED" and stopped["password_configured"] is False
    async with get_session_factory()() as db:
        row = (await db.execute(select(connections))).mappings().one()
        assert row["credential"] is None and row["epoch"] == 8
        assert all(row[field] is None for field in (
            "lease_owner", "lease_expires", "native_credential_claim", "native_session_binding",
        ))

    assert stopped["monitor_status"] == "DISCONNECTED"
    assert "delete" in stopped["allowed_actions"]
    headers["Idempotency-Key"] = str(uuid4())
    deleted = await client.post(f"{path}/{cid}/delete", headers=headers)
    assert deleted.status_code == 202
    assert (await client.post(f"{path}/{cid}/delete", headers=headers)).json() == deleted.json()
    assert (await client.get(f"{path}/{cid}/status", headers=headers)).status_code == 404
    async with get_session_factory()() as db:
        assert await db.scalar(select(AuditLog.id).where(
            AuditLog.resource_id == cid, AuditLog.action == "monitor.delete",
        )) is not None


async def test_native_directory_approval_modes_and_lease(client, test_settings, tmp_path):
    path = "https://testserver/api/v1/accounts/monitoring"
    operator = await client.post("/api/v1/auth/bootstrap", json={
        "username": "owner", "email": "fixture@example.org", "password": "FixtureOnly12345!",
    })
    headers = {"Authorization": "Bearer " + operator.json()["access_token"], "Idempotency-Key": str(uuid4())}
    signer = Ed25519PrivateKey.generate()
    test_settings.mt5_monitor_enabled = True
    test_settings.mt5_monitor_native_assignment_key = signer.public_key().public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
    ).decode()
    test_settings.mt5_monitor_installation = "fixture"
    test_settings.mt5_monitor_key_id = "fixture"
    test_settings.mt5_monitor_directory_tls_names = ["access.example.invalid", "other.example.invalid"]
    test_settings.mt5_monitor_servers = "Fixture-Exness"
    test_settings.mt5_monitor_companies = {"Fixture-Exness": "Fixture Exness"}
    key = tmp_path / "vault"
    key.write_bytes(os.urandom(32))
    key.chmod(0o600)
    test_settings.mt5_monitor_kek_file = str(key)
    async with get_session_factory()() as db:
        await (await db.connection()).run_sync(metadata.create_all)
        await db.execute(insert(directory_candidates).values(id=1, observed_at_ms=0, candidates=[]))
        await db.commit()
    broker = {
        "server": "Fixture-Exness", "company": "Fixture Exness", "account_mode": "DEMO",
        "aliases": ["Fixture-Alias"], "evidence_ref": "fixture-case",
        "endpoints": [{"address": "access.example.invalid:443", "tls_name": "access.example.invalid"}],
    }
    candidate = {"server": broker["server"], "metaquotes_demo_hint": False, "endpoints": broker["endpoints"]}
    now = int(time.time())
    discovery_claims = {
        "iss": "fixture", "aud": "mt5-monitor-worker", "sub": str(uuid4()), "iat": now, "exp": now + 30,
        "jti": str(uuid4()), "connection_id": str(uuid4()), "epoch": 1,
        "server": "", "login": "", "scope": "directory-candidates", "gateway_owner": "NATIVE", "account_mode": "DEMO",
    }

    async def publish(entry, offset, *, signed=False, tampered=False):
        payload = json.dumps({"observed_at_ms": now * 1000 + offset, "candidates": [entry]}).encode()
        claims = dict(discovery_claims)
        if signed:
            claims["capture_digest"] = hashlib.sha256(payload).hexdigest()
        if tampered:
            payload += b" "
        token = jwt.encode(claims, signer, algorithm="EdDSA", headers={"kid": "native-account-gateway"})
        return await client.post("https://testserver/api/v1/internal/mt5-monitor/directory-candidates",
                                 headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"},
                                 content=payload)

    assert (await publish(candidate, 0)).status_code == 204
    for mode in ("DEMO", "REAL"):
        data = {"server": broker["server"], "account_mode": mode}
        assert (await client.post(f"{path}/catalog/candidate", headers=headers, json=data)).json() == candidate
        assert (await client.post(f"{path}/discover", headers=headers, json=data)).status_code == 409
    for invalid in ("https://untrusted.example", "127.0.0.1", "169.254.169.254", "10.0.0.1"):
        assert (await client.post(f"{path}/discover", headers=headers, json={
            "server": invalid, "account_mode": "DEMO",
        })).status_code == 422
    lookup = {"server": "  fixture-alias  ", "account_mode": "DEMO"}
    assert (await client.post(f"{path}/discover", headers=headers, json=lookup)).status_code == 404
    for address, tls_name in (("127.0.0.1:443", "access.example.invalid"),
                              ("access.example.invalid:443", "untrusted.example.invalid")):
        assert (await client.put(f"{path}/catalog/approval", headers=headers, json={
            **broker, "endpoints": [{"address": address, "tls_name": tls_name}],
        })).status_code == 422
    for mode in ("DEMO", "REAL"):
        approval = await client.put(f"{path}/catalog/approval", headers=headers, json={**broker, "account_mode": mode})
        assert approval.status_code == 200, approval.text
        assert approval.json()["admitted"] == (mode == "DEMO")
    assert (await client.put(f"{path}/catalog/approval", headers=headers, json={
        **broker, "server": "Other-Fixture",
    })).status_code == 409
    entry, = (await client.get(f"{path}/catalog?account_mode=DEMO&q=alias", headers=headers)).json()["entries"]
    assert entry["verification"] == "OPERATOR_VERIFIED" and "endpoints" not in entry
    assert (await client.post(f"{path}/discover", headers=headers, json=lookup)).json() == entry
    real_lookup = {**lookup, "account_mode": "REAL"}
    assert (await client.post(f"{path}/discover", headers=headers, json=real_lookup)).status_code == 409
    test_settings.mt5_monitor_native_real_enabled = True
    assert (await client.post(f"{path}/discover", headers=headers, json=real_lookup)).status_code == 200
    response = await client.post(path, headers=headers, json={
        "login": "101", "server": "fixture-alias", "account_mode": "DEMO", "investor_password": "fixture-only",
    })
    assert response.status_code == 202, response.text
    assigned, = (await client.get(f"{path}?view=native", headers=headers)).json()
    assert assigned["id"] == response.json()["connection_id"] and assigned["endpoints"] == broker["endpoints"]
    assert assigned["server"] == broker["server"] and assigned["native_account_mode"] == "DEMO"
    assert (await client.get(path, headers=headers)).json() == []
    worker = str(uuid4())

    async def grant(scope, **overrides):
        now = int(time.time())
        token = jwt.encode({
            "iss": "fixture", "aud": "mt5-monitor-worker", "sub": worker, "iat": now, "exp": now + 30,
            "jti": str(uuid4()), "connection_id": assigned["id"], "epoch": assigned["epoch"],
            "server": assigned["server"], "login": assigned["login"], "scope": scope,
            "gateway_owner": "NATIVE", "account_mode": "DEMO", **overrides,
        }, signer, algorithm="EdDSA", headers={"kid": "native-account-gateway"})
        return await client.post(f"https://testserver/api/v1/internal/mt5-monitor/{scope}",
                                 headers={"Authorization": "Bearer " + token})

    leased = await grant("credential")
    assert leased.status_code == 200
    claim = leased.json()["credential_claim"]
    assert (await grant("credential", sub=str(uuid4()))).status_code == 409
    nonce = str(uuid4())
    assert (await grant("heartbeat", credential_claim=claim, jti=nonce)).status_code == 204
    assert (await grant("heartbeat", credential_claim=claim, jti=nonce)).status_code == 403
    async with get_session_factory()() as db:
        await db.execute(update(connections).where(connections.c.id == assigned["id"]).values(
            lease_expires=int(time.time()) - 1,
        ))
        await db.commit()
    assert (await grant("heartbeat", credential_claim=claim)).status_code == 410
    assert (await client.post(f"{path}/catalog/withdrawal", headers=headers, json=lookup)).status_code == 404
    assert (await client.post(f"{path}/catalog/withdrawal", headers=headers, json={
        "server": assigned["server"], "account_mode": "DEMO",
    })).status_code == 200
    assert (await grant("credential")).status_code == 403
    assert (await client.get(f"{path}?view=native", headers=headers)).json() == []
    inactive, = (await client.get(f"{path}?view=terminal", headers=headers)).json()
    assert inactive["epoch"] == assigned["epoch"] + 1
    assert inactive["account_id"] is None and inactive["financial"] is None
    assert inactive["monitor_status"] == "DIRECTORY_UNAVAILABLE"

    updated = {**candidate, "endpoints": [{"address": "8.8.8.8:443", "tls_name": "access.example.invalid"}]}
    unrelated = {**candidate, "endpoints": [{"address": "9.9.9.9:443", "tls_name": "other.example.invalid"}]}
    # A discovery hint from an old Gateway cannot update an approved binding.
    assert (await publish(updated, 1000)).status_code == 204
    async with get_session_factory()() as db:
        real_points = select(broker_directory.c.endpoints).where(broker_directory.c.account_mode == "REAL")
        assert await db.scalar(real_points) == broker["endpoints"]
    assert (await publish(updated, 2000, signed=True, tampered=True)).status_code == 403
    assert (await publish(unrelated, 2500, signed=True)).status_code == 204
    async with get_session_factory()() as db:
        assert await db.scalar(real_points) == broker["endpoints"]
    # Use the signed result issued after the operator's approval.
    assert (await publish(updated, 3000, signed=True)).status_code == 204
    async with get_session_factory()() as db:
        assert await db.scalar(real_points) == updated["endpoints"]
        demo_points = select(broker_directory.c.endpoints).where(broker_directory.c.account_mode == "DEMO")
        assert await db.scalar(demo_points) == broker["endpoints"]

    real = {**broker, "server": "Exness-MT5Real50", "account_mode": "REAL", "aliases": []}
    assert (await client.put(f"{path}/catalog/approval", headers=headers, json=real)).status_code == 200
    headers["Idempotency-Key"] = str(uuid4())
    registered = await client.post(path, headers=headers, json={
        "login": "202", "server": real["server"], "broker_id": "EXNESS", "account_mode": "REAL",
        "investor_password": "fixture-only",
    })
    assert registered.status_code == 202, registered.text
    item, = (await client.get(f"{path}?view=native", headers=headers)).json()
    assert item["id"] == registered.json()["connection_id"]
    assert (item["gateway_owner"], item["native_account_mode"]) == ("NATIVE", "REAL")
    assert (await client.get(f"{path}/financial-snapshot", headers=headers)).json() == {"accounts": []}
    test_settings.mt5_monitor_servers += ",Conflicting-Server"
    test_settings.mt5_monitor_native_server_modes = {"Conflicting-Server": "REAL"}
    test_settings.mt5_monitor_companies["Conflicting-Server"] = "Fixture Exness"
    test_settings.mt5_monitor_server_aliases = {real["server"].lower(): "Conflicting-Server"}
    assert (await client.post(f"{path}/discover", headers=headers, json={
        "server": real["server"], "account_mode": "REAL",
    })).status_code == 409


def test_slot_reconciliation_and_expired_assignment(tmp_path):
    import json

    from worker.mt5_monitor.manager import reconcile
    from worker.mt5_monitor.supervisor import desired

    cid = str(uuid4())
    directory = tmp_path / "slot-01"
    directory.mkdir()
    row = {"id": cid, "epoch": 1, "desired": "RUNNING"}
    overflow = {**row, "id": str(uuid4())}
    reports = []
    assert reconcile(tmp_path, 1, [row, overflow], report_waiting=reports.append) == 1
    assert reports == [overflow]
    reports.clear()
    assert reconcile(tmp_path, 1, [row, {**overflow, "actual": "WAITING_CAPACITY"}], report_waiting=reports.append) == 1
    assert reports == []
    assignment = directory / "desired.json"
    assert desired(assignment) == (cid, 1)
    assert reconcile(tmp_path, 1, [{**row, "epoch": 2}]) == 0
    assert desired(assignment) == (cid, 2)
    doc = json.loads(assignment.read_text())
    assignment.write_text(json.dumps({**doc, "expires_at": 1}))
    assert desired(assignment) is None
    reconcile(tmp_path, 1, [])
    assert desired(assignment) is None
    assert (directory / "owner").read_text() == cid


def test_monitor_half_open_history_window_and_ipc_failure():
    from datetime import UTC, datetime, timedelta

    from worker.mt5_monitor.history import read_deals

    start = datetime(2026, 1, 1, tzinfo=UTC)
    end = start + timedelta(seconds=1)

    def fixture(ticket, when):
        return SimpleNamespace(
            ticket=ticket,
            time_msc=int(when.timestamp() * 1000),
            type=0,
            entry=1,
            order=1,
            position_id=2,
            magic=0,
            symbol="XAU.s",
            profit=1.25,
            fee=0,
            commission=0,
        )

    terminal = SimpleNamespace(history_deals_get=lambda *_: [fixture(3, end), fixture(2, start), fixture(1, start)])
    events = read_deals(terminal, start, end)
    assert [e.mt5_deal_ticket for e in events] == [1, 2]
    assert events[0].ledger_components.profit == "1.25" and events[0].ledger_components.swap is None
    terminal.history_deals_get = lambda *_: None
    with pytest.raises(RuntimeError):
        read_deals(terminal, start, end)


def test_spool_epoch_transition_retains_unacknowledged_events(tmp_path):
    spool = Spool(tmp_path / "queue", "connection", 1, max_bytes=65536)
    spool.append("first", b"one")
    spool.append("second", b"two")
    spool.acknowledge("connection", 1, 1, "first")
    stale = Spool(tmp_path / "queue", "connection", 1, max_bytes=65536)
    spool.advance_epoch(2)
    assert spool.pending() == [(1, "second", b"two")]
    with pytest.raises(ValueError):
        stale.advance_epoch(3)
    with pytest.raises(ValueError):
        spool.acknowledge("connection", 1, 1, "second")
    assert Spool(tmp_path / "queue", "connection", 2, max_bytes=65536).pending() == [(1, "second", b"two")]


def test_history_checkpoint_advances_only_after_durable_enqueue(tmp_path):
    from datetime import UTC, datetime, timedelta

    from worker.mt5_monitor.history import sync_window

    start = datetime(2026, 1, 1, tzinfo=UTC)
    end = start + timedelta(minutes=1)
    event = SimpleNamespace(
        ticket=1,
        time_msc=int(start.timestamp() * 1000),
        type=0,
        entry=1,
        order=1,
        position_id=1,
        magic=0,
        symbol="EURUSD",
        profit=1,
        fee=0,
        commission=0,
        swap=0,
    )
    terminal = SimpleNamespace(history_deals_get=lambda *_: [event])
    checkpoint = tmp_path / "checkpoint.json"
    spool = Spool(tmp_path / "spool", "account", 1, max_bytes=65536)
    assert sync_window(terminal, spool, checkpoint, start, end) == 1
    saved = checkpoint.read_text()
    assert len(spool.pending()) == 1
    terminal.history_deals_get = lambda *_: None
    with pytest.raises(RuntimeError):
        sync_window(terminal, spool, checkpoint, end, end + timedelta(minutes=1))
    assert checkpoint.read_text() == saved


def test_investor_marker_requires_terminal_network_record_for_exact_login():
    from worker.mt5_monitor.collector import investor_marker

    message = "'42': trading has been disabled - investor mode"
    assert investor_marker(["AB\t0\t12:00:00\tNetwork\t" + message], 42)
    assert not investor_marker(["AB\t0\t12:00:00\tExpert\t" + message], 42)
    assert not investor_marker(["AB\t0\t12:00:00\tNetwork\t" + message], 4)
    assert not investor_marker([message], 42)


def test_assignment_signer_cannot_authorize_live_data(test_settings):
    import time

    import jwt
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
    from fastapi import HTTPException

    from app.modules.mt5_monitor.ingress import authorize

    assignment = Ed25519PrivateKey.generate()
    verifier = Ed25519PrivateKey.generate()
    test_settings.mt5_monitor_enabled = True
    test_settings.mt5_monitor_installation = "installation"
    test_settings.mt5_monitor_assignment_key = (
        assignment.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo).decode()
    )
    native_assignment = Ed25519PrivateKey.generate()
    test_settings.mt5_monitor_native_assignment_key = (
        native_assignment.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo).decode()
    )
    test_settings.mt5_monitor_verifier_key = (
        verifier.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo).decode()
    )
    now = int(time.time())
    claims = dict(
        iss="installation",
        aud="mt5-monitor-worker",
        sub=str(uuid4()),
        jti=str(uuid4()),
        iat=now,
        exp=now + 30,
        login="123",
        server="fixture",
        epoch=1,
        connection_id=str(uuid4()),
        scope="investor-live",
    )
    with pytest.raises(HTTPException):
        authorize(
            {"authorization": "Bearer " + jwt.encode(claims, assignment, algorithm="EdDSA")},
            "wss",
            "investor-live",
            test_settings,
        )
    grant = authorize(
        {"authorization": "Bearer " + jwt.encode(claims, verifier, algorithm="EdDSA")},
        "wss",
        "investor-live",
        test_settings,
    )
    assert grant.scope == "investor-live"
    native_claims = dict(
        claims, gateway_owner="NATIVE", account_mode="DEMO", investor_verified=True,
        credential_claim=str(uuid4()), company="fixture", challenge="a" * 64, capture_digest="b" * 64,
    )
    native_headers = {"authorization": "Bearer " + jwt.encode(native_claims, verifier, algorithm="EdDSA")}
    with pytest.raises(HTTPException) as denied:
        authorize(native_headers, "wss", "investor-live", test_settings)
    assert denied.value.status_code == 403
    test_settings.mt5_monitor_native_financial_enabled = True
    assert authorize(native_headers, "wss", "investor-live", test_settings).gateway_owner == "NATIVE"


async def test_snapshot_reuses_canonical_account_and_preserves_bridge(client, test_settings, monkeypatch):
    import time

    from fastapi import HTTPException
    from sqlalchemy import func, insert

    from app.db.models import EquitySnapshot, ExnessProfile, OpenPositionLive, PendingCommand, TradingAccount
    from app.modules.ingest import router as bridge
    from app.modules.mt5_monitor import ingress

    cid = uuid4()
    owner = uuid4()
    now = int(time.time())
    permit = ingress.Permit(
        connection_id=cid,
        sub=owner,
        jti=uuid4(),
        epoch=1,
        iat=now,
        exp=now + 60,
        scope="investor-live",
        login="123",
        server="fixture",
    )
    test_settings.mt5_monitor_profile_id = "profile"
    test_settings.mt5_monitor_enabled = True
    monkeypatch.setattr(bridge, "get_settings", lambda: test_settings)
    operator = await client.post(
        "/api/v1/auth/bootstrap",
        json={"username": "owner", "email": "monitor@example.org", "password": "FixtureOnly12345!"},
    )
    headers = {"Authorization": "Bearer " + operator.json()["access_token"]}

    async def broadcast(*args):
        pass

    monkeypatch.setattr(ingress.ws_hub, "broadcast_entity_changed", broadcast)
    async with get_session_factory()() as db:
        await (await db.connection()).run_sync(metadata.create_all)
        db.add(ExnessProfile(id="profile", name="Fixture"))
        await db.execute(
            insert(connections).values(
                id=str(cid),
                name="Fixture",
                login="123",
                server="fixture",
                actual="AUTHENTICATING",
                desired="RUNNING",
                epoch=1,
                credential_version=1,
                credential={"fixture": True},
            )
        )
        await ingress.claim(db, permit)
        await db.commit()
        snapshot = ingress.LiveSnapshot(
            type="account.state",
            connection_id=cid,
            epoch=1,
            captured_at_ms=now * 1000,
            currency="USC",
            is_demo=False,
            leverage=100,
            balance="100",
            equity="110",
            credit="0",
            profit="10",
            margin="5",
            margin_free="105",
            margin_level="2200",
            orders=[
                dict(ticket=57, symbol="EURUSD", type=2, state=1, price_open=1, volume_current=0.1, time_expiration=0)
            ],
            positions=[
                dict(
                    ticket=42,
                    type=0,
                    magic=0,
                    symbol="EURUSD",
                    volume=0.1,
                    price_open=1,
                    price_current=1.1,
                    sl=0,
                    tp=0,
                    swap=0,
                    profit=10,
                    time=now,
                    comment="",
                )
            ],
        )
        await ingress.accept_snapshot(db, permit, snapshot, test_settings)
        account = (await db.scalars(select(TradingAccount))).one()
        assert account.last_balance == 100 and account.currency_divisor == 100
        assert await db.scalar(select(func.count()).select_from(OpenPositionLive)) == 1
        equity = (await db.scalars(select(EquitySnapshot).where(EquitySnapshot.account_id == account.id))).one()
        assert (equity.balance_usd, equity.equity_usd, equity.open_positions_count) == (1, 1.1, 1)
        with pytest.raises(HTTPException, match="Stale"):
            await ingress.accept_snapshot(db, permit, snapshot, test_settings)
        account.api_key_prefix = "bridge-key"
        await db.commit()
        await ingress.accept_snapshot(
            db,
            permit,
            snapshot.model_copy(update={"captured_at_ms": now * 1000 + 1, "balance": "999", "positions": []}),
            test_settings,
        )
        await db.refresh(account)
        assert account.last_balance == 100
        assert await db.scalar(select(func.count()).select_from(TradingAccount)) == 1
        assert await db.scalar(select(func.count()).select_from(OpenPositionLive)) == 1
        await db.execute(update(connections).where(connections.c.id == str(cid)).values(
            source_override="MT5_MONITORING",
        ))
        command = PendingCommand(account_id=account.id, command="CLOSE_ALL")
        db.add(command)
        await db.commit()
        secondary = bridge.SnapshotPayload(
            balance=999, equity=999, terminal_connected=True, sent_at_msc=time.time_ns() // 1_000_000,
            open_positions=[],
        )
        result = await bridge.ingest_snapshot(secondary, account, db)
        assert [item["id"] for item in result["pending_commands"]] == [command.id]
        assert (await bridge.ingest_snapshot(secondary, account, db))["pending_commands"] == []
        await db.refresh(account)
        assert account.last_balance == 100
        assert await db.scalar(select(func.count()).select_from(OpenPositionLive)) == 1
        assert await db.scalar(select(func.count()).select_from(EquitySnapshot)) == 1
        await db.execute(update(connections).where(connections.c.id == str(cid)).values(source_override=None))
        await db.commit()

    async def get(path):
        response = await client.get("/api/v1/" + path, headers=headers)
        assert response.status_code == 200, response.text
        return response.json()

    summary = await get("accounts/summary?env=live")
    assert summary["accounts_count"] == 1 and summary["active_robots_count"] == 0
    assert summary["total_balance_usd"] == 1 and summary["total_equity_usd"] == 1.1
    assert summary["open_positions_count"] == 1
    assert summary["accounts"][0]["id"] == account.id
    cards = await get("accounts?env=live")
    assert [card["id"] for card in cards] == [account.id]
    saved = (await get("accounts/monitoring/financial-snapshot"))["accounts"]
    assert len(saved) == 1 and saved[0]["balance_usd"] == 1
    assert saved[0]["positions"][0]["position_ticket"] == 42
    detail = await get("accounts/" + account.id)
    assert [order["ticket"] for order in detail["pending_orders"]] == [57]
    assert detail["last_balance_usd"] == 1 and detail["mt5_login"] == "123"

    # Add an independent manual account to the same installation and query the
    # contracts consumed by the screens after the dual-source observation above.
    second = uuid4()
    second_permit = permit.model_copy(update={"connection_id": second, "login": "456", "jti": uuid4()})
    async with get_session_factory()() as db:
        await db.execute(insert(connections).values(
            id=str(second), name="Manual", login="456", server="fixture", actual="AUTHENTICATING",
            desired="RUNNING", epoch=1, credential_version=1, credential={"fixture": True},
        ))
        await ingress.claim(db, second_permit)
        await ingress.accept_snapshot(db, second_permit, snapshot.model_copy(update={
            "connection_id": second, "currency": "USD", "balance": "2", "equity": "3", "profit": "1",
            "positions": [], "orders": [],
        }), test_settings)
    combined = await get("accounts/summary?env=live")
    assert (combined["accounts_count"], combined["active_robots_count"]) == (2, 0)
    assert (combined["total_balance_usd"], combined["total_equity_usd"]) == (3, 4.1)
    overview = await get("analytics/overview?env=live")
    assert overview["portfolio"]["total_balance_usd"] == combined["total_balance_usd"]
    dashboard = await get("analytics/home-summary?env=live")
    assert dashboard["kpis"]["total_equity_usd"] == combined["total_equity_usd"]
    treasury = await get("analytics/treasury?env=live")
    assert treasury["summary"]["working_capital_usd"] == combined["total_equity_usd"]
    positions = await get("journal/positions?symbol=EURUSD")
    assert [(p["account_id"], p["position_ticket"], p["sl"], p["tp"]) for p in positions] == [
        (account.id, 42, 0, 0)
    ]
    assert (await get("pro-analytics/port-risk?env=live"))["symbols"] == ["EURUSD"]
    snapshot_accounts = (await get("accounts/monitoring/financial-snapshot"))["accounts"]
    assert len(snapshot_accounts) == len({row["account_id"] for row in snapshot_accounts}) == 2
    registrations = {r["id"]: r for r in await get("accounts/monitoring")}
    assert registrations[str(cid)]["account_id"] == account.id
    assert registrations[str(cid)]["primary_source"] == "TRADING_BRIDGE"
    assert registrations[str(cid)]["bridge_available"] is True
    assert registrations[str(cid)]["financial"] is None
    monitor = registrations[str(second)]
    assert monitor["account_id"] and monitor["account_id"] != account.id
    assert monitor["primary_source"] == "MT5_MONITORING"
    assert monitor["financial"]["balance_usd"] == 2 and monitor["financial"]["today_pnl_usd"] is None
    start_of_day = datetime.fromtimestamp(now, UTC).replace(hour=0, minute=0, second=0, microsecond=0)
    async with get_session_factory()() as db:
        await db.execute(update(connections).where(connections.c.id == str(second)).values(
            history_from=int(start_of_day.timestamp()), history_until=now + 1,
        ))
        await db.commit()
    history_current = next(r for r in await get("accounts/monitoring") if r["id"] == str(second))
    assert history_current["financial"]["today_pnl_usd"] == 1
    for row in snapshot_accounts:
        for field in ("accounts_count", "total_equity_usd", "total_balance_usd", "open_positions_count"):
            assert row["portfolio"][field] == combined[field]
    assert sum(row["balance_usd"] for row in snapshot_accounts) == combined["total_balance_usd"]

    # A posting without a booked FX rate must survive storage and every historical read.
    from app.db.models import BalanceOperation, Deal
    from app.modules.analytics.router import _serialize_deal

    async with get_session_factory()() as db:
        foreign = await db.scalar(select(TradingAccount).where(TradingAccount.mt5_login == "456"))
        foreign.currency = "EUR"
        fields = dict(time_msc=now * 1000, entry_type=1, order_ticket=9, position_id=9, magic_number=0,
                      symbol="EURUSD", volume="1", price="1.1",
                      ledger_components=dict(profit="10", commission="-1", swap="0", fee="0"))
        for ticket, kind in [(201, 0), (202, 2)]:
            await ingress.project_history(db, foreign, ingress.MonitorDeal(mt5_deal_ticket=ticket, deal_type=kind,
                                                                          **fields))
        await db.commit()
        trade = await db.scalar(select(Deal).where(Deal.mt5_deal_ticket == 201))
        operation = await db.scalar(select(BalanceOperation).where(BalanceOperation.mt5_deal_ticket == 202))
        assert (trade.net_profit, trade.currency_snapshot, trade.net_profit_usd) == (9, "EUR", None)
        assert (operation.amount, operation.currency_snapshot, operation.amount_usd) == (10, "EUR", None)
        assert _serialize_deal(trade, {foreign.id: foreign}, {})["profit_usd"] is None
    markers = await get("charts/markers/EURUSD?account_id=" + foreign.id)
    assert markers["trades"][0]["pnl_usd"] is None
    marker = markers["deals"][0]
    assert (marker["net_profit"], marker["currency"], marker["net_profit_usd"]) == (9, "EUR", None)
    fund = await get("analytics/treasury?env=live")
    assert fund["summary"]["total_deposited_usd"] is None and fund["operations"][0]["amount_usd"] is None
    journal = await get("journal/trades?account_id=" + foreign.id)
    assert journal["trades"][0]["native_net_by_currency"] == {"EUR": 9}
    assert journal["trades"][0]["net_pnl_usd"] is None and journal["summary"]["net_pnl_usd"] is None
    assert (await get("accounts/summary?env=live"))["pnl_today_usd"] is None
    assert (await get("analytics/home-summary?env=live"))["kpis"]["today_pnl_usd"] is None
    assert (await get("analytics/overview?env=live"))["metrics"]["net_pnl_usd"] is None
    assert (await get("accounts/" + foreign.id))["closed_deals"][0]["net_profit_usd"] is None

    import csv
    import io

    from openpyxl import load_workbook

    csv_response = await client.get("/api/v1/analytics/statement.csv", headers=headers)
    csv_row = next(csv.DictReader(io.StringIO(csv_response.content.decode("utf-8-sig"))))
    assert csv_row["Currency"] == "EUR" and csv_row["Net Profit (USD)"] == "" and float(csv_row["Native Net"]) == 9
    workbook_response = await client.get("/api/v1/analytics/statement.xlsx", headers=headers)
    book = load_workbook(io.BytesIO(workbook_response.content), read_only=True)
    try:
        for sheet, native, dollars, amount in [("Deals", "Native Net", "Net PnL (USD)", 9),
                                                ("Treasury", "Amount (Native)", "Amount (USD)", 10)]:
            labels, values = list(book[sheet].values)
            exported = dict(zip(labels, values, strict=True))
            assert exported[native] == amount and exported[dollars] is None and exported["Currency"] == "EUR"
    finally:
        book.close()


@pytest.mark.parametrize("fresh", [False, True])
def test_runtime_verifier_rejects_stale_journal_and_reconnect(tmp_path, monkeypatch, fresh):
    import importlib
    import json
    import time
    from datetime import datetime
    from pathlib import Path

    import jwt
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    monkeypatch.syspath_prepend(str(Path(__file__).parents[2] / "worker" / "mt5_monitor"))
    verifier = importlib.import_module("verifier")
    now = int(time.time())
    cid = str(uuid4())
    worker = str(uuid4())
    assignment = {
        "state": "RUNNING",
        "expires_at": now + 30,
        "connection_id": cid,
        "epoch": 1,
        "company": "Demo",
        "server": "Fixture",
        "login": "123",
        "worker_id": worker,
    }
    (tmp_path / "desired.json").write_text(json.dumps(assignment))
    monkeypatch.setattr(verifier, "ASSIGNMENT", tmp_path / "desired.json")
    monkeypatch.setattr(verifier, "TERMINAL", tmp_path)
    monkeypatch.setenv("MT5_MONITOR_INSTALLATION", "fixture")
    (tmp_path / "terminal64.exe").write_bytes(b"test")
    journal = tmp_path / "Logs" / (datetime.now().strftime("%Y%m%d") + ".log")
    auth = "'123': authorized on Fixture"
    marker = "'123': trading has been disabled - investor mode"
    lines = ("A\t0\t12:00\tNetwork\t" + auth + "\r\nA\t0\t12:00\tNetwork\t" + marker + "\r\n").encode("utf-16-le")
    if not fresh:
        journal.parent.mkdir()
        journal.write_bytes(lines)
    approval = {
        "server": "Fixture",
        "company": "Demo",
        "status": "ACCEPTED",
        "valid_until": now + 60,
        "authorization_record": "'{login}': authorized on {server}",
        "terminal_sha256": verifier.hashlib.sha256(b"test").hexdigest(),
    }
    policy = tmp_path / "runtime_approval"
    private = Ed25519PrivateKey.generate()
    (tmp_path / "financial_signer").write_bytes(
        private.private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
        )
    )
    monkeypatch.setattr(verifier, "Path", lambda path: tmp_path / Path(path).name)
    handler = object.__new__(verifier.Handler)
    handler.server = SimpleNamespace(pending=None)
    base = {"connection_id": cid, "epoch": 1}
    with pytest.raises(OSError):
        handler.process({**base, "scope": "begin"})
    for override in ({"status": "PENDING"}, {"valid_until": now - 1}, {"terminal_sha256": "0" * 64}):
        policy.write_text(json.dumps(approval | override))
        with pytest.raises(ValueError):
            handler.process({**base, "scope": "begin"})
        assert handler.server.pending is None
    policy.write_text(json.dumps(approval))
    nonce = handler.process({**base, "scope": "begin"})
    message = {**base, "challenge": nonce, "scope": "investor-live", "capture_digest": "0" * 64}
    if fresh:
        journal.parent.mkdir()
        journal.touch()
    with pytest.raises(ValueError):
        handler.process(message)
    with journal.open("ab") as file:
        file.write(lines[:-4])
    with pytest.raises(ValueError, match="Incomplete terminal journal"):
        handler.process(message)
    with journal.open("ab") as file:
        file.write(lines[-4:])
    assert handler.process({**base, "scope": "verify-access", "challenge": nonce}) == "INVESTOR_VERIFIED"
    token = handler.process(message)
    assert jwt.decode(token, private.public_key(), algorithms=["EdDSA"], audience="mt5-monitor-worker")["sub"] == worker
    with pytest.raises(ValueError):
        handler.process(message)
    with journal.open("ab") as file:
        file.write(lines)
    with pytest.raises(ValueError):
        handler.process({**message, "scope": "investor-history"})


async def test_live_socket_reuses_transport_with_fresh_capture_grant(monkeypatch):
    import json

    from worker.mt5_monitor import transport

    sent = []
    replies = iter(
        [
            {"type": "resume", "epoch": 3},
            {"type": "state.accepted", "captured_at_ms": 10},
            {"type": "renewed", "epoch": 3},
            {"type": "state.accepted", "captured_at_ms": 11},
        ]
    )

    class Socket:
        async def send(self, data):
            sent.append(json.loads(data))

        async def recv(self):
            return json.dumps(next(replies))

        async def close(self):
            pass

    connections_opened = []

    async def connect(endpoint, **options):
        connections_opened.append(options["additional_headers"]["Authorization"])
        return Socket()

    monkeypatch.setattr(transport, "connect", connect)
    stream = transport.SnapshotStream()
    assignment = {"epoch": 3, "connection_id": str(uuid4())}
    for timestamp, permit in [(10, "first"), (11, "second")]:
        await stream.publish(
            "wss://fixture", permit, assignment, {"type": "account.state", "captured_at_ms": timestamp}
        )
    await stream.close()
    assert connections_opened == ["Bearer first"]
    assert sent[1] == {"type": "session.renew", "permit": "second"}
    assert [sent[i]["captured_at_ms"] for i in (0, 2)] == [10, 11]


def test_history_failure_after_snapshot_never_emits_completed_interval(tmp_path, monkeypatch):
    from datetime import datetime

    from worker.mt5_monitor import collector

    monkeypatch.setattr(collector, "TERMINAL", tmp_path / "terminal64.exe")
    logs = tmp_path / "logs"
    logs.mkdir()
    account = SimpleNamespace(
        login=123,
        server="demo",
        company="fixture",
        trade_mode=0,
        trade_allowed=False,
        balance=100,
        equity=100,
        credit=0,
        profit=0,
        margin=0,
        margin_free=100,
        margin_level=0,
        leverage=100,
        currency="USD",
    )
    history_calls = []

    def initialize(*args, **kwargs):
        journal = logs / (datetime.now().strftime("%Y%m%d") + ".log")
        journal.write_text("A\tB\tNetwork\t'123': trading has been disabled - investor mode\n", encoding="utf-16-le")
        return True

    def unavailable(*args):
        history_calls.append(True)
        return None

    api = SimpleNamespace(
        initialize=initialize,
        account_info=lambda: account,
        ACCOUNT_TRADE_MODE_DEMO=0,
        terminal_info=lambda: SimpleNamespace(connected=True, path=tmp_path, data_path=tmp_path,
                                              trade_allowed=False, tradeapi_disabled=True, dlls_allowed=False),
        orders_get=lambda: [],
        positions_get=lambda: [],
        history_deals_get=unavailable,
        history_orders_get=lambda *_: [],
    )
    frames = collector.capture(
        api,
        dict(
            login="123",
            server="demo",
            company="fixture",
            investor_password="fixture",
            challenge="fixture",
            history_window=[100, 200],
        ),
    )
    assert next(frames)["type"] == "account.state"
    assert not history_calls
    with pytest.raises(ValueError, match="HISTORY_UNAVAILABLE"):
        next(frames)
    assert history_calls == [True]


def test_verifier_denial_reports_diagnostic_without_financial_publication(tmp_path, monkeypatch):
    import importlib
    import json
    import sys

    import jwt

    monkeypatch.syspath_prepend(str(__import__("pathlib").Path(__file__).parents[2] / "worker" / "mt5_monitor"))
    session = importlib.import_module("session")
    assignment = tmp_path / "desired.json"
    identity = (str(uuid4()), 1)
    assignment.write_text(json.dumps({"connection_id": identity[0], "epoch": identity[1], "diagnostic_permit": "test"}))
    monkeypatch.setattr(session, "ASSIGNMENT", assignment)
    monkeypatch.setenv("MONITOR_BACKEND_ORIGIN", "https://test.invalid")
    monkeypatch.setattr(session, "desired", lambda: None)
    requests = []

    class Response:
        status = 204

        def __enter__(self):
            return self

        def __exit__(self, *_):
            pass

    class Opener:
        def open(self, request, **_):
            requests.append(request)
            return Response()

    monkeypatch.setattr(session, "build_opener", lambda *_: Opener())
    assert session.report_diagnostic(identity, "INVESTOR_ACCESS_UNVERIFIED") == 0
    assert requests[0].full_url.endswith("/internal/mt5-monitor/diagnostic")
    assert json.loads(requests[0].data) == {"state": "INVESTOR_ACCESS_UNVERIFIED"}
    assert issubclass(jwt.DecodeError, jwt.PyJWTError)
    sys.modules.pop("session", None)


def test_history_proof_authenticates_contents_epoch_and_completion():
    import hashlib
    import time

    import jwt
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from fastapi import HTTPException
    from worker.mt5_monitor.attestation import capture_digest, history_manifest

    from app.modules.mt5_monitor.ingress import history_page

    key = Ed25519PrivateKey.generate()
    settings = SimpleNamespace(mt5_monitor_verifier_key=key.public_key(), mt5_monitor_installation="fixture")
    grant = SimpleNamespace(
        connection_id=uuid4(), sub=uuid4(), epoch=2, login="123", server="demo", company="Demo", gateway_owner="LEGACY",
        trust_id=None, trusted_demo=False, trusted_real=False,
    )
    stamp = int(time.time()) - 300
    manifest, pages = history_manifest(
        {
            "start": 0,
            "end": 1,
            "events": [],
            "orders": [dict(ticket=i + 1, time_done_msc=100, details={}) for i in range(65)],
        },
        stamp * 1000,
    )
    proof = jwt.encode(
        dict(
            scope="investor-history",
            sub=str(grant.sub),
            connection_id=str(grant.connection_id),
            epoch=2,
            login="123",
            server="demo",
            iat=stamp,
            exp=stamp + 30,
            jti=str(uuid4()),
            challenge="fixture",
            iss="fixture",
            aud="mt5-monitor-worker",
            company="Demo",
            capture_digest=capture_digest(manifest),
        ),
        key,
        algorithm="EdDSA",
    )
    frames = [
        dict(
            page,
            manifest=manifest,
            page_index=i,
            capture_proof=proof,
            schema_version=1,
            type="deals.batch",
            connection_id=str(grant.connection_id),
            epoch=2,
            seq=i + 1,
            event_id=hashlib.sha256(f"{proof}:{i}".encode()).hexdigest(),
        )
        for i, page in enumerate(pages)
    ]
    first, preceding = history_page(frames[0], grant, settings)
    last, previous = history_page(frames[1], grant, settings)
    assert preceding is None and previous == first.event_id and last.complete
    for change in (dict(orders=[]), dict(complete=True), dict(window_end=2), dict(manifest={}), dict(page_index=1)):
        with pytest.raises(HTTPException):
            history_page(dict(frames[0], **change), grant, settings)
    grant.epoch += 1
    with pytest.raises(HTTPException):
        history_page(frames[0], grant, settings)

    # A fresh transport lease can replay immutable native capture evidence
    # signed before the worker or broker socket restarted in the same epoch.
    grant.epoch -= 1
    grant.gateway_owner, grant.account_mode = "NATIVE", "DEMO"
    grant.sub, grant.challenge = uuid4(), "b" * 64
    prior = jwt.decode(proof, options={"verify_signature": False})
    prior.update(
        gateway_owner="NATIVE", account_mode="DEMO", investor_verified=True,
        credential_claim=str(uuid4()), challenge="a" * 64,
    )
    durable = jwt.encode(prior, key, algorithm="EdDSA")
    native_frame = dict(
        frames[0], capture_proof=durable, event_id=hashlib.sha256(f"{durable}:0".encode()).hexdigest()
    )
    assert history_page(native_frame, grant, settings)[0].event_id == native_frame["event_id"]
    grant.account_mode = "REAL"
    with pytest.raises(HTTPException):
        history_page(native_frame, grant, settings)


async def test_later_live_cycles_continue_while_history_waits_for_ack(monkeypatch):
    import asyncio
    import importlib
    from pathlib import Path

    monkeypatch.syspath_prepend(str(Path(__file__).parents[2] / "worker" / "mt5_monitor"))
    session = importlib.import_module("session")
    waiting = asyncio.Event()
    cancelled = asyncio.Event()
    frames = []

    async def blocked_history():
        waiting.set()
        try:
            await asyncio.Future()
        finally:
            cancelled.set()

    async def live():
        await waiting.wait()
        for capture in range(3):
            await asyncio.sleep(0)
            frames.append(capture)

    await asyncio.wait_for(session.run_lanes(live, blocked_history), 1)
    assert frames == [0, 1, 2] and cancelled.is_set()


@pytest.mark.parametrize("failure", ["socket", "history-permit", "blocked-ack"])
async def test_supervisor_capture_and_history_faults(tmp_path, monkeypatch, failure):
    import asyncio
    import importlib
    import json
    from pathlib import Path
    from unittest.mock import AsyncMock

    monkeypatch.syspath_prepend(str(Path(__file__).parents[2] / "worker" / "mt5_monitor"))
    session = importlib.import_module("session")
    transport = importlib.import_module("transport")
    attestation = importlib.import_module("attestation")
    identity = (str(uuid4()), 1)
    assignment = dict(
        connection_id=identity[0], epoch=1, login="123", company="fixture", server="demo", credential_permit="fixture"
    )
    (tmp_path / "desired.json").write_text(json.dumps(assignment))
    (tmp_path / "public.pem").write_bytes(b"fixture")
    monkeypatch.setattr(session, "ASSIGNMENT", tmp_path / "desired.json")
    monkeypatch.setattr(
        session, "Path", lambda name: tmp_path if name == "/state/checkpoints" else tmp_path / Path(name).name
    )
    monkeypatch.setenv("MONITOR_BACKEND_ORIGIN", "https://test.invalid")
    monkeypatch.setenv("WINEPREFIX", str(tmp_path))
    monkeypatch.setenv("MT5_MONITOR_INSTALLATION", "fixture")
    stopped = []
    monkeypatch.setattr(session, "stop_terminal", lambda: stopped.append(True))
    monkeypatch.setattr(session, "credential", lambda *args: "fixture")
    monkeypatch.setattr(session, "prepare_terminal", lambda *args, **kw: None)
    monkeypatch.setattr(session, "report_progress", lambda *args: None)
    # Exercise actual Unix socket connect failure in the first case.
    if failure != "socket":

        def verifier(fields):
            if fields["scope"] == "begin":
                return "a" * 64
            if fields["scope"] == "verify-access":
                return "INVESTOR_VERIFIED"
            if fields["scope"] == "investor-history" and failure == "history-permit":
                raise session.VerificationDenied
            return "test-proof"

        monkeypatch.setattr(session, "verifier_request", verifier)
    else:

        def unavailable(*args):
            raise ConnectionRefusedError

        monkeypatch.setattr(session, "socket", SimpleNamespace(socket=unavailable, AF_UNIX=1))
    monkeypatch.setattr(attestation, "verify_capture", lambda *args: None)
    commands = []
    child = SimpleNamespace(
        stderr=SimpleNamespace(read=AsyncMock(return_value=b"")),
        stdin=SimpleNamespace(write=lambda line: commands.append(json.loads(line)), drain=AsyncMock())
    )
    launches = AsyncMock(return_value=child)
    monkeypatch.setattr(session.asyncio, "create_subprocess_exec", launches)
    monkeypatch.setattr(session, "close_capture", AsyncMock())
    stamp = session.time.time_ns() // 1000000
    captures = []
    waiting = asyncio.Event()
    done = asyncio.Event()

    phases = iter(["CONNECTING_BROKER", "AUTHENTICATING", "INITIALIZING_IPC", "VERIFYING_INVESTOR_ACCESS"])

    async def frame(_):
        command = commands[-1]
        if "type" not in command:
            phase = next(phases, None)
            return {"type": "progress", "state": phase} if phase else {"type": "authenticated"}
        if command["type"] == "snapshot":
            return dict(type="account.state", equity=str(100 + len(captures)),
                        captured_at_ms=stamp + len(captures) + 1, challenge="a" * 64)
        start, end = command["history_window"]
        return dict(
            type="history.window",
            captured_at_ms=1,
            challenge="a" * 64,
            history=dict(start=start, end=end, orders=[], events=[]),
        )

    async def publish(_, endpoint, token, assignment, result):
        captures.append(result["captured_at_ms"])
        if waiting.is_set() and len(captures) == 3:
            done.set()

    async def replay(*args):
        waiting.set()
        await asyncio.Future()

    monkeypatch.setattr(session, "read_frame", frame)
    monkeypatch.setattr(transport.SnapshotStream, "publish", publish)
    monkeypatch.setattr(transport, "replay", replay)
    monkeypatch.setattr(session, "desired", lambda: None if done.is_set() else identity)
    if failure == "blocked-ack":
        assert await asyncio.wait_for(session.supervise(assignment, identity), 5) == 0
        assert captures == [stamp + 1, stamp + 2, stamp + 3] and launches.await_count == 1
    else:
        with pytest.raises(session.VerificationDenied):
            await asyncio.wait_for(session.supervise(assignment, identity), 3)
        assert len(captures) == (1 if failure == "history-permit" else 0)
        assert not waiting.is_set()
    assert len(stopped) == 2


async def test_ledger_admission_and_offline_key_rotation(client, test_settings, tmp_path, monkeypatch):
    from app.db.models import ExnessProfile, TradingAccount
    from app.modules.balance_ledger import flags
    from app.modules.mt5_monitor.rotate_key import rotate

    old_key, new_key = os.urandom(32), os.urandom(32)
    keyfile = tmp_path / "old"
    keyfile.write_bytes(old_key)
    keyfile.chmod(0o600)
    test_settings.mt5_monitor_enabled = test_settings.balance_ledger_enabled = True
    test_settings.mt5_monitor_installation = "fixture"
    test_settings.mt5_monitor_profile_id = "profile"
    test_settings.mt5_monitor_key_id = "old"
    test_settings.mt5_monitor_kek_file = str(keyfile)
    test_settings.balance_ledger_accounts = "allowlisted"
    monkeypatch.setattr(flags, "get_settings", lambda: test_settings)
    context = dict(installation="fixture", connection="registered", version=1)
    factory = get_session_factory()
    async with factory.begin() as db:
        await (await db.connection()).run_sync(metadata.create_all)
        db.add(ExnessProfile(id="profile", name="fixture"))
        await db.flush()
        for name, prefix in (("registered", "monitor-only"), ("unlinked", "monitor-only"), ("bridge", "bridge")):
            db.add(TradingAccount(
                id=name, name=name, profile_id="profile", mt5_login=name, mt5_server="demo",
                api_key_prefix=prefix, api_key_hash=name,
            ))
        for name in ("registered", "bridge"):
            await db.execute(connections.insert().values(
                id=name, name=name, account_id=name, server="demo", login=name, epoch=1,
                desired="STOPPED", actual="STOPPED", credential_version=1,
                credential=seal("fixture", old_key, key_id="old", **context) if name == "registered" else None,
            ))
    async with factory.begin() as db:
        assert await flags.effective_accounts(db) == {"allowlisted", "registered"}
        with pytest.raises(ValueError):
            await rotate(db, test_settings, new_key, "new")
    test_settings.mt5_monitor_enabled = False
    async with factory.begin() as db:
        assert await flags.effective_accounts(db) == {"allowlisted"}
        assert await rotate(db, test_settings, new_key, "new") == 1
    async with factory.begin() as db:
        assert await rotate(db, test_settings, new_key, "new") == 0
        row = (await db.execute(select(connections).where(connections.c.id == "registered"))).mappings().one()
        assert row["epoch"] == 2
        assert unseal(row["credential"], new_key, **context) == b"fixture"


async def test_signed_spool_restart_after_commit_without_ack(tmp_path, monkeypatch):
    import json
    from contextlib import asynccontextmanager

    from worker.mt5_monitor import transport
    from worker.mt5_monitor.spool import Spool

    cid = str(uuid4())
    path = tmp_path / "spool"
    spool = Spool(path, cid, 1, max_bytes=1024 * 1024)
    payloads = [json.dumps(dict(page_index=i, capture_proof="fixture", window_end=1)).encode() for i in range(2)]

    def broken_capture():
        yield payloads[0]
        raise ValueError("incomplete capture")

    with pytest.raises(ValueError, match="incomplete"):
        spool.stage_window(broken_capture(), 1)
    assert spool.staged_end() is None and not spool.pending()
    spool.stage_window(payloads, 1)
    committed = {}
    sent = []
    lose_ack = True

    @asynccontextmanager
    async def connect(*args, **kwargs):
        receipt = {"type": "resume", "seq": len(committed), "epoch": 1}

        async def send(body):
            nonlocal receipt
            frame = json.loads(body)
            seq = frame["seq"]
            assert committed.setdefault(seq, frame) == frame
            sent.append(seq)
            receipt = {k: frame[k] for k in ("seq", "epoch", "connection_id", "event_id")}
            receipt["type"] = "ack"

        async def recv():
            nonlocal lose_ack
            if lose_ack and receipt["type"] == "ack":
                lose_ack = False
                raise ConnectionResetError
            return json.dumps(receipt)

        yield SimpleNamespace(send=send, recv=recv)

    monkeypatch.setattr(transport, "connect", connect)
    with pytest.raises(ConnectionResetError):
        await transport.replay(spool, "wss://test.invalid", "fixture")
    restarted = Spool.resume(path, cid, 1, max_bytes=1024 * 1024)
    await transport.replay(restarted, "wss://test.invalid", "renewed")
    assert sent == [1, 1, 2]
    assert not restarted.pending() and restarted.staged_end() is None
