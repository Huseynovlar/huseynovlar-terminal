"""Native Go gateway over TLS against the real Stage 7 and Ledger ingress."""

import asyncio
import ipaddress
import json
import os
import shutil
import socket
import ssl
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import uuid4

import httpx
import jwt
import pytest
import uvicorn
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, ed25519
from cryptography.x509.oid import NameOID
from sqlalchemy import func, insert, select, update
from sqlalchemy.ext.asyncio import async_sessionmaker
from test_balance_ledger_postgres import pg_engine as pg_engine
from websockets.asyncio.client import connect as websocket_connect

import app.core.database as database
from app.core.config import get_settings
from app.db.models import AuditLog, BalanceOperation, Deal, ExnessProfile, TradingAccount
from app.db.schema_sync import reconcile_schema
from app.main import create_app
from app.modules.balance_ledger import flags as ledger_flags
from app.modules.balance_ledger import schema_v1 as ledger
from app.modules.mt5_monitor import schema_v1 as monitor
from app.modules.mt5_monitor.ownership import native_key
from app.modules.mt5_monitor.transfer_gateway import transfer
from app.modules.mt5_monitor.vault import seal

ROOT = Path(__file__).resolve().parents[2]
DIRECTORY = "/api/v1/accounts/monitoring"


def private_file(path, contents):
    path.touch(mode=0o600, exist_ok=False)
    path.write_bytes(contents)
    return str(path)


def signer(path):
    key = ed25519.Ed25519PrivateKey.generate()
    private_file(path, key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    ))
    return key.public_key().public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo)


def test_native_assignment_key_must_be_distinct(tmp_path, test_settings):
    native_signer = tmp_path / "native.pem"
    test_settings.mt5_monitor_native_assignment_key = signer(native_signer).decode()
    test_settings.mt5_monitor_assignment_key = signer(tmp_path / "legacy.pem").decode()
    assert native_key(test_settings) is not None
    test_settings.mt5_monitor_verifier_key = native_signer.read_text()
    assert native_key(test_settings) is None
    test_settings.mt5_monitor_verifier_key = ""
    test_settings.mt5_monitor_assignment_key = test_settings.mt5_monitor_native_assignment_key
    assert native_key(test_settings) is None


