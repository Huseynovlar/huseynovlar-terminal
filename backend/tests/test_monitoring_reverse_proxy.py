"""Regression checks for Monitoring Only behind the production reverse proxies."""

import asyncio
import os
import re
import shutil
import socket
import ssl
import subprocess
from contextlib import ExitStack, asynccontextmanager
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
import uvicorn
import yaml
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi import FastAPI, Request, WebSocket
from sqlalchemy import update
from websockets.asyncio.client import connect as websocket_connect

from app.core.database import get_session_factory
from app.core.ip_utils import extract_client_ip
from app.db.models import User
from app.modules.mt5_monitor.schema_v1 import connections, metadata

ROOT = Path(__file__).resolve().parents[2]
CADDYFILE = ROOT / "deploy/caddy/terminal.Caddyfile"
NGINX_CONFIG = ROOT / "deploy/nginx/terminal.conf"
FORWARD_HEADERS = ROOT / "deploy/nginx/terminal-proxy-headers.conf"
MONITORING = "/api/v1/accounts/monitoring"
REGISTRATION = {"login": "101", "server": "Exness-Test", "account_mode": "DEMO", "investor_password": "fixture-only"}
ORIGIN = "https://terminal.huseynovlar.org"


def test_image_bundle_and_proxy_trust_contract():
    compose = yaml.safe_load((ROOT / "deploy/docker-compose.yml").read_text())
    network = compose["networks"]["panel_edge"]["ipam"]["config"][0]
    assert network == {"subnet": "10.247.30.0/29", "gateway": "10.247.30.1"}
    assert compose["networks"]["panel_proxy"]["ipam"]["config"] == [{"subnet": "10.247.30.8/29"}]
    assert compose["networks"]["panel_proxy"]["internal"] is True
    frontend = compose["services"]["frontend"]
    nginx_ip = frontend["networks"]["panel_proxy"]["ipv4_address"]
    assert nginx_ip == "10.247.30.10"
    assert set(frontend["networks"]) == {"panel_edge", "panel_proxy"}
    assert {name for name, service in compose["services"].items() if "panel_edge" in service.get("networks", ())} == {
        "frontend"
    }
    assert {name for name, service in compose["services"].items() if "panel_proxy" in service.get("networks", ())} == {
        "frontend", "backend",
    }
    assert frontend["ports"] == ["127.0.0.1:${FRONTEND_LOCAL_PORT:-18443}:8080"]
    nginx = NGINX_CONFIG.read_text()
    assert f'{network["gateway"]} 1;' in nginx
    assert nginx.count("proxy_pass ") == nginx.count("include /etc/nginx/terminal-proxy-headers.conf;")
    assert "proxy_set_header X-Forwarded-Proto $upstream_scheme;" in FORWARD_HEADERS.read_text()
    assert "172.16.0.0/12" not in nginx
    backend = compose["services"]["backend"]
    assert set(frontend["networks"]) & set(backend["networks"]) == {"panel_proxy"}
    assert backend["networks"]["panel_proxy"] == {
        "ipv4_address": "10.247.30.11", "aliases": ["terminal-backend-proxy"],
    }
    assert "server terminal-backend-proxy:8000;" in nginx
    assert "server 127.0.0.1:3000;" in nginx and "proxy_pass http://nitro_ssr;" in nginx
    assert [arg for arg in backend["command"] if arg.startswith("--forwarded-allow-ips=")] == [
        f"--forwarded-allow-ips={nginx_ip}"
    ]
    assert "--forwarded-allow-ips=127.0.0.1" in (ROOT / "backend/Dockerfile").read_text()

    image = (ROOT / "frontend/Dockerfile").read_text()
    assert "COPY deploy/nginx/terminal.conf deploy/nginx/terminal-proxy-headers.conf /etc/nginx/" in image
    assert "nginx -e /dev/stderr -c /etc/nginx/terminal.conf" in image
    assert "PORT=3000 HOST=127.0.0.1" in image
    assert "FROM runtime-base AS runtime-prebuilt" in image and "FROM runtime-base AS runtime" in image
    workflow = (ROOT / ".github/workflows/deploy-production.yml").read_text()
    assert "deploy/nginx/" in workflow and "cp deploy/docker-compose.yml bundle/docker-compose.yml" in workflow
    assert "--target runtime-prebuilt" in workflow and "cp deploy/scripts/deploy.sh bundle/deploy.sh" in workflow
    assert "remote_ip 100.104.0.0/16" in CADDYFILE.read_text()


