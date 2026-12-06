from __future__ import annotations

import asyncio
import json
import struct
from typing import Any

import httpx
import pytest
from httpx import AsyncClient

from app.core.config import DockerNodeConfig, Settings, parse_docker_nodes
from app.modules.ops import router as ops_router


def _frame_docker_log(stream_type: int, payload: bytes) -> bytes:
    """Build a valid 8-byte Docker multiplexed log frame."""
    return bytes([stream_type, 0, 0, 0]) + struct.pack(">I", len(payload)) + payload


async def _bootstrap_admin(client: AsyncClient) -> dict[str, str]:
    resp = await client.post(
        "/api/v1/auth/bootstrap",
        json={
            "username": "owner",
            "email": "owner@huseynovlar.org",
            "password": "VeryStrongPassword!2026",
        },
    )
    assert resp.status_code == 201
    return {"Authorization": f"Bearer {resp.json()['access_token']}"}


def test_parse_docker_nodes_backwards_compatibility() -> None:
    """When DOCKER_NODES_JSON is empty, fallback strictly to single local 'main' node."""
    nodes_uds = parse_docker_nodes("", docker_host="")
    assert len(nodes_uds) == 1
    assert nodes_uds[0].id == "main"
    assert nodes_uds[0].name == "huseynovlar-main"
    assert nodes_uds[0].url == "unix:///var/run/docker.sock"
    assert nodes_uds[0].is_remote is False
    assert nodes_uds[0].location == "Nuremberg"

    nodes_env_host = parse_docker_nodes("", docker_host="http://docker-proxy:2375")
    assert len(nodes_env_host) == 1
    assert nodes_env_host[0].id == "main"
    assert nodes_env_host[0].url == "http://docker-proxy:2375"

    # Malformed JSON falls back safely without raising
    nodes_bad = parse_docker_nodes("{not-valid-json", docker_host="")
    assert len(nodes_bad) == 1
    assert nodes_bad[0].id == "main"


def test_parse_docker_nodes_multi_node_and_scheme_validation() -> None:
    raw = json.dumps(
        [
            {
                "id": "main",
                "name": "huseynovlar-main",
                "url": "local-socket",
                "is_remote": False,
                "location": "Nuremberg",
            },
            {
                "id": "xau-vps",
                "name": "huseynovlar-xau",
                "url": "http://100.104.200.15:2375/",
                "is_remote": True,
                "location": "Nuremberg",
            },
            {
                "id": "bad-scheme",
                "name": "evil",
                "url": "file:///etc/passwd",
                "is_remote": True,
            },
        ]
    )
    nodes = parse_docker_nodes(raw, docker_host="")
    assert [n.id for n in nodes] == ["main", "xau-vps"]
    assert nodes[0].url == "unix:///var/run/docker.sock"
    assert nodes[0].is_remote is False
    assert nodes[1].url == "http://100.104.200.15:2375"
    assert nodes[1].is_remote is True


def _make_mock_docker_client(
    node: DockerNodeConfig,
    handlers: dict[str, Any],
) -> httpx.AsyncClient:
    """Build an httpx.AsyncClient backed by MockTransport for a given DockerNodeConfig."""

    async def _handler(request: httpx.Request) -> httpx.Response:
        fn = handlers.get(node.id)
        if fn is None:
            return httpx.Response(500, json={"error": "no mock handler"})
        res = fn(request)
        if asyncio.iscoroutine(res):
            res = await res
        return res

    return httpx.AsyncClient(transport=httpx.MockTransport(_handler), base_url="http://mock-docker")