@pytest.mark.asyncio
async def test_stopped_owner_transfer_fences_and_preserves_history(pg_engine, test_settings, tmp_path):
    test_settings.mt5_monitor_enabled = True
    test_settings.mt5_monitor_native_assignment_key = signer(tmp_path / "native.pem").decode()
    test_settings.mt5_monitor_servers = "Broker-Demo,Broker-Real"
    test_settings.mt5_monitor_companies = {"Broker-Demo": "Fixture", "Broker-Real": "Fixture"}
    test_settings.mt5_monitor_native_server_modes = {"Broker-Demo": "DEMO", "Broker-Real": "REAL"}
    cid, canonical, release_record = uuid4(), str(uuid4()), uuid4()
    table = monitor.connections
    key = table.c.id == str(cid)
    vault_key = os.urandom(32)
    test_settings.mt5_monitor_installation = "transfer-fixture"
    test_settings.mt5_monitor_kek_file = private_file(tmp_path / "transfer-vault", vault_key)
    envelope = seal("fixture-only", vault_key, connection=str(cid), version=3,
                    installation=test_settings.mt5_monitor_installation, key_id="fixture")
    retained = {
        "credential": envelope, "credential_version": 3, "account_id": canonical,
        "history_from": 10, "history_until": 20, "source_epoch": 4, "projection_cursor": 9,
        "published_cursor": 9, "source_override": "MT5_MONITORING", "snapshot": {"fixture": True},
    }
    await reconcile_schema(pg_engine)
    async with pg_engine.begin() as conn:
        await conn.run_sync(monitor.metadata.create_all)
        await conn.execute(insert(table).values(
            id=str(cid), login="501", server="Broker-Real", name="Fixture",
            desired="STOPPED", actual="STOPPED", epoch=12, **retained,
        ))
    factory = async_sessionmaker(pg_engine, expire_on_commit=False)

    async def change(source="LEGACY", target="NATIVE", epoch=12, *, confirmed=False):
        async with factory.begin() as db:
            return await transfer(
                db, test_settings, cid, source, target, epoch, apply=confirmed,
                release_record=release_record if confirmed else None,
            )

    async def set_state(**values):
        async with factory.begin() as db:
            await db.execute(update(table).where(key).values(**values))

    with pytest.raises(ValueError, match="not admitted"):
        await change()
    await set_state(server="Broker-Demo", desired="RUNNING")
    with pytest.raises(ValueError, match="Stop the connection"):
        await change()
    await set_state(desired="STOPPED", lease_owner=str(uuid4()))
    with pytest.raises(ValueError, match="still reserved"):
        await change()
    await set_state(lease_owner=None)

    preview = await change()
    assert (preview["mode"], preview["previous_epoch"], preview["epoch"], preview["applied"]) == ("DEMO", 12, 13, False)
    async with factory.begin() as db:
        with pytest.raises(ValueError, match="verified release record"):
            await transfer(db, test_settings, cid, "LEGACY", "NATIVE", 12, apply=True)
    attempts = await asyncio.gather(change(confirmed=True), change(confirmed=True), return_exceptions=True)
    assert sum(isinstance(result, dict) for result in attempts) == 1
    assert sum(isinstance(result, ValueError) for result in attempts) == 1

    async with factory.begin() as db:
        native = (await db.execute(select(table).where(key))).mappings().one()
        assert (native["gateway_owner"], native["native_account_mode"], native["epoch"]) == ("NATIVE", "DEMO", 13)
        assert {field: native[field] for field in retained} == retained
    native_public_key = test_settings.mt5_monitor_native_assignment_key
    test_settings.mt5_monitor_native_assignment_key = ""
    restored = await change("NATIVE", "LEGACY", 13, confirmed=True)
    async with factory.begin() as db:
        legacy = (await db.execute(select(table).where(key))).mappings().one()
        audits = (await db.scalars(select(AuditLog).where(AuditLog.resource_id == str(cid)))).all()
    assert restored["epoch"] == 14
    assert (legacy["gateway_owner"], legacy["native_account_mode"], legacy["desired"]) == ("LEGACY", None, "STOPPED")
    assert {field: legacy[field] for field in retained} == retained
    assert sorted(item.details["epoch"] for item in audits) == [13, 14]

    real_server = "Exness-MT5Real50"
    test_settings.mt5_monitor_native_assignment_key = native_public_key
    test_settings.mt5_monitor_native_wss_key = signer(tmp_path / "wss.pem").decode()
    test_settings.mt5_monitor_directory_tls_names = ["fixture.example.invalid"]
    async with factory.begin() as db:
        await db.execute(update(table).where(key).values(server=real_server))
        await db.execute(insert(monitor.broker_directory).values(
            server_key=real_server.casefold(), server=real_server, company="Fixture", account_mode="REAL",
            aliases=[], account_types=["STANDARD_CENT"], enabled=True, verified_at=int(time.time()),
            evidence_ref="test-only", endpoints=[{"address": "8.8.8.8:443", "tls_name": "fixture.example.invalid"}],
        ))
        report = await transfer(db, test_settings, cid, "LEGACY", "NATIVE", 14,
                                release_record=release_record, account_mode="REAL", apply=True)
        row = (await db.execute(select(table).where(key))).mappings().one()
        assert report["mode"] == "REAL" and not report["replacement_required"]
        assert row["id"] == str(cid) and row["credential"] == envelope and row["epoch"] == 15
        assert row["actual"] == "STOPPED"

    await set_state(gateway_owner="LEGACY", native_account_mode=None, credential={"format": 0})
    async with factory.begin() as db:
        result = await transfer(db, test_settings, cid, "LEGACY", "NATIVE", 15, account_mode="REAL",
                                release_record=release_record, apply=True)
        row = (await db.execute(select(table).where(key))).mappings().one()
        assert result["replacement_required"] and row["credential"] is None and row["epoch"] == 16
    assert {item.details["release_record"] for item in audits} == {str(release_record)}