@pytest.fixture
async def monitoring(test_settings, tmp_path):
    test_settings.cookie_secure = True
    test_settings.mt5_monitor_enabled = True
    test_settings.mt5_monitor_installation = "proxy-fixture"
    test_settings.mt5_monitor_key_id = "fixture-key"
    test_settings.mt5_monitor_servers = "Exness-Test"
    test_settings.mt5_monitor_companies = {"Exness-Test": "Exness"}
    test_settings.mt5_monitor_native_server_modes = {"Exness-Test": "DEMO"}
    test_settings.mt5_monitor_native_assignment_key = Ed25519PrivateKey.generate().public_key().public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo,
    ).decode()
    key = tmp_path / "kek"
    key.write_bytes(os.urandom(32))
    key.chmod(0o600)
    test_settings.mt5_monitor_kek_file = str(key)
    async with get_session_factory()() as db:
        await (await db.connection()).run_sync(metadata.create_all)
        await db.commit()


def request_headers(**headers):
    return {"Idempotency-Key": str(uuid4()), **headers}


async def check_registration_and_lifecycle(browser, desktop):
    denial = await browser.post(MONITORING, headers=request_headers(Origin=ORIGIN), json=REGISTRATION)
    assert (denial.status_code, denial.json()["detail"]) == (401, "Authentication required")
    login = await browser.post(
        "/api/v1/auth/bootstrap",
        json={"username": "owner", "email": "fixture@example.org", "password": "FixtureOnly12345!"},
    )
    assert login.status_code == 201, login.text
    assert any("ht_access_token=" in cookie and "Secure" in cookie for cookie in login.headers.get_list("set-cookie"))
    assert "ht_access_token" in browser.cookies
    desktop.headers["Authorization"] = "Bearer " + login.json()["access_token"]
    assert not desktop.cookies

    for origin in ({}, {"Origin": "https://wrong.invalid"}):
        denial = await browser.post(MONITORING, headers=request_headers(**origin), json=REGISTRATION)
        assert (denial.status_code, denial.json()["detail"]) == (403, "Invalid request origin")
    created = await browser.post(MONITORING, headers=request_headers(Origin=ORIGIN), json=REGISTRATION)
    assert created.status_code == 202, created.text
    connection_id = created.json()["connection_id"]
    base = MONITORING + "/" + connection_id
    alternate = await desktop.post(MONITORING, headers=request_headers(), json={**REGISTRATION, "login": "102"})
    assert alternate.status_code == 202, alternate.text

    async with get_session_factory()() as db:
        await db.execute(update(User).where(User.username == "owner").values(role="OPERATOR"))
        await db.commit()
    denial = await desktop.post(base + "/stop", headers=request_headers())
    assert (denial.status_code, denial.json()["detail"]) == (403, "Admin privileges required")
    async with get_session_factory()() as db:
        await db.execute(update(User).where(User.username == "owner").values(role="ADMIN"))
        await db.commit()

    for action, caller, desired in (
        ("stop", desktop, "STOPPED"),
        ("start", browser, "RUNNING"),
        ("reconnect", desktop, "RUNNING"),
        ("rotate", browser, "RUNNING"),
        ("resync", desktop, "RUNNING"),
        ("disconnect", browser, "STOPPED"),
    ):
        if action == "resync":
            denial = await desktop.post(base + "/resync", headers=request_headers())
            assert (denial.status_code, denial.json()["detail"]) == (409, "Active verified session required")
            async with get_session_factory()() as db:
                await db.execute(update(connections).where(connections.c.id == connection_id).values(actual="LIVE"))
                await db.commit()
        if action == "disconnect":
            async with get_session_factory()() as db:
                await db.execute(update(connections).where(connections.c.id == connection_id).values(
                    actual="DIAGNOSTIC_OBSERVATION",
                ))
                await db.commit()
            status = await browser.get(base + "/status")
            assert status.json()["monitor_status"] == "DIAGNOSTIC_OBSERVATION"
            denied = await browser.post(base + "/disconnect", headers=request_headers())
            assert (denied.status_code, denied.json()["detail"]) == (403, "Invalid request origin")
        body = {"investor_password": "fixture-rotation"} if action == "rotate" else None
        headers = request_headers(**({"Origin": ORIGIN} if caller is browser else {}))
        response = await caller.post(base + "/" + action, headers=headers, json=body)
        assert response.status_code == 202, (action, response.text)
        status = await caller.get(base + "/status")
        assert status.json()["desired"] == desired
    assert status.json()["password_configured"] is False


async def test_monitoring_https_cookie_bearer_and_lifecycle(api_app, monitoring):
    async with (
        httpx.AsyncClient(transport=httpx.ASGITransport(app=api_app), base_url=ORIGIN) as browser,
        httpx.AsyncClient(transport=httpx.ASGITransport(app=api_app), base_url=ORIGIN) as desktop,
    ):
        await check_registration_and_lifecycle(browser, desktop)


