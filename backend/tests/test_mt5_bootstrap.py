import hashlib
import json
from types import SimpleNamespace

import pytest
from worker.mt5_monitor import bootstrap, collector


@pytest.mark.parametrize("server, company", [("Exness-MT5Real50", "Exness Technologies Ltd"), ("fixture", "Fixture")])
def test_native_catalog_installation(tmp_path, server, company):
    terminal = tmp_path / "portable"
    terminal.mkdir()
    (terminal / "Config").mkdir()
    binary = terminal / "terminal64.exe"
    binary.write_bytes(b"mock binary")
    digest = hashlib.sha256(b"opaque fixture").hexdigest()
    source = tmp_path / digest
    source.write_bytes(b"opaque fixture")
    entry = dict(
        adapter="mt5-native-catalog-v1",
        company=company,
        revision=1,
        sha256=digest,
        terminal_sha256=hashlib.sha256(binary.read_bytes()).hexdigest(),
        source="https://example.invalid/",
    )
    manifest = tmp_path / "registry.json"
    manifest.write_text(json.dumps(dict(schema_version=1, servers={server: entry})))
    assignment = dict(company=company, server=server)
    phases = []
    bootstrap.prepare_terminal(assignment, terminal, tmp_path, lambda: phases.append("prepare"))
    cache = terminal / "Config/servers.dat"
    assert cache.read_bytes() == source.read_bytes() and phases == ["prepare"]
    stamp = cache.stat().st_mtime_ns
    bootstrap.prepare_terminal(assignment, terminal, tmp_path)
    assert cache.stat().st_mtime_ns == stamp
    for invalid in [dict(assignment, server="unknown"), dict(assignment, company="unknown")]:
        with pytest.raises(ValueError, match="BROKER_DISCOVERY_FAILED"):
            bootstrap.prepare_terminal(invalid, terminal, tmp_path)
    source.write_bytes(b"tampered")
    with pytest.raises(ValueError, match="BROKER_DISCOVERY_FAILED"):
        bootstrap.prepare_terminal(assignment, terminal, tmp_path)
    assert cache.read_bytes() == b"opaque fixture"


@pytest.mark.parametrize(
    "code, reason", [(-10005, "IPC_HANDSHAKE_FAILED"), (-6, "AUTH_FAILED"), (-1, "TERMINAL_CONNECT_FAILED")]
)
def test_initialize_errors_are_distinct(code, reason):
    api = SimpleNamespace(initialize=lambda *args, **kwargs: False, last_error=lambda: (code, "private detail"))
    with pytest.raises(ValueError, match=reason):
        collector.authenticate(api, dict(login="42", company="fixture", server="fixture", investor_password="fixture"))


def test_registry_publication_is_repeatable_and_accepts_reviewed_updates(tmp_path):
    import runpy
    from pathlib import Path

    register = runpy.run_path(str(Path(__file__).parents[2] / "deploy/mt5-monitoring-gateway/register_catalog.py"))[
        "register"
    ]
    root = tmp_path / "registry"
    root.mkdir()
    catalog = tmp_path / "servers.dat"
    catalog.write_bytes(b"fixture one")
    terminal = tmp_path / "portable"
    terminal.mkdir()
    binary = terminal / "terminal64.exe"
    binary.write_bytes(b"reviewed fixture")
    identity = {"server": "Fixture-MT5", "company": "Fixture"}
    args = (
        root,
        catalog,
        *identity.values(),
        "https://fixture.invalid/",
        hashlib.sha256(binary.read_bytes()).hexdigest(),
    )
    first = register(*args)
    assert first[0] == 1 and register(*args) == first
    bootstrap.prepare_terminal(identity, terminal, root)
    catalog.write_bytes(b"fixture two")
    revision, digest = register(*args)
    assert revision == 2 and first[1] != digest
    bootstrap.prepare_terminal(identity, terminal, root)
    assert (terminal / "config/servers.dat").read_bytes() == catalog.read_bytes()
    assert (root / first[1]).read_bytes() == b"fixture one"


@pytest.mark.parametrize("allowed, expected", [(True, "MASTER"), (None, "INVESTOR_ACCESS_UNVERIFIED")])
def test_master_or_unknown_permission_denies_capture(tmp_path, monkeypatch, allowed, expected):
    monkeypatch.setattr(collector, "TERMINAL", tmp_path / "terminal64.exe")
    account = SimpleNamespace(login=42, server="server", company="company", trade_allowed=allowed)
    terminal = SimpleNamespace(
        connected=True, path=tmp_path, data_path=tmp_path, trade_allowed=False, tradeapi_disabled=False
    )
    api = SimpleNamespace(account_info=lambda: account, terminal_info=lambda: terminal)
    with pytest.raises(ValueError, match=expected):
        collector.check_identity(api, (42, "server", "company"))


async def test_progress_is_ordered_scoped_and_cannot_publish(client, test_settings):
    import time
    from uuid import uuid4

    import jwt
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from sqlalchemy import insert, select

    from app.core.database import get_session_factory
    from app.modules.mt5_monitor.schema_v1 import connections, metadata

    key = Ed25519PrivateKey.generate()
    test_settings.mt5_monitor_assignment_key = key.public_key()
    test_settings.mt5_monitor_installation = "bootstrap-test"
    test_settings.mt5_monitor_enabled = True
    now = int(time.time())
    identity, owner = str(uuid4()), str(uuid4())
    claims = dict(
        connection_id=identity,
        login="42",
        server="Fixture",
        epoch=1,
        sub=owner,
        jti=str(uuid4()),
        iss="bootstrap-test",
        aud="mt5-monitor-worker",
        scope="progress",
        iat=now,
        exp=now + 30,
    )
    async with get_session_factory()() as db:
        await (await db.connection()).run_sync(metadata.create_all)
        await db.execute(
            insert(connections).values(
                id=identity,
                login="42",
                server="Fixture",
                name="test",
                actual="DISCOVERING_BROKER",
                desired="RUNNING",
                epoch=1,
                credential_version=1,
                credential={"test": True},
                lease_owner=owner,
                lease_expires=now + 30,
            )
        )
        await db.commit()

    async def post(state, **overrides):
        grant = jwt.encode({**claims, **overrides}, key, algorithm="EdDSA")
        return await client.post(
            "https://testserver/api/v1/internal/mt5-monitor/progress",
            headers={"Authorization": "Bearer " + grant},
            json={"state": state},
        )

    assert (await post("INITIALIZING_IPC")).status_code == 409
    assert (await post("PREPARING_TERMINAL", scope="credential")).status_code == 403
    assert (await post("PREPARING_TERMINAL", epoch=2)).status_code == 403
    for state in (
        "PREPARING_TERMINAL",
        "CONNECTING_BROKER",
        "AUTHENTICATING",
        "INITIALIZING_IPC",
        "VERIFYING_INVESTOR_ACCESS",
    ):
        assert (await post(state)).status_code == 204
    assert (await post("LIVE")).status_code == 422
    async with get_session_factory()() as db:
        row = (await db.execute(select(connections))).mappings().one()
        assert row["snapshot"] is None and row["stream_session"] is None and row["live_session"] is None