def certificate(directory):
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "Stage 7 loopback fixture")])
    now = datetime.now(UTC)
    cert = (
        x509.CertificateBuilder()
        .issuer_name(name)
        .subject_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=1))
        .not_valid_after(now + timedelta(minutes=10))
        .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]), critical=False)
        .sign(key, hashes.SHA256())
    )
    return (
        private_file(directory / "tls.pem", cert.public_bytes(serialization.Encoding.PEM)),
        private_file(directory / "tls-key.pem", key.private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
        )),
    )


class DropFirstHistoryAck:
    def __init__(self, app):
        self.app = app
        self.dropped = None
        self.replayed = False

    async def __call__(self, scope, receive, send):
        async def send_with_fault(message):
            if message["type"] == "websocket.send":
                reply = json.loads(message["text"])
                if reply["type"] == "ack":
                    if self.dropped is None:
                        self.dropped = reply
                        await send({"type": "websocket.close", "code": 1011})
                        return
                    if reply == self.dropped:
                        self.replayed = True
            await send(message)

        await self.app(scope, receive, send_with_fault)


async def eventually(read, predicate, process=None):
    for _ in range(140):
        value = await read()
        if predicate(value):
            return value
        if process is not None and process.returncode is not None:
            output, _ = await process.communicate()
            pytest.fail(output.decode())
        await asyncio.sleep(0.15)
    pytest.fail("Stage 7 fixture did not reach the expected state")


@pytest.mark.asyncio
async def test_native_signed_delivery_and_lifecycle(pg_engine, test_settings, tmp_path, monkeypatch):
    go = os.environ.get("NATIVE_STAGE7_GO") or shutil.which("go")
    if not go:
        pytest.skip("Go SDK unavailable for native Stage 7 TLS integration")
    binary = tmp_path / "native.test"
    builder = await asyncio.create_subprocess_exec(
        go, "test", "-c", "-o", str(binary), "./internal/gateway", cwd=ROOT / "mt5_native",
        env={**os.environ, "GOTOOLCHAIN": "local", "GOPROXY": "off", "GOSUMDB": "off"},
    )
    assert await builder.wait() == 0

    cert, tls_key = certificate(tmp_path)
    test_settings.mt5_monitor_enabled = True
    test_settings.mt5_monitor_installation = "isolated-fixture"
    test_settings.mt5_monitor_key_id = "test-key"
    test_settings.mt5_monitor_kek_file = private_file(tmp_path / "kek", os.urandom(32))
    test_settings.mt5_monitor_servers = "Broker-Demo,Broker-Real,Legacy-Demo"
    test_settings.mt5_monitor_companies = {
        "Broker-Demo": "Isolated Demo", "Broker-Real": "Isolated Demo", "Legacy-Demo": "Isolated Demo",
    }
    test_settings.mt5_monitor_profile_id = "fixture"
    test_settings.mt5_monitor_assignment_key = signer(tmp_path / "legacy.pem").decode()
    test_settings.mt5_monitor_native_assignment_key = signer(tmp_path / "assignment.pem").decode()
    test_settings.mt5_monitor_native_server_modes = {"Broker-Demo": "DEMO", "Broker-Real": "REAL"}
    test_settings.mt5_monitor_verifier_key = signer(tmp_path / "verifier.pem").decode()
    test_settings.mt5_monitor_native_financial_enabled = True
    test_settings.balance_ledger_enabled = True
    test_settings.balance_ledger_reads = True

    await reconcile_schema(pg_engine)
    async with pg_engine.begin() as conn:
        await conn.run_sync(ledger.metadata.create_all)
        await conn.run_sync(monitor.metadata.create_all)
    factory = async_sessionmaker(pg_engine, expire_on_commit=False)
    async with factory.begin() as db:
        db.add(ExnessProfile(id="fixture", name="Isolated Demo"))

    monkeypatch.setattr(database, "_session_factory", factory)
    monkeypatch.setattr(ledger_flags, "get_settings", lambda: test_settings)
    app = create_app()
    app.dependency_overrides[get_settings] = lambda: test_settings
    transport_fault = DropFirstHistoryAck(app)
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        host, port = listener.getsockname()
        origin = f"https://{host}:{port}"
        server = uvicorn.Server(uvicorn.Config(
            transport_fault, lifespan="off", ssl_certfile=cert, ssl_keyfile=tls_key,
            log_level="warning", proxy_headers=False,
        ))
        server_task = asyncio.create_task(server.serve(sockets=[listener]))
        try:
            async def started():
                return server.started
            await eventually(started, bool)
            trust = ssl.create_default_context(cafile=cert)
            async with httpx.AsyncClient(base_url=origin, verify=trust, trust_env=False) as client:
                await exercise(client, tmp_path, cert, origin, binary, factory, transport_fault, trust, test_settings)
        finally:
            server.should_exit = True
            await asyncio.wait_for(server_task, 10)