@asynccontextmanager
async def uvicorn_at(app, trusted_proxy):
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        port = listener.getsockname()[1]
        server = uvicorn.Server(uvicorn.Config(
            app, proxy_headers=True, forwarded_allow_ips=trusted_proxy, lifespan="off", access_log=False,
        ))
        task = asyncio.create_task(server.serve(sockets=[listener]))
        try:
            async with asyncio.timeout(10):
                while not server.started:
                    if task.done():
                        task.result()
                        raise RuntimeError("Uvicorn exited during startup")
                    await asyncio.sleep(0.025)
            yield port
        finally:
            server.should_exit = True
            await asyncio.wait_for(task, 10)


async def test_uvicorn_ignores_forwarded_scheme_and_ip_from_direct_client(api_app, monitoring):
    command = yaml.safe_load((ROOT / "deploy/docker-compose.yml").read_text())["services"]["backend"]["command"]
    trusted_proxy = next(arg.split("=", 1)[1] for arg in command if arg.startswith("--forwarded-allow-ips="))
    spoofed = {"X-Forwarded-Proto": "https", "X-Forwarded-For": "192.0.2.7", "X-Real-IP": "192.0.2.8"}
    async with uvicorn_at(api_app, trusted_proxy) as port, httpx.AsyncClient(
        base_url=f"http://127.0.0.1:{port}", trust_env=False,
    ) as client:
        login = await client.post(
            "/api/v1/auth/bootstrap", headers=spoofed,
            json={"username": "owner", "email": "fixture@example.org", "password": "FixtureOnly12345!"},
        )
        assert login.status_code == 201
        headers = {"Authorization": "Bearer " + login.json()["access_token"]}
        sessions = await client.get("/api/v1/auth/sessions", headers=headers)
        assert sessions.json()[0]["ip_address"] == "127.0.0.1"
        response = await client.post(
            MONITORING, headers=request_headers(**headers, **spoofed), json=REGISTRATION,
        )
    assert (response.status_code, response.json()["detail"]) == (403, "TLS required")


def start_proxy(stack, log, command, env=None):
    output = stack.enter_context(log.open("wb"))
    process = subprocess.Popen(command, stdout=output, stderr=output, env=env)

    def stop():
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=3)

    stack.callback(stop)
    return process


async def await_proxy(port, process, log):
    try:
        async with asyncio.timeout(12):
            while process.poll() is None:
                try:
                    _, writer = await asyncio.open_connection("127.0.0.1", port)
                except OSError:
                    await asyncio.sleep(0.05)
                else:
                    writer.close()
                    await writer.wait_closed()
                    return
    except TimeoutError:
        pass
    raise RuntimeError(f"Proxy did not start: {log.read_text()}")