@pytest.mark.asyncio
async def test_multi_node_parallel_aggregation_and_remote_metadata(
    client: AsyncClient,
    test_settings: Settings,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    h = await _bootstrap_admin(client)
    ops_router._CONTAINER_STATS_CACHE.clear()

    nodes_cfg = json.dumps(
        [
            {
                "id": "main",
                "name": "huseynovlar-main",
                "url": "unix:///var/run/docker.sock",
                "is_remote": False,
                "location": "Nuremberg",
            },
            {
                "id": "xau-vps",
                "name": "huseynovlar-xau",
                "url": "http://100.104.200.15:2375",
                "is_remote": True,
                "location": "Nuremberg",
            },
        ]
    )
    monkeypatch.setattr(test_settings, "docker_nodes_json", nodes_cfg)
    monkeypatch.setattr(test_settings, "allowed_mt5_containers", "mt5-ustec,mt5-xau")

    stats_payload = {
        "cpu_stats": {
            "cpu_usage": {"total_usage": 200_000_000},
            "system_cpu_usage": 2_000_000_000,
            "online_cpus": 2,
        },
        "precpu_stats": {
            "cpu_usage": {"total_usage": 100_000_000},
            "system_cpu_usage": 1_000_000_000,
        },
        "memory_stats": {
            "usage": 512 * 1024 * 1024,
            "limit": 4096 * 1024 * 1024,
        },
        "networks": {"eth0": {"rx_bytes": 10 * 1024 * 1024, "tx_bytes": 5 * 1024 * 1024}},
    }

    def main_handler(req: httpx.Request) -> httpx.Response:
        if req.url.path == "/containers/json":
            return httpx.Response(
                200,
                json=[
                    {
                        "Id": "aaaa111122223333",
                        "Names": ["/mt5-ustec"],
                        "Image": "mt5-wine:latest",
                        "State": "running",
                        "Status": "Up 3 days (healthy)",
                        "Labels": {"exness-panel.managed": "true"},
                        "NetworkSettings": {"Networks": {"exness_mt5_ingest": {}}},
                    }
                ],
            )
        if req.url.path == "/info":
            return httpx.Response(200, json={"MemTotal": 16 * 1024**3, "NCPU": 4})
        if req.url.path == "/containers/mt5-ustec/stats":
            return httpx.Response(200, json=stats_payload)
        return httpx.Response(404)

    def xau_handler(req: httpx.Request) -> httpx.Response:
        if req.url.path == "/containers/json":
            return httpx.Response(
                200,
                json=[
                    {
                        "Id": "bbbb444455556666",
                        "Names": ["/mt5-xau"],
                        "Image": "mt5-xau:latest",
                        "State": "running",
                        "Status": "Up 5 hours",
                        "Labels": {"exness-panel.managed": "true"},
                        "NetworkSettings": {"Networks": {"bridge": {}}},
                    }
                ],
            )
        if req.url.path == "/info":
            return httpx.Response(200, json={"MemTotal": 8 * 1024**3, "NCPU": 2})
        if req.url.path == "/containers/mt5-xau/stats":
            return httpx.Response(200, json=stats_payload)
        return httpx.Response(404)

    monkeypatch.setattr(
        ops_router,
        "_build_docker_client",
        lambda node, timeout_sec=None: _make_mock_docker_client(node, {"main": main_handler, "xau-vps": xau_handler}),
    )

    # 1. /ops/infrastructure/overview returns both nodes & tagged containers
    overview_resp = await client.get("/api/v1/ops/infrastructure/overview", headers=h)
    assert overview_resp.status_code == 200
    overview = overview_resp.json()
    assert overview["docker_proxy_connected"] is True
    assert len(overview["nodes"]) == 2
    by_node_id = {n["id"]: n for n in overview["nodes"]}
    assert by_node_id["main"]["status"] == "online"
    assert by_node_id["main"]["is_remote"] is False
    assert by_node_id["xau-vps"]["status"] == "online"
    assert by_node_id["xau-vps"]["is_remote"] is True
    assert by_node_id["xau-vps"]["ram_total_gb"] == 8.0
    assert by_node_id["xau-vps"]["containers_count"] == 1

    by_svc = {c["service"]: c for c in overview["containers"]}
    assert by_svc["mt5-ustec"]["node_id"] == "main"
    assert by_svc["mt5-ustec"]["is_remote"] is False
    assert by_svc["mt5-xau"]["node_id"] == "xau-vps"
    assert by_svc["mt5-xau"]["node_name"] == "huseynovlar-xau"
    assert by_svc["mt5-xau"]["is_remote"] is True
    assert by_svc["mt5-xau"]["node_location"] == "Nuremberg"

    # 2. /ops/containers returns both containers with node metadata and supports ?node_id= filtering
    all_containers = (await client.get("/api/v1/ops/containers", headers=h)).json()
    assert {c["name"] for c in all_containers} == {"mt5-ustec", "mt5-xau"}
    remote_only = (await client.get("/api/v1/ops/containers?node_id=xau-vps", headers=h)).json()
    assert len(remote_only) == 1
    assert remote_only[0]["name"] == "mt5-xau"
    assert remote_only[0]["is_remote"] is True

    # 3. Archive remote container with (node_id, container_name)
    arch = await client.patch(
        "/api/v1/ops/containers/mt5-xau/archive?node_id=xau-vps",
        headers=h,
        json={"is_archived": True},
    )
    assert arch.status_code == 200
    assert arch.json()["is_archived"] is True
    assert arch.json()["node_id"] == "xau-vps"

    active_after_arch = (await client.get("/api/v1/ops/containers", headers=h)).json()
    assert [c["name"] for c in active_after_arch] == ["mt5-ustec"]
    archived_only = (await client.get("/api/v1/ops/containers?archived_only=true", headers=h)).json()
    assert [c["name"] for c in archived_only] == ["mt5-xau"]


@pytest.mark.asyncio
async def test_remote_node_timeout_resilience_and_node_id_logs_demux(
    client: AsyncClient,
    test_settings: Settings,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    h = await _bootstrap_admin(client)
    ops_router._CONTAINER_STATS_CACHE.clear()

    nodes_cfg = json.dumps(
        [
            {
                "id": "main",
                "name": "huseynovlar-main",
                "url": "unix:///var/run/docker.sock",
                "is_remote": False,
                "location": "Nuremberg",
            },
            {
                "id": "xau-vps",
                "name": "huseynovlar-xau",
                "url": "http://100.104.200.15:2375",
                "is_remote": True,
                "location": "Nuremberg",
            },
        ]
    )
    monkeypatch.setattr(test_settings, "docker_nodes_json", nodes_cfg)
    monkeypatch.setattr(test_settings, "allowed_mt5_containers", "mt5-ustec,mt5-xau")

    def main_handler(req: httpx.Request) -> httpx.Response:
        if req.url.path == "/containers/json":
            return httpx.Response(
                200,
                json=[
                    {
                        "Id": "aaaa111122223333",
                        "Names": ["/mt5-ustec"],
                        "Image": "mt5-wine:latest",
                        "State": "running",
                        "Status": "Up 2 days",
                        "Labels": {"exness-panel.managed": "true"},
                        "NetworkSettings": {"Networks": {}},
                    }
                ],
            )
        if req.url.path == "/info":
            return httpx.Response(200, json={"MemTotal": 16 * 1024**3})
        if req.url.path == "/containers/mt5-ustec/stats":
            return httpx.Response(200, json={})
        return httpx.Response(404)

    def timeout_handler(req: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("timed out connecting to 100.104.200.15:2375", request=req)

    monkeypatch.setattr(
        ops_router,
        "_build_docker_client",
        lambda node, timeout_sec=None: _make_mock_docker_client(
            node, {"main": main_handler, "xau-vps": timeout_handler}
        ),
    )

    # Overview MUST NOT fail when remote node times out
    overview = (await client.get("/api/v1/ops/infrastructure/overview", headers=h)).json()
    assert overview["docker_proxy_connected"] is True
    nodes_map = {n["id"]: n for n in overview["nodes"]}
    assert nodes_map["main"]["status"] == "online"
    assert nodes_map["xau-vps"]["status"] == "offline"
    assert nodes_map["xau-vps"]["error"] and "2.5s" in nodes_map["xau-vps"]["error"]
    assert [c["service"] for c in overview["containers"]] == ["mt5-ustec"]

    # Now mock xau-vps logs (with 8-byte Docker multiplexed stream headers) + POST=0 (403)
    log_bytes = _frame_docker_log(1, b"MT5 XAU bridge ready\n") + _frame_docker_log(
        2, b"WARN Bearer secret_token_123 AccountApiKey=htk_abc999\n"
    )
    called_nodes: list[str] = []

    def xau_logs_and_ro_handler(req: httpx.Request) -> httpx.Response:
        called_nodes.append(f"xau-vps:{req.method}:{req.url.path}")
        if req.method == "GET" and req.url.path == "/containers/mt5-xau/logs":
            return httpx.Response(200, content=log_bytes)
        if req.method == "POST" and req.url.path == "/containers/mt5-xau/restart":
            return httpx.Response(403, text="POST disabled")
        return httpx.Response(404)

    monkeypatch.setattr(
        ops_router,
        "_build_docker_client",
        lambda node, timeout_sec=None: _make_mock_docker_client(
            node, {"main": main_handler, "xau-vps": xau_logs_and_ro_handler}
        ),
    )

    logs_resp = await client.get("/api/v1/ops/containers/mt5-xau/logs?tail=100&node_id=xau-vps", headers=h)
    assert logs_resp.status_code == 200
    body = logs_resp.json()
    assert body["node_id"] == "xau-vps"
    assert body["node_name"] == "huseynovlar-xau"
    assert body["is_remote"] is True
    # 8-byte multiplexed headers stripped and secrets redacted
    assert "MT5 XAU bridge ready" in body["logs"]
    assert "\x01\x00\x00\x00" not in body["logs"]
    assert "\x02\x00\x00\x00" not in body["logs"]
    assert "htk_abc999" not in body["logs"]
    assert "secret_token_123" not in body["logs"]
    assert "xau-vps:GET:/containers/mt5-xau/logs" in called_nodes

    # Remote proxy POST=0 (403) -> 503 with clear explanation
    ro_restart = await client.post("/api/v1/ops/containers/mt5-xau/restart?node_id=xau-vps", headers=h)
    assert ro_restart.status_code == 503
    assert "POST=0" in ro_restart.json()["detail"]

    # Unknown node_id -> 404
    bad_node = await client.get("/api/v1/ops/containers/mt5-xau/logs?node_id=unknown-node", headers=h)
    assert bad_node.status_code == 404