async def exercise(client, directory, cert, origin, binary, factory, transport_fault, trust, settings):
    result = await client.post("/api/v1/auth/bootstrap", json={
        "username": "fixture", "email": "fixture@example.org", "password": "Stage7Fixture12345!",
    })
    result.raise_for_status()
    token = result.json()["access_token"]
    auth = {"Authorization": "Bearer " + token}
    client.cookies.clear()

    async def post(path, body=None, key=None, status=202):
        response = await client.post(path, headers={**auth, "Idempotency-Key": key or str(uuid4())}, json=body)
        assert response.status_code == status, response.text
        return response.json()

    registered = []
    for login, server in (("101", "Broker-Demo"), ("202", "Broker-Real")):
        payload = dict(
            login=login, server=server, name=f"Fixture {login}", investor_password="test-only-investor",
            account_mode="REAL" if server == "Broker-Real" else "DEMO",
        )
        if server == "Broker-Real":
            await post(DIRECTORY, payload, status=409)
            settings.mt5_monitor_native_real_enabled = True
        operation = str(uuid4())
        row = await post(DIRECTORY, payload, operation)
        assert await post(DIRECTORY, payload, operation) == row
        await post(DIRECTORY, payload, status=409)
        registered.append(row["connection_id"])
    first, second = registered
    await post(DIRECTORY, {"login": "303", "server": "Legacy-Demo", "investor_password": "fixture-only"},
               status=422)
    legacy = str(uuid4())
    async with factory.begin() as db:
        await db.execute(insert(monitor.connections).values(
            id=legacy, login="303", server="Legacy-Demo", name="Existing legacy",
            gateway_owner="LEGACY", desired="RUNNING", actual="PROVISIONING", epoch=1, credential_version=1,
        ))

    async def directory_view(view):
        response = await client.get(DIRECTORY, headers=auth, params={"view": view} if view else None)
        response.raise_for_status()
        return {row["id"]: row for row in response.json()}

    async def rows():
        return {cid: row for cid, row in (await directory_view("terminal")).items() if cid in registered}

    pending = await rows()
    assert set(await directory_view(None)) == {legacy}
    assert set(await directory_view("native")) == {first, second}
    assert set(await directory_view("terminal")) == {first, second, legacy}
    assert pending[first]["financial"] is None
    assert all(row["is_demo"] is None for row in pending.values())
    await check_assignment_fencing(client, directory, pending[first], legacy, auth)
    revoked = await rows()
    assert revoked[first]["actual"] == "INVESTOR_ACCESS_UNVERIFIED"
    assert revoked[first]["epoch"] == pending[first]["epoch"] + 1
    assert not revoked[first]["password_configured"]
    assert revoked[first]["financial"] is None
    await post(f"{DIRECTORY}/{first}/rotate", {"investor_password": "test-only-investor"})
    pending = await rows()
    stop = directory / "stop"
    (directory / "spool").mkdir(mode=0o700)
    start = datetime.now(UTC).replace(microsecond=0) - timedelta(minutes=5)
    fixture = dict(Origin=origin, CA=cert, Reader=private_file(directory / "reader", token.encode()),
                   AssignmentSigner=str(directory / "assignment.pem"), VerifierSigner=str(directory / "verifier.pem"),
                   HistoryStart=start.isoformat(), Stop=str(stop), Connections=registered)
    path = private_file(directory / "fixture.json", json.dumps(fixture).encode())
    async with websocket_connect(origin.replace("https://", "wss://") + "/api/v1/ws/account", ssl=trust,
                                 additional_headers={"Cookie": f"ht_access_token={token}"}) as stream:
        assert json.loads(await asyncio.wait_for(stream.recv(), 5))["type"] == "welcome"
        await exercise_gateway(client, directory, binary, path, auth, rows, post, pending, registered,
                               stop, factory, transport_fault, stream)