@pytest.fixture
async def proxy_chain(api_app, tmp_path, unused_tcp_port_factory):
    caddy = shutil.which("caddy")
    nginx = shutil.which("nginx")
    if not caddy or not nginx:
        pytest.skip("Caddy and Nginx executables are required for the live proxy chain")
    with socket.socket() as alternate:
        try:
            alternate.bind(("127.0.0.2", 0))
        except OSError:
            pytest.skip("Live proxy test needs Linux loopback source address 127.0.0.2")

    probe = FastAPI()
    http_paths = [
        "/healthz", "/api/proxy-probe", "/downloads/proxy-probe", "/version.json",
        "/.well-known/apple-app-site-association", "/proxy-ssr",
    ]
    ws_paths = ["/api/v1/ws/account-monitor", "/api/v1/ws/live", "/ws/mt5-feed", "/api/v1/ingest/ws"]

    async def http_probe(request: Request):
        return {
            "scheme": request.url.scheme,
            "client_ip": extract_client_ip(request),
            "forwarded_proto": request.headers["x-forwarded-proto"],
            "forwarded_for": request.headers["x-forwarded-for"],
            "forwarded": request.headers.get("forwarded"),
        }

    async def ws_probe(websocket: WebSocket):
        await websocket.accept()
        await websocket.send_text(websocket.url.scheme)
        await websocket.close()

    for path in http_paths:
        probe.add_api_route(path, http_probe)
    for path in ws_paths:
        probe.add_api_websocket_route(path, ws_probe)

    async def app(scope, receive, send):
        target = api_app if scope["path"] not in http_paths + ws_paths else probe
        await target(scope, receive, send)

    async with uvicorn_at(app, "127.0.0.1") as backend_port, uvicorn_at(probe, "127.0.0.1") as ssr_port:
        nginx_port, https_port, http_port = (unused_tcp_port_factory() for _ in range(3))
        nginx_file = tmp_path / "nginx.conf"
        nginx_file.write_text(
            NGINX_CONFIG.read_text()
            .replace("worker_processes auto", "worker_processes 1")
            .replace("/tmp/nginx", str(tmp_path / "nginx"))
            .replace("/app/.output/public", str(tmp_path / "public"))
            .replace("include /etc/nginx/mime.types;", "")
            .replace("/etc/nginx/terminal-proxy-headers.conf", str(FORWARD_HEADERS))
            .replace("10.247.30.1 1;", "127.0.0.1 1;")
            .replace("listen 8080;", f"listen 127.0.0.1:{nginx_port};")
            .replace("terminal-backend-proxy:8000", f"127.0.0.1:{backend_port}")
            .replace("127.0.0.1:3000", f"127.0.0.1:{ssr_port}")
        )
        edge = CADDYFILE.read_text().split("terminal.huseynovlar.org {", 1)[1]
        edge = re.sub(r"(?ms)^\ttls \{\n.*?^\t\}\n", "", edge, count=1)
        assert "CLOUDFLARE" not in edge
        edge = (
            edge.replace("\timport security_headers", "\tbind 127.0.0.1")
            .replace("100.104.0.0/16", "127.0.0.1/32")
            .replace("127.0.0.1:18443", f"127.0.0.1:{nginx_port}")
        )
        caddy_file = tmp_path / "Caddyfile"
        caddy_file.write_text(
            "{\n\tadmin off\n\tauto_https disable_redirects\n\tskip_install_trust\n}\n"
            f"https://127.0.0.1:{https_port} {{\n\ttls internal\n{edge}\n"
            f"http://127.0.0.1:{http_port} {{{edge}\n"
        )
        with ExitStack() as stack:
            nginx_log = tmp_path / "nginx.log"
            nginx_proc = start_proxy(stack, nginx_log, [
                nginx, "-p", str(tmp_path), "-c", str(nginx_file), "-g", "daemon off;",
            ])
            await await_proxy(nginx_port, nginx_proc, nginx_log)
            caddy_log = tmp_path / "caddy.log"
            caddy_proc = start_proxy(
                stack, caddy_log, [caddy, "run", "--config", str(caddy_file), "--adapter", "caddyfile"],
                env=dict(os.environ, XDG_DATA_HOME=str(tmp_path / "caddy-data"), XDG_CONFIG_HOME=str(tmp_path)),
            )
            await await_proxy(https_port, caddy_proc, caddy_log)
            yield (https_port, http_port, nginx_port, http_paths, ws_paths)


async def test_caddy_nginx_uvicorn_over_real_connections(proxy_chain, monitoring):
    https_port, http_port, nginx_port, http_paths, ws_paths = proxy_chain
    base_url = f"https://127.0.0.1:{https_port}"
    # The test Caddy uses an isolated temporary CA.
    async with (
        httpx.AsyncClient(base_url=base_url, verify=False, trust_env=False) as browser,
        httpx.AsyncClient(base_url=base_url, verify=False, trust_env=False) as desktop,
        httpx.AsyncClient(transport=httpx.AsyncHTTPTransport(local_address="127.0.0.2"), trust_env=False) as direct,
    ):
        for url in (f"http://127.0.0.1:{http_port}", f"http://127.0.0.1:{nginx_port}"):
            response = await direct.post(
                url + MONITORING,
                headers=request_headers(Origin=ORIGIN, **{"X-Forwarded-Proto": "https"}),
                json=REGISTRATION,
            )
            # 127.0.0.2 is outside the Caddy ACL and cannot spoof Nginx either.
            assert response.status_code == (404 if url.endswith(f":{http_port}") else 403)
        response = await desktop.post(
            f"http://127.0.0.1:{http_port}{MONITORING}",
            headers=request_headers(Origin=ORIGIN, **{"X-Forwarded-Proto": "https"}),
            json=REGISTRATION,
        )
        assert (response.status_code, response.json()["detail"]) == (403, "TLS required")
        await check_registration_and_lifecycle(browser, desktop)
        for path in http_paths:
            response = await browser.get(path, headers={
                "X-Forwarded-Proto": "http", "X-Forwarded-For": "192.0.2.7", "Forwarded": "proto=http",
            })
            assert response.json() == {
                "scheme": "https", "client_ip": "127.0.0.1", "forwarded_proto": "https",
                "forwarded_for": "127.0.0.1", "forwarded": None,
            }

    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    tls.check_hostname = False
    tls.verify_mode = ssl.CERT_NONE
    for path in ws_paths:
        async with websocket_connect(f"wss://127.0.0.1:{https_port}{path}", ssl=tls) as connection:
            assert await connection.recv() == "wss"
