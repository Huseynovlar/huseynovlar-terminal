"""Native Go gateway over TLS against the real Stage 7 and Ledger ingress."""

import asyncio
import hashlib
import ipaddress
import json
import os
import shutil
import socket
import ssl
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import httpx
import jwt
import pytest
import uvicorn
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, ed25519
from cryptography.x509.oid import NameOID
from fastapi import HTTPException
from sqlalchemy import func, insert, select, update
from sqlalchemy.ext.asyncio import async_sessionmaker
from test_balance_ledger_postgres import pg_engine as pg_engine
from websockets.asyncio.client import connect as websocket_connect
from websockets.exceptions import ConnectionClosed, InvalidStatus

import app.core.database as database
from app.core.config import get_settings
from app.core.crypto import generate_account_api_key
from app.db.models import AuditLog, BalanceOperation, Deal, EquitySnapshot, ExnessProfile, TradingAccount
from app.db.schema_sync import reconcile_schema
from app.main import create_app
from app.modules.accounts.identity import find_mt5_account, resolve_account
from app.modules.balance_ledger import flags as ledger_flags
from app.modules.balance_ledger import schema_v1 as ledger
from app.modules.balance_ledger.service import digest
from app.modules.mt5_monitor import ingress, wss_admission
from app.modules.mt5_monitor import schema_v1 as monitor
from app.modules.mt5_monitor.broker_directory import server_names
from app.modules.mt5_monitor.ownership import (
    NATIVE_KEY_ID,
    TRUSTED_DEMO_KEY_ID,
    TRUSTED_REAL_KEY_ID,
    native_key,
    trusted_real_key,
)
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