async def check_assignment_fencing(client, directory, first, legacy, auth):
    def permit(filename, scope, *, native=False, **updates):
        now = int(time.time())
        claims = {
            "iss": "isolated-fixture", "aud": "mt5-monitor-worker", "sub": str(uuid4()), "jti": str(uuid4()),
            "iat": now, "exp": now + 30, "connection_id": first["id"], "epoch": first["epoch"],
            "login": first["login"], "server": first["server"], "scope": scope,
        }
        if native:
            claims.update(gateway_owner="NATIVE", account_mode="DEMO")
        claims.update(updates)
        key = serialization.load_pem_private_key((directory / filename).read_bytes(), password=None)
        headers = {"kid": "native-account-gateway"} if native else None
        return jwt.encode(claims, key, algorithm="EdDSA", headers=headers)

    async def request(scope, token, body=None):
        return await client.post(
            f"/api/v1/internal/mt5-monitor/{scope}",
            headers={"Authorization": "Bearer " + token}, json=body,
        )

    async def call(scope, token, body=None):
        result = await request(scope, token, body)
        assert "investor_password" not in result.text
        return result.status_code

    assert await call("credential", permit("legacy.pem", "credential")) == 403
    assert await call("credential", permit("legacy.pem", "credential", native=True)) == 403
    assert await call("credential", permit(
        "assignment.pem", "credential", native=True, connection_id=legacy, login="303", server="Legacy-Demo",
    )) == 403
    for updates in ({"login": "999"}, {"epoch": first["epoch"] + 1}, {"exp": int(time.time()) - 1}):
        assert await call("credential", permit("assignment.pem", "credential", native=True, **updates)) == 403
    capacity = permit("assignment.pem", "capacity", native=True)
    assert await call("capacity", capacity) == 204
    assert await call("capacity", capacity) == 403
    worker = str(uuid4())
    claims = []
    for _ in range(2):
        response = await request("credential", permit("assignment.pem", "credential", native=True, sub=worker))
        assert response.status_code == 200
        assert response.headers["cache-control"] == "no-store"
        claims.append(response.json()["credential_claim"])
    report_url = f"{DIRECTORY}/{first['id']}/native-report"
    assert (await client.get(report_url)).status_code == 401
    sample = {
        "observed_at_ms": time.time_ns() // 1000000, "server_build": 6230, "broker_mode": "DEMO",
        "identity_consistent": True, "investor_marker": True, "permission_flags": 107,
        "record_bytes": 6496, "extension_bytes": 5680, "login_reply_bytes": 168, "account_rtt_ms": 4,
        "account_kind": 1, "login_tail_class": "differs_from_request", "currency": "USC", "currency_digits": 2,
        "position_reply_bytes": 8, "history_reply_bytes": None,
        "extension_shape": {
            "groups": 1, "scalar_bytes": 16, "margin_rules": 0, "margin_tiers": 0,
            "commission_rules": None, "commission_tiers": 0,
        },
        "startup": [{
            "sequence": 1, "elapsed_ms": 3, "direction": "rx", "command": 15,
            "frame_bytes": 16, "body_bytes": 4, "requested_reply": False, "nonzero_status": False,
            "heartbeat_echo": False, "system_body_class": "four_byte_nonzero",
        }],
        "positions": 0, "orders": 0, "attempts": 1, "reconnects": 0, "authentication_failures": 0,
        "captures": 1, "history": None, "commands": [[3, 1, 1, 0, 0, 0]],
    }
    token = permit("assignment.pem", "session-report", native=True, sub=worker, credential_claim=claims[1])
    old_token = permit("assignment.pem", "session-report", native=True, sub=worker, credential_claim=claims[0])
    assert await call("session-report", old_token, sample) == 403
    assert await call("session-report", token, dict(sample, investor_password="fixture-only")) == 422
    assert await call("session-report", token, sample) == 204
    assert await call("session-report", token, dict(sample, observed_at_ms=sample["observed_at_ms"] - 1,
                                                    record_bytes=6500)) == 204
    report = await client.get(report_url, headers=auth)
    assert report.status_code == 200 and report.headers["cache-control"] == "no-store, private"
    assert report.json()["sample"] == sample
    assert report.json()["lease_active"] and not report.json()["investor_verified"]
    observed_history = {
        "requested_from": 100, "requested_until": 200, "deals": 2, "orders": None,
        "statistics": {"capture_ms": 110, "deal_type_counts": [[2, 1]], "other_deal_types": 1},
    }
    expanded = dict(sample, observed_at_ms=sample["observed_at_ms"] + 1,
                    nonempty_history=observed_history, verification_source="INDEPENDENT_SOURCE_UNCONFIGURED")
    assert await call("session-report", token, dict(expanded, nonempty_history=dict(observed_history, deals=1))) == 422
    assert await call("session-report", token, expanded) == 204
    updated = (await client.get(report_url, headers=auth)).json()
    assert updated["sample"] == expanded and updated["verified_history_until"] is None
    state = {"state": "INVESTOR_ACCESS_UNVERIFIED", "revoke_unconfirmed_credential": True}
    for claim, status in zip(claims, (403, 204), strict=True):
        diagnostic = permit("assignment.pem", "diagnostic", native=True, sub=worker, credential_claim=claim)
        assert await call("diagnostic", diagnostic, state) == status
    assert await call("credential", permit("assignment.pem", "credential", native=True, sub=worker)) == 403
    assert (await client.get(report_url, headers=auth)).json()["sample"] is None


async def exercise_gateway(client, directory, binary, path, auth, rows, post, pending, registered,
                           stop, factory, transport_fault, stream):
    first, second = registered
    process = await asyncio.create_subprocess_exec(
        str(binary), "-test.run=^TestNativeStage7BackendFixture$", "-test.v",
        env={**os.environ, "NATIVE_STAGE7_FIXTURE": path}, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT,
    )
    try:
        live = await eventually(rows, lambda rows: all(
            row["actual"] == "LIVE" and row["history_until"] for row in rows.values()
        ), process)
        assert transport_fault.dropped and transport_fault.replayed
        assert live[first]["financial"]["balance_usd"] == 2.50
        assert live[second]["financial"]["balance_usd"] == 250.0
        assert live[first]["is_demo"] is True and live[second]["is_demo"] is False
        accounts = await client.get("/api/v1/accounts", headers=auth)
        accounts.raise_for_status()
        canonical = live[first]["account_id"]
        projections = await client.get(f"{DIRECTORY}/financial-snapshot", headers=auth)
        projections.raise_for_status()
        orders = {row["account_id"]: row["pending_orders"] for row in projections.json()["accounts"]}
        assert set(orders) == {canonical, live[second]["account_id"]}
        assert orders[canonical][0]["ticket_key"] == "57"
        async with asyncio.timeout(5):
            delivered = {}
            while set(delivered) != set(orders):
                event = json.loads(await stream.recv())
                if event["type"] == "account_update":
                    payload = event["data"]
                    delivered[payload["account_id"]] = payload
        assert all(data["pending_orders"] == orders[account] for account, data in delivered.items())
        assert delivered[canonical]["is_demo"] is True
        assert delivered[live[second]["account_id"]]["is_demo"] is False
        assert delivered[live[second]["account_id"]]["portfolio"]["total_balance_usd"] == 250.0
        assert delivered[canonical]["equity_usd"] == 2.63
        assert delivered[canonical]["margin_usd"] == .25
        assert delivered[canonical]["free_margin_usd"] == 2.38
        assert delivered[canonical]["floating_pnl_usd"] == .11
        assert delivered[canonical]["margin_level"] == 1054
        for path, key in (
            (f"/journal/deals?account_id={canonical}", None),
            (f"/journal/positions?account_id={canonical}", None),
            (f"/accounts/{canonical}/balance-ledger/history", "items"),
            (f"/charts/markers/EURUSD?account_id={canonical}", "trades"),
        ):
            response = await client.get("/api/v1" + path, headers=auth)
            response.raise_for_status()
            body = response.json()
            assert body if key is None else body[key]
        prior_epoch = live[first]["epoch"]
        async with factory() as db:
            assert await db.scalar(select(func.count()).select_from(monitor.receipts)) == 4
            assert await db.scalar(select(func.count()).select_from(monitor.historical_orders)) == 130
            assert await db.scalar(select(func.count()).select_from(ledger.events)) == 4
            record = (await db.scalars(select(Deal).where(Deal.account_id == canonical))).one()
            assert (record.mt5_deal_ticket, record.deal_type, record.entry_type) == (9007199254740993, 1, 0)
            assert record.net_profit_usd == .095
            cash = (await db.scalars(select(BalanceOperation).where(BalanceOperation.account_id == canonical))).one()
            assert (cash.mt5_deal_ticket, cash.amount_usd) == (74, 5.0)
            account = await db.get(TradingAccount, canonical)
            assert account.currency == "USC" and account.currency_divisor == 100
            snapshot = await db.scalar(select(monitor.connections.c.snapshot).where(monitor.connections.c.id == first))
            assert [snapshot[k] for k in ("balance", "credit", "equity", "margin", "margin_free", "profit")] == [
                "250", "2.5", "263.5", "25", "238.5", "11",
            ]
            assert snapshot["positions"][0]["ticket"] == 42 and snapshot["orders"][0]["ticket"] == 57

        await post(f"{DIRECTORY}/{first}/rotate", {"investor_password": "wrong-fixture"})
        failed = await eventually(rows, lambda rows: rows[first]["actual"] == "BROKER_AUTH_FAILED", process)
        assert failed[first]["epoch"] > prior_epoch
        assert failed[second]["actual"] == "LIVE"
        await post(f"{DIRECTORY}/{first}/rotate", {"investor_password": "test-only-investor"})
        linked = await eventually(rows, lambda rows: rows[first]["actual"] == "LIVE", process)
        assert linked[first]["account_id"] == canonical
        await post(f"{DIRECTORY}/{first}/stop")
        stopped = await rows()
        assert stopped[first]["desired"] == "STOPPED" and stopped[first]["password_configured"]
        assert stopped[second]["actual"] == "LIVE"
        await post(f"{DIRECTORY}/{first}/start")
        restarted = await eventually(rows, lambda rows: rows[first]["actual"] == "LIVE", process)
        assert restarted[first]["account_id"] == canonical and restarted[first]["epoch"] > stopped[first]["epoch"]
        await post(f"{DIRECTORY}/{first}/reconnect")
        reconnected = await eventually(rows, lambda rows: rows[first]["actual"] == "LIVE", process)
        assert reconnected[first]["account_id"] == canonical and reconnected[first]["epoch"] > restarted[first]["epoch"]
        await post(f"{DIRECTORY}/{first}/disconnect")
        disconnected = await rows()
        assert disconnected[first]["desired"] == "STOPPED" and not disconnected[first]["password_configured"]
        assert disconnected[second]["actual"] == "LIVE"
        projections = await client.get(f"{DIRECTORY}/financial-snapshot", headers=auth)
        assert {row["account_id"] for row in projections.json()["accounts"]} == {live[second]["account_id"]}
        registration = {"login": "101", "server": "Broker-Demo", "account_mode": "DEMO",
                        "investor_password": "test-only-investor"}
        restore_key = str(uuid4())
        restored = await post(DIRECTORY, registration, restore_key)
        assert restored["connection_id"] == first
        assert await post(DIRECTORY, registration, restore_key) == restored
        await post(DIRECTORY, registration, status=409)
        current = await eventually(rows, lambda rows: rows[first]["actual"] == "LIVE", process)
        assert current[first]["account_id"] == canonical and current[first]["epoch"] > disconnected[first]["epoch"]
        assert current[first]["history_until"] >= disconnected[first]["history_until"]
        await post(f"{DIRECTORY}/{first}/disconnect")
        async with factory() as db:
            assert await db.scalar(select(func.count()).select_from(TradingAccount)) == 2
            assert await db.scalar(select(func.count()).select_from(ledger.events)) == 4
        await post(f"{DIRECTORY}/{first}/delete")
        archived = (await rows())[first]
        assert archived["actual"] == "ARCHIVED" and archived["allowed_actions"] == []
        async with factory() as db:
            assert await db.get(TradingAccount, canonical) is not None
            assert await db.scalar(select(func.count()).select_from(ledger.events)) == 4
        deleted = await client.delete(f"/api/v1/accounts/{canonical}", headers=auth)
        assert deleted.status_code == 204, deleted.text
        assert (await rows())[second]["actual"] == "LIVE"
        async with factory() as db:
            assert await db.get(TradingAccount, canonical) is None
            assert await db.scalar(select(func.count()).select_from(ledger.events)) == 4
            retained = (await db.scalars(select(Deal).where(Deal.mt5_login_snapshot == "101"))).one()
            assert retained.account_id is None and retained.mt5_deal_ticket == 9007199254740993
        stop.touch()
        output, _ = await asyncio.wait_for(process.communicate(), 8)
        assert process.returncode == 0, output.decode()
        await check_ui(directory, dict(
            first=first, second=second, pending=pending, approved=live, accounts=accounts.json(),
            authFailure=failed, recovered=linked, disconnected=disconnected,
        ))
    finally:
        if process.returncode is None:
            process.terminate()
            await process.communicate()


async def check_ui(directory, captures):
    node = shutil.which("node")
    if node is None:
        pytest.fail("Node is required for the Accounts & Brokers integration check")
    fixture = private_file(directory / "ui.json", json.dumps(captures).encode())
    test = await asyncio.create_subprocess_exec(
        node, "--experimental-strip-types", "--test", "--test-reporter=tap",
        "--test-name-pattern=^Accounts & Brokers consumes the native Mock Gateway lifecycle and financial projections$",
        "src/__tests__/native-stage7-ui.test.ts",
        cwd=ROOT / "frontend", env={**os.environ, "NATIVE_STAGE7_UI_FIXTURE": fixture},
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
    )
    output, _ = await asyncio.wait_for(test.communicate(), 10)
    assert test.returncode == 0 and b"# pass 1" in output, output.decode()