async def test_trusted_demo_admission_and_cross_account_fencing(pg_engine, test_settings, tmp_path, monkeypatch):
    assignment = tmp_path / "assignment.pem"
    trusted = tmp_path / "trusted.pem"
    test_settings.mt5_monitor_enabled = True
    test_settings.mt5_monitor_installation = "isolated-fixture"
    test_settings.mt5_monitor_key_id = "fixture"
    test_settings.mt5_monitor_kek_file = private_file(tmp_path / "kek", os.urandom(32))
    test_settings.mt5_monitor_native_assignment_key = signer(assignment).decode()
    test_settings.mt5_monitor_trusted_demo_key = signer(trusted).decode()
    test_settings.mt5_monitor_trusted_demo_enabled = True
    test_settings.balance_ledger_enabled = True
    server, tls_name = "Fixture-Demo", "broker.example.com"
    test_settings.mt5_monitor_directory_tls_names = [tls_name]
    beginning = int(time.time()) - 7200
    anchors = [
        {"from": beginning, "until": beginning + 3600, "count": 2, "digest": marker * 64}
        for marker in ("a", "b")
    ]
    test_settings.mt5_monitor_trusted_demo_profiles = {
        server: {
            "revision": 1, "profile_id": "fixture", "tls_name": tls_name, "build": 6220, "wire_shape": "c" * 64,
            "currency": "USD", "currency_digits": 2, "symbols": [], "evidence_sha256": "d" * 64,
            "posting_fields": ["profit", "commission", "swap", "fee"],
            "controls": [
                {"login": login, "balance": balance, "anchor": anchor}
                for login, balance, anchor in zip(("101", "102"), ("100", "200"), anchors, strict=True)
            ],
        },
    }
    await reconcile_schema(pg_engine)
    async with pg_engine.begin() as conn:
        await conn.run_sync(ledger.metadata.create_all)
        await conn.run_sync(monitor.metadata.create_all)
    factory = async_sessionmaker(pg_engine, expire_on_commit=False)
    bridge_key, bridge_prefix, bridge_hash = generate_account_api_key()
    bridge_id = str(uuid4())
    async with factory.begin() as db:
        db.add(ExnessProfile(id="fixture", name="Fixture"))
        db.add(TradingAccount(
            id=bridge_id, profile_id="fixture", name="Bridge first", mt5_login="102", mt5_server=server,
            is_demo=True, api_key_prefix=bridge_prefix, api_key_hash=bridge_hash,
        ))
        await db.execute(insert(monitor.broker_directory).values(
            server_key=server.lower(), account_mode="DEMO", server=server, company="Fixture",
            profile_id="fixture", aliases=["Fixture-Legacy-Alias"], account_types=["STANDARD"], enabled=True,
            endpoints=[{"address": "8.8.8.8:443", "tls_name": tls_name}],
            verified_at=int(time.time()), evidence_ref="test-only",
        ))
    monkeypatch.setattr(database, "_session_factory", factory)
    from app.modules.ingest import router as bridge

    monkeypatch.setattr(bridge, "get_settings", lambda: test_settings)
    monkeypatch.setattr(ledger_flags, "get_settings", lambda: test_settings)
    app = create_app()
    app.dependency_overrides[get_settings] = lambda: test_settings
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="https://test") as client:
        result = await client.post("/api/v1/auth/bootstrap", json={
            "username": "fixture", "email": "fixture@example.org", "password": "Stage7Fixture12345!",
        })
        assert result.status_code == 201, result.text
        headers = {"Authorization": "Bearer " + result.json()["access_token"]}
        client.cookies.clear()

        async def bridge_snapshot(key, balance, freshness_ms):
            return await client.post("/api/v1/ingest/snapshot", headers={"X-Account-API-Key": key}, json=dict(
                balance=balance, equity=balance, terminal_connected=True, sent_at_msc=freshness_ms, open_positions=[],
            ))

        response = await bridge_snapshot(bridge_key, 200, time.time_ns() // 1_000_000)
        assert response.status_code == 200, response.text
        registered = {}
        for login in ("102", "101", "103"):
            result = await client.post(DIRECTORY, json={
                "server": server, "login": login, "investor_password": f"fixture-{login}",
            }, headers={**headers, "Idempotency-Key": str(uuid4())})
            assert result.status_code == 202, result.text
            registered[login] = result.json()["connection_id"]
        result = await client.get(DIRECTORY, params={"view": "native"}, headers=headers)
        directory = {row["login"]: row["wss_admission"] for row in result.json()}
        assert {profile["method"] for profile in directory.values()} == {"TRUSTED_DEMO"}
        assert all("controls" not in profile for profile in directory.values())

        def permit(login, epoch, worker, scope, key=trusted, kid=TRUSTED_DEMO_KEY_ID, **extra):
            now = int(time.time())
            claims = dict(
                iss="isolated-fixture", aud="mt5-monitor-worker", sub=worker, jti=str(uuid4()), iat=now, exp=now + 60,
                connection_id=registered[login], epoch=epoch, account_mode="DEMO", gateway_owner="NATIVE",
                login=login, server=server, scope=scope,
            )
            token = jwt.encode(claims | extra, key.read_text(), algorithm="EdDSA", headers={"kid": kid})
            return {"Authorization": "Bearer " + token}

        async def credential(login, epoch, owner):
            headers = permit(login, epoch, owner, "credential", key=assignment, kid=NATIVE_KEY_ID)
            response = await client.post("/api/v1/internal/mt5-monitor/credential", headers=headers)
            assert response.status_code == 200, response.text
            assert response.json()["investor_password"] == f"fixture-{login}"
            return response.json()["credential_claim"]

        def observation(login, balance, epoch, anchor=None):
            snapshot = dict(
                type="account.state", connection_id=registered[login], epoch=epoch,
                captured_at_ms=time.time_ns() // 1_000_000, currency="USD", is_demo=True, leverage=100,
                balance=balance, equity=balance, credit="0", profit="0", margin="0", margin_free=balance,
                margin_level="0", positions=[], orders=[],
            )
            return snapshot if anchor is None else dict(
                build=6220, wire_shape="c" * 64, currency_digits=2, snapshot=snapshot, anchor=anchor,
            )

        async def observe(login, owner, claim, balance, anchor, expected, **identity):
            body = observation(login, balance, 1, anchor)
            proof = permit(login, 1, owner, "wss-observation", **(
                dict(company="Fixture", challenge="e" * 64, investor_verified=True, credential_claim=claim,
                     capture_digest=digest(body), trust_id=directory[login]["id"]) | identity
            ))
            response = await client.post("/api/v1/internal/mt5-monitor/wss-observation", headers=proof, json=body)
            assert response.status_code == expected, response.text

        owners = {login: str(uuid4()) for login in registered}
        claims = await asyncio.gather(*(credential(login, 1, owners[login]) for login in registered))
        await observe("102", owners["102"], claims[0], "200", anchors[1], 403, account_mode="REAL")
        await observe("102", owners["102"], claims[1], "200", anchors[1], 403)
        await asyncio.gather(
            observe("102", owners["102"], claims[0], "200", anchors[1], 204),
            observe("101", owners["101"], claims[1], "100", anchors[0], 204),
        )
        await observe("103", owners["103"], claims[2], "100", anchors[0], 409)
        for login, state in (("101", "APPROVED"), ("102", "APPROVED"), ("103", "INTEGRITY_FAILURE")):
            response = await client.get(f"{DIRECTORY}/{registered[login]}/wss-admission", headers=headers)
            assert response.json()["state"] == state, response.text
        sessions = {}
        for login, balance in (("102", "200"), ("101", "100")):
            owner = str(uuid4())
            claim = await credential(login, 2, owner)
            sessions[login] = (owner, claim)
            body = observation(login, balance, 2)
            proof = permit(login, 2, owner, "investor-live", company="Fixture", challenge="e" * 64,
                           investor_verified=True, credential_claim=claim, capture_digest=digest(body),
                           trust_id=directory[login]["id"])
            grant = ingress.authorize({k.lower(): v for k, v in proof.items()}, "wss", "investor-live", test_settings)
            async with factory() as db:
                await ingress.claim(db, grant, test_settings)
                await db.commit()
                await ingress.accept_snapshot(db, grant, ingress.LiveSnapshot.model_validate(body), test_settings)
        async with factory() as db:
            accounts = (await db.scalars(select(TradingAccount).order_by(TradingAccount.mt5_login))).all()
            assert [(account.mt5_login, account.last_balance) for account in accounts] == [("101", 100), ("102", 200)]
            native_id = accounts[0].id
            assert accounts[1].id == bridge_id
            assert await ledger_flags.effective_accounts(db) == {native_id, bridge_id}
            assert await db.scalar(select(func.count()).select_from(ledger.anchors)) == 2
            assert await db.scalar(select(func.count()).select_from(EquitySnapshot)) == 2
            rejected = (await db.execute(select(monitor.connections).where(
                monitor.connections.c.id == registered["103"],
            ))).mappings().one()
            assert rejected["epoch"] == 2 and rejected["lease_owner"] is None and rejected["account_id"] is None
        result = await client.patch(f"/api/v1/accounts/{bridge_id}", headers=headers, json={
            "name": "Updated Bridge", "mt5_server": "fixture-legacy-alias",
        })
        assert result.status_code == 200 and result.json()["mt5_server"] == server, result.text
        for change in ({"mt5_server": "Unrelated-Demo"}, {"currency": "USC"}, {"is_demo": False},
                       {"platform": "MT4"}, {"profile_id": "alternate"}):
            result = await client.patch(f"/api/v1/accounts/{bridge_id}", headers=headers, json={
                **change, "force_reclassify": True,
            })
            assert result.status_code == 409, result.text
        result = await client.post("/api/v1/accounts", headers=headers, json={
            "profile_id": "fixture", "name": "Duplicate", "mt5_server": "Fixture-Legacy-Alias", "mt5_login": "00102",
        })
        assert result.status_code == 409, result.text

        login = "102"
        owner, claim = sessions[login]
        signing_scope = dict(company="Fixture", challenge="e" * 64, investor_verified=True,
                             credential_claim=claim, trust_id=directory[login]["id"])
        proof = permit(login, 2, owner, "investor-replay", capture_digest="f" * 64, **signing_scope)
        replay = ingress.authorize({k.lower(): v for k, v in proof.items()}, "wss", "investor-replay", test_settings)
        async with factory() as db:
            await ingress.claim(db, replay, test_settings)
            await db.commit()

        def event(ticket, profit):
            return dict(
                mt5_deal_ticket=ticket, time_msc=(beginning + 5) * 1000, deal_type=0, entry_type=1,
                order_ticket=ticket, position_id=ticket, magic_number=42, symbol="EURUSD", volume="0.1", price="1.1",
                ledger_components=dict(profit=profit, commission="0", swap="0", fee="0"),
            )

        def history(sequence, end, events):
            page = dict(events=events, orders=[], window_start=beginning, window_end=end, complete=True)
            manifest = dict(format="history-pages-v1", captured_at_ms=time.time_ns() // 1_000_000,
                            pages=[digest(page)])
            proof = permit(login, 2, owner, "investor-history", capture_digest=digest(manifest), **signing_scope)
            token = proof["Authorization"].split()[1]
            return dict(
                **page, schema_version=1, type="deals.batch", connection_id=registered[login], epoch=2, seq=sequence,
                event_id=hashlib.sha256(f"{token}:0".encode()).hexdigest(), capture_proof=token, manifest=manifest,
                page_index=0,
            )

        accepted = history(1, beginning + 10, [event(9101, "1")])
        async with factory() as db:
            assert (await ingress.accept_batch(db, replay, accepted, test_settings))["seq"] == 1
        async with factory() as db:
            assert (await ingress.accept_batch(db, replay, accepted, test_settings))["seq"] == 1
        rejected = history(2, beginning + 20, [
            event(9102, "2"), event(9101, "3"), event(9103, "1"), event(9103, "2"),
        ])
        async with factory() as db:
            with pytest.raises(HTTPException, match="conflicts with the canonical ledger"):
                await ingress.accept_batch(db, replay, rejected, test_settings)
        async with factory() as db:
            row = (await db.execute(select(monitor.connections).where(
                monitor.connections.c.id == registered[login],
            ))).mappings().one()
            assert (row["epoch"], row["actual"], row["history_from"], row["history_until"]) == (
                3, "INTEGRITY_FAILURE", beginning, beginning + 10,
            )
            assert await ingress.watermark(db, replay) == 1
            persisted = (await db.execute(select(ledger.events.c.ticket, ledger.events.c.conflict))).all()
            assert persisted == [("9101", True)]
            assert await db.scalar(select(func.count()).select_from(ledger.evidence)) == 2
            assert await db.scalar(select(Deal.magic_number).where(Deal.account_id == bridge_id)) == 42
            audit = await db.scalar(select(AuditLog).where(
                AuditLog.resource_id == registered[login], AuditLog.action == "monitor.wss_admission.revoke",
            ))
            assert audit.details["tickets"] == ["9101", "9103"]
            with pytest.raises(HTTPException):
                await ingress.accept_batch(db, replay, accepted, test_settings)

        response = await bridge_snapshot(bridge_key, 201, time.time_ns() // 1_000_000)
        assert response.status_code == 200, response.text
        response = await client.get(f"{DIRECTORY}/financial-snapshot", headers=headers)
        assert {row["account_id"] for row in response.json()["accounts"]} == {native_id, bridge_id}
        test_settings.mt5_monitor_trusted_demo_enabled = False
        response = await client.get(f"{DIRECTORY}/financial-snapshot", headers=headers)
        assert {row["account_id"] for row in response.json()["accounts"]} == {bridge_id}
        response = await client.get(DIRECTORY, params={"view": "terminal"}, headers=headers)
        entries = {row["login"]: row for row in response.json()}
        assert entries["101"]["monitor_status"] == "DIRECTORY_UNAVAILABLE" and entries["101"]["financial"] is None
        assert entries["102"]["financial"]["balance_usd"] == 201
        response = await client.get(f"{DIRECTORY}/{registered['101']}/status", headers=headers)
        assert response.json()["investor_session_current"] is False
        assert "last_observed_balance" not in response.json()
        test_settings.mt5_monitor_trusted_demo_enabled = True
        response = await client.post(f"/api/v1/accounts/{native_id}/rotate-key", headers=headers)
        assert response.status_code == 200, response.text
        key = response.json()["api_key"]
        response = await bridge_snapshot(key, 999, (int(time.time()) - 120) * 1000)
        assert response.status_code == 200, response.text
        async with factory() as db:
            row = (await db.execute(select(monitor.connections).where(
                monitor.connections.c.account_id == native_id,
            ))).mappings().one()
            assert (row["source_override"], row["pending_source"]) == ("MT5_MONITORING", "TRADING_BRIDGE")
            assert (await db.get(TradingAccount, native_id)).last_balance == 100
        response = await bridge_snapshot(key, 101, time.time_ns() // 1_000_000)
        assert response.status_code == 200, response.text
        async with factory() as db:
            row = (await db.execute(select(monitor.connections).where(
                monitor.connections.c.account_id == native_id,
            ))).mappings().one()
            assert (row["source_override"], row["pending_source"]) == ("TRADING_BRIDGE", None)
            assert (await db.get(TradingAccount, native_id)).last_balance == 101
            assert await ledger_flags.effective_accounts(db) == {native_id, bridge_id}
        test_settings.mt5_monitor_trusted_demo_enabled = False
        response = await client.get(f"{DIRECTORY}/{registered['101']}/wss-admission", headers=headers)
        assert response.json()["state"] == "POLICY_UNAVAILABLE"
        response = await client.get(f"{DIRECTORY}/{registered['102']}/native-report", headers=headers)
        assert response.status_code == 200
        assert response.json()["financial_admission_approved"] is False
        assert response.json()["financial_snapshot_current"] is False
        response = await client.get(DIRECTORY, params={"view": "native"}, headers=headers)
        assert response.json() == []
        response = await client.post("/api/v1/internal/mt5-monitor/credential", headers=permit(
            "101", 2, str(uuid4()), "credential", key=assignment, kid=NATIVE_KEY_ID,
        ))
        assert response.status_code == 403
        concurrent = await asyncio.gather(*(
            client.post("/api/v1/accounts", headers=headers, json={
                "profile_id": "fixture", "name": "Concurrent", "mt5_server": server_name,
                "mt5_login": login, "is_demo": True,
            })
            for server_name, login in ((server, "104"), ("Fixture-Legacy-Alias", "00104"))
        ))
        assert sorted(response.status_code for response in concurrent) == [201, 409]


async def test_directory_profile_scope_and_legacy_alias_use_existing_account(pg_engine, test_settings, monkeypatch):
    from fastapi import HTTPException

    test_settings.mt5_monitor_enabled = True
    test_settings.balance_ledger_enabled = True
    test_settings.mt5_monitor_profile_id = "static-profile"
    monkeypatch.setattr(ledger_flags, "get_settings", lambda: test_settings)
    await reconcile_schema(pg_engine)
    async with pg_engine.begin() as conn:
        await conn.run_sync(monitor.metadata.create_all)
    factory = async_sessionmaker(pg_engine, expire_on_commit=False)
    profiles = {"directory-profile", "static-profile"}
    async with factory.begin() as db:
        db.add_all(ExnessProfile(id=profile, name=profile) for profile in profiles)
        await db.flush()
        await db.execute(insert(monitor.broker_directory).values(
            server_key="broker-demo", account_mode="DEMO", server="Broker-Demo", company="Broker",
            profile_id="directory-profile", aliases=["DemoAlias"], account_types=[], endpoints=[],
            enabled=False, verified_at=1, evidence_ref="fixture",
        ))
        for canonical, profile, server, legacy_login, login, demo in (
            ("good", "directory-profile", "DemoAlias", "00101", "101", True),
            ("wrong-profile", "static-profile", "Broker-Demo", "102", "102", True),
            ("wrong-mode", "directory-profile", "Broker-Demo", "103", "103", False),
            ("peer", "directory-profile", "Other-Demo", "00101", "101", True),
        ):
            db.add(TradingAccount(
                id=canonical, profile_id=profile, name=canonical, mt5_login=legacy_login, mt5_server=server,
                is_demo=demo, api_key_prefix="monitor-only", api_key_hash=f"hash-{canonical}",
            ))
            await db.execute(insert(monitor.connections).values(
                id=str(uuid4()), login=login, server="Other-Demo" if canonical == "peer" else "Broker-Demo",
                name=canonical, gateway_owner="NATIVE", native_account_mode="DEMO", account_id=canonical,
                desired="STOPPED", actual="STOPPED", epoch=1, credential_version=1,
            ))
        await db.flush()
        assert await ledger_flags.effective_accounts(db) == {"good"}
        account = await find_mt5_account(db, "101", server_names("Broker-Demo", ["DemoAlias"]))
        assert account.id == "good" and account.mt5_server == "DemoAlias"
        assert (await resolve_account(db, "good")).id == "good"
        with pytest.raises(HTTPException, match="ambiguous"):
            await resolve_account(db, "00101")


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


@pytest.mark.parametrize("mode", ["diagnostic", "native", "bridge"])
async def test_trusted_real_pilot_tls_postgres(pg_engine, test_settings, tmp_path, monkeypatch, mode):
    assignment, pilot = tmp_path / "assignment.pem", tmp_path / "pilot.pem"
    settings = test_settings
    settings.mt5_monitor_enabled = True
    settings.mt5_monitor_installation = "isolated-real-pilot"
    settings.mt5_monitor_key_id = "fixture"
    settings.mt5_monitor_kek_file = private_file(tmp_path / "kek", os.urandom(32))
    settings.mt5_monitor_native_assignment_key = signer(assignment).decode()
    settings.mt5_monitor_trusted_real_key = signer(pilot).decode()
    assert trusted_real_key(settings) is None
    settings.mt5_monitor_trusted_real_enabled = True
    settings.mt5_monitor_trusted_demo_key = settings.mt5_monitor_trusted_real_key
    assert trusted_real_key(settings) is None
    settings.mt5_monitor_trusted_demo_key = ""
    settings.balance_ledger_enabled = True
    assert trusted_real_key(settings) is not None
    broker, server, hostname = "Exness fixture", "Exness-Fixture-Real", "broker.example.com"
    settings.mt5_monitor_directory_tls_names = [hostname]
    profile_id, canonical = str(uuid4()), str(uuid4())
    bridge_key, prefix, key_hash = generate_account_api_key()
    start = int(time.time()) - 900
    anchor = dict(count=2, digest="a" * 64, until=start + 60, **{"from": start})
    await reconcile_schema(pg_engine)
    async with pg_engine.begin() as conn:
        await conn.run_sync(ledger.metadata.create_all)
        await conn.run_sync(monitor.metadata.create_all)
    factory = async_sessionmaker(pg_engine, expire_on_commit=False)
    async with factory.begin() as db:
        db.add(ExnessProfile(id=profile_id, name=broker))
        if mode != "native":
            db.add(TradingAccount(
                id=canonical, profile_id=profile_id, name="Pilot", mt5_login="501", mt5_server=server,
                is_demo=False, currency="USC", currency_divisor=100, account_type="STANDARD_CENT",
                api_key_prefix=prefix if mode == "bridge" else "monitor-only", api_key_hash=key_hash,
            ))
        await db.execute(insert(monitor.broker_directory).values(
            server_key=server.lower(), account_mode="REAL", server=server, company=broker,
            profile_id=profile_id, aliases=[], account_types=["STANDARD_CENT"], enabled=True,
            endpoints=[{"address": "8.8.8.8:443", "tls_name": hostname}], verified_at=int(time.time()),
            evidence_ref="fixture-only",
        ))
    monkeypatch.setattr(database, "_session_factory", factory)
    monkeypatch.setattr(ledger_flags, "get_settings", lambda: settings)
    from app.modules.ingest import router as bridge

    monkeypatch.setattr(bridge, "get_settings", lambda: settings)
    notices = []

    async def broadcast(event, payload):
        notices.append((event, payload))

    monkeypatch.setattr(ingress.ws_hub, "broadcast", broadcast)
    app = create_app()
    app.dependency_overrides[get_settings] = lambda: settings
    cert, tls_key = certificate(tmp_path)
    trust = ssl.create_default_context(cafile=cert)
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        host, port = listener.getsockname()
        authority = f"{host}:{port}"
        web = uvicorn.Server(uvicorn.Config(
            app, lifespan="off", ssl_certfile=cert, ssl_keyfile=tls_key, log_level="warning", proxy_headers=False,
        ))
        service = asyncio.create_task(web.serve(sockets=[listener]))
        try:
            async def started():
                return web.started

            await eventually(started, bool)
            async with httpx.AsyncClient(base_url=f"https://{authority}", verify=trust, trust_env=False) as client:
                await exercise_real_pilot(client, settings, factory, trust, authority, assignment, pilot, anchor,
                                          broker, server, hostname, canonical, profile_id, mode, bridge_key, notices,
                                          monkeypatch)
        finally:
            web.should_exit = True
            await asyncio.wait_for(service, 10)


async def exercise_real_pilot(client, settings, factory, trust, authority, assignment, pilot, anchor,
                              broker, server, hostname, canonical, profile_id, mode, bridge_key, notices, monkeypatch):
    response = await client.post("/api/v1/auth/bootstrap", json={
        "username": "pilotfixture", "email": "pilotfixture@example.org", "password": "Stage7Fixture12345!",
    })
    assert response.status_code == 201, response.text
    admin = {"Authorization": "Bearer " + response.json()["access_token"]}
    client.cookies.clear()

    async def operation(path, key=None, **options):
        return await client.post(path, headers={**admin, "Idempotency-Key": key or str(uuid4())}, **options)

    if mode == "bridge":
        response = await client.post("/api/v1/ingest/snapshot", headers={"X-Account-API-Key": bridge_key}, json=dict(
            balance=1415, equity=1415, terminal_connected=True, sent_at_msc=time.time_ns() // 1_000_000,
            open_positions=[],
        ))
        assert response.status_code == 200, response.text
    ids = []
    for number in ("501", "502"):
        response = await operation(DIRECTORY, json={
            "server": server, "login": number, "investor_password": f"fixture-{number}", "account_mode": "REAL",
        })
        assert response.status_code == 202, response.text
        ids.append(response.json()["connection_id"])
    cid, peer = ids
    path = f"{DIRECTORY}/{cid}"
    fields = dict.fromkeys(wss_admission.LIVE_FIELDS + wss_admission.HISTORY_FIELDS, "PROFILE_RECONCILED")
    fields["margin_level"] = "NOT_APPLICABLE"
    if mode != "native":
        fields["history_fee"] = "OBSERVED_ONLY"
    if mode == "diagnostic":
        fields["margin"] = "UNVERIFIED"
    now = time.time_ns() // 1_000_000
    profile = dict(
        connection_id=cid, account_id=canonical, profile_id=profile_id, broker_id="EXNESS",
        account_mode="REAL", account_type="STANDARD_CENT", company=broker, server=server, login="501",
        tls_names=[hostname], build=6220, wire_shape="c" * 64, currency="USC", currency_digits=2,
        revision=1, issued_at_ms=now, expires_at_ms=now + 600_000, evidence_sha256="d" * 64,
        anchor=anchor, symbols=[], field_assurance=fields,
    )
    settings.mt5_monitor_trusted_real_profile = profile
    settings.mt5_monitor_trusted_real_enabled = False
    assert (await operation(f"{path}/trusted-real-pilot/arm")).status_code == 409
    settings.mt5_monitor_trusted_real_enabled = True
    assert (await operation(f"{DIRECTORY}/{peer}/trusted-real-pilot/arm")).status_code == 409
    assert (await client.get(DIRECTORY, params={"view": "native"}, headers=admin)).json() == []
    armed = await operation(f"{path}/trusted-real-pilot/arm")
    assert armed.status_code == 202, armed.text
    if mode == "native":
        assert ("entity.changed", {
            "domain": "account", "action": "created", "payload": {"id": canonical}, "version": 1,
        }) in notices
    rows = (await client.get(DIRECTORY, params={"view": "native"}, headers=admin)).json()
    [assigned] = rows
    assert assigned["id"] == cid
    epoch, trust_id = assigned["epoch"], assigned["wss_admission"]["id"]
    worker = str(uuid4())

    def proof(scope, key=pilot, kid=TRUSTED_REAL_KEY_ID, **overrides):
        now = int(time.time())
        identity = dict(
            iss=settings.mt5_monitor_installation, aud="mt5-monitor-worker", sub=worker, jti=str(uuid4()),
            iat=now, exp=now + 30, connection_id=cid, epoch=epoch, gateway_owner="NATIVE", account_mode="REAL",
            login="501", server=server, scope=scope,
        )
        if scope != "credential":
            identity.update(
                company=broker, challenge=binding, investor_verified=True, credential_claim=claim,
                trust_id=trust_id, canonical_account_id=canonical,
            )
        return {"Authorization": "Bearer " + jwt.encode(
            identity | overrides, key.read_text(), algorithm="EdDSA", headers={"kid": kid},
        )}

    credential_path = "/api/v1/internal/mt5-monitor/credential"
    denied = proof("credential", key=assignment, kid=NATIVE_KEY_ID, connection_id=peer, login="502", epoch=1)
    assert (await client.post(credential_path, headers=denied)).status_code == 403
    response = await client.post(credential_path, headers=proof("credential", key=assignment, kid=NATIVE_KEY_ID))
    assert response.status_code == 200, response.text
    assert response.json()["investor_password"] == "fixture-501"
    claim, binding = response.json()["credential_claim"], "e" * 64
    observed = dict(build=6220, wire_shape="c" * 64, currency_digits=2, anchor=anchor,
                    snapshot=dict(currency="USC", is_demo=False, captured_at_ms=time.time_ns() // 1_000_000))
    observation_path = "/api/v1/internal/mt5-monitor/wss-observation"
    for overrides in (
        dict(key=assignment), dict(investor_verified=False), dict(account_mode="DEMO"),
        dict(canonical_account_id=str(uuid4())), dict(credential_claim=str(uuid4())), dict(epoch=epoch - 1),
    ):
        response = await client.post(observation_path, json=observed, headers=proof(
            "wss-observation", capture_digest=digest(observed), **overrides,
        ))
        assert response.status_code == 403, response.text
    response = await client.post(observation_path, json=observed, headers=proof(
        "wss-observation", capture_digest=digest(observed),
    ))
    assert response.status_code == 204, response.text
    status = (await client.get(f"{path}/wss-admission", headers=admin)).json()
    assert status["state"] == "APPROVED" and status["field_assurance"] == fields
    report = (await client.get(f"{path}/native-report", headers=admin)).json()
    assert report["identity_assurance"] == "GATEWAY_SESSION" and report["field_assurance"] == fields
    assert report["financial_snapshot_current"] is False
    endpoint = f"wss://{authority}/api/v1/ws/account-monitor"

    def ws(scope, **overrides):
        return websocket_connect(endpoint, ssl=trust, additional_headers={
            **proof(scope, **overrides), "X-Monitor-Scope": scope,
        }, open_timeout=5)

    async def denied_ws(scope, **overrides):
        with pytest.raises(InvalidStatus) as denied:
            async with ws(scope, **overrides):
                pytest.fail("Financial socket was accepted")
        assert denied.value.response.status_code == 403

    if mode == "bridge":
        old_epoch, old_claim, old_binding = epoch, claim, binding
        rotated = await operation(f"{path}/rotate", json={"investor_password": "rotated-501"})
        assert rotated.status_code == 202, rotated.text
        epoch += 1
        response = await client.post(credential_path, headers=proof("credential", key=assignment, kid=NATIVE_KEY_ID))
        assert response.status_code == 200 and response.json()["investor_password"] == "rotated-501"
        claim, binding = response.json()["credential_claim"], "b" * 64
        await denied_ws("investor-live", capture_digest="f" * 64)
        for invalid in ({"epoch": old_epoch}, {"credential_claim": old_claim, "challenge": old_binding}):
            response = await client.post(observation_path, json=observed, headers=proof(
                "wss-observation", capture_digest=digest(observed), **invalid,
            ))
            assert response.status_code == 403
        observed["snapshot"]["captured_at_ms"] = time.time_ns() // 1_000_000
        response = await client.post(observation_path, json=observed, headers=proof(
            "wss-observation", capture_digest=digest(observed),
        ))
        assert response.status_code == 204, response.text

    live = dict(
        type="account.state", captured_at_ms=time.time_ns() // 1_000_000, currency="USC", leverage=100, is_demo=False,
        balance="350.00", equity="350.00", credit="0", profit="0", margin="0", margin_free="350.00",
        margin_level=None, positions=[], orders=[],
    )
    revoked_key = str(uuid4())

    async def revoke():
        response = await operation(f"{path}/trusted-real-pilot/revoke", revoked_key)
        assert response.status_code == 202, response.text
        assert (await operation(f"{path}/trusted-real-pilot/revoke", revoked_key)).json() == response.json()

    await denied_ws("investor-live", capture_digest=digest(live), challenge="f" * 64)
    connection_query = select(monitor.connections).where(monitor.connections.c.id == cid)
    async with factory() as db:
        baseline = (await db.execute(connection_query)).mappings().one()
    accepted_replay = False
    if mode == "diagnostic":
        await denied_ws("investor-live", capture_digest=digest(live))
        await denied_ws("investor-replay", capture_digest=digest(live))
        with monkeypatch.context() as clock:
            clock.setattr(ingress.time, "time_ns", lambda: profile["expires_at_ms"] * 1_000_000)
            expired = (await client.get(f"{path}/wss-admission", headers=admin)).json()
            assert expired["state"] == "POLICY_UNAVAILABLE"
            async with factory() as db:
                await ingress.expire_trusted_real(db, settings)
    else:
        async with ws("investor-live", capture_digest=digest(live)) as channel:
            assert json.loads(await channel.recv())["epoch"] == epoch
            await channel.send(json.dumps(live | dict(connection_id=cid, epoch=epoch)))
            assert json.loads(await channel.recv())["type"] == "state.accepted"
            if mode == "bridge":
                await denied_ws("investor-replay", capture_digest=digest(live))
                assert (await operation(f"{path}/prefer-monitor")).status_code == 409
            else:
                event = dict(
                    mt5_deal_ticket=3001, time_msc=(anchor["from"] + 5) * 1000, deal_type=0, entry_type=1,
                    order_ticket=3001, position_id=3001, magic_number=None, symbol="EURUSD", volume="0.1", price="1.1",
                    ledger_components=dict(profit="35", commission="0", swap="0", fee="0"),
                )
                page = dict(events=[event], orders=[], window_start=anchor["from"], window_end=anchor["until"],
                            complete=True)

                def history_frame(payload):
                    manifest = dict(format="history-pages-v1", captured_at_ms=time.time_ns() // 1_000_000,
                                    pages=[digest(payload)])
                    signed = proof("investor-history", capture_digest=digest(manifest))["Authorization"].split()[1]
                    return json.dumps(dict(
                        payload, connection_id=cid, epoch=epoch, seq=1, capture_proof=signed, schema_version=1,
                        manifest=manifest, page_index=0, type="deals.batch",
                        event_id=hashlib.sha256(f"{signed}:0".encode()).hexdigest(),
                    ))

                async with ws("investor-replay", capture_digest=digest(live)) as replay:
                    await replay.recv()
                    incomplete = dict(event, ledger_components=dict(event["ledger_components"], fee=None))
                    await replay.send(history_frame(dict(page, events=[incomplete])))
                    with pytest.raises(ConnectionClosed):
                        await replay.recv()
                async with factory() as db:
                    assert await db.scalar(select(func.count()).select_from(ledger.events)) == 0
                    assert await db.scalar(select(func.count()).select_from(monitor.receipts)) == 0
                async with ws("investor-replay", capture_digest=digest(live)) as replay:
                    await replay.recv()
                    frame = history_frame(page)
                    await replay.send(frame)
                    ack = json.loads(await replay.recv())
                    assert ack["type"] == "ack", ack
                    await replay.send(frame)
                    assert json.loads(await replay.recv()) == ack
                    accepted_replay = True
                projection = (await client.get(f"{DIRECTORY}/financial-snapshot", headers=admin)).json()["accounts"]
                assert projection[0]["balance_usd"] == 3.5 and projection[0]["margin_level"] is None
                hub = SimpleNamespace(publish_durable_notice=AsyncMock())
                await monitor.dispatch_projections(factory, hub)
                hub.publish_durable_notice.assert_not_awaited()
                settings.mt5_monitor_trusted_real_enabled = False
                assert (await client.get(f"{DIRECTORY}/financial-snapshot", headers=admin)).json() == {"accounts": []}
                detail = (await client.get(f"/api/v1/accounts/{canonical}", headers=admin)).json()
                assert detail["has_balance"] is False and detail["terminal_connected"] is False
                assert detail["margin_usd"] is detail["native_margin_level"] is None
            await revoke()
            settings.mt5_monitor_trusted_real_enabled = True
            await channel.send(json.dumps(live | dict(connection_id=cid, epoch=epoch)))
            with pytest.raises(ConnectionClosed):
                await channel.recv()
    await denied_ws("investor-live", capture_digest=digest(live))
    assert (await operation(f"{path}/trusted-real-pilot/arm")).status_code == 409
    status = (await client.get(f"{path}/wss-admission", headers=admin)).json()
    assert status["reason"] == ("PILOT_PROFILE_EXPIRED" if mode == "diagnostic" else "PILOT_OPERATOR_REVOKED")
    async with factory() as db:
        row = (await db.execute(connection_query)).mappings().one()
        assert row["epoch"] == epoch + 1
        assert row["lease_owner"] is row["native_session_binding"] is row["snapshot"] is None
        assert (row["account_id"], row["credential"], row["credential_version"]) == (
            canonical, baseline["credential"], baseline["credential_version"],
        )
        assert row["history_until"] == (anchor["until"] if accepted_replay else None)
        assert row["history_from"] == (anchor["from"] if accepted_replay else None)
        assert await db.scalar(select(func.count()).select_from(ledger.events)) == int(accepted_replay)
        assert await db.scalar(select(func.count()).select_from(monitor.receipts)) == int(accepted_replay)
        account = await db.get(TradingAccount, canonical)
        if mode == "bridge":
            assert account.last_balance == 1415 and account.terminal_connected
            assert not any(payload.get("financial_state") == "INTEGRITY_FAILURE" for _, payload in notices)
        elif mode == "native":
            assert account.last_balance == 350 and not account.terminal_connected
            equity = await db.scalar(select(EquitySnapshot).where(EquitySnapshot.account_id == canonical))
            assert equity.margin_level is None
            updates = [payload for name, payload in notices if name == "account_update"]
            assert [payload["terminal_connected"] for payload in updates] == [True, False]
            assert updates[1]["financial_cursor"] > updates[0]["financial_cursor"]
            await monitor.dispatch_projections(factory, hub)
            hub.publish_durable_notice.assert_awaited_once_with("account_update", updates[1])
        else:
            assert await db.scalar(select(func.count()).select_from(EquitySnapshot)) == 0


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
            equity = await db.scalar(select(EquitySnapshot).where(EquitySnapshot.account_id == canonical)
                                     .order_by(EquitySnapshot.recorded_at.desc()).limit(1))
            assert (equity.balance_usd, equity.equity_usd, equity.margin_level) == (2.5, 2.63, 1054)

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
